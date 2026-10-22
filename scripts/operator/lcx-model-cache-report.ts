/**
 * Report the provider prompt-cache hit rate from the model request trajectory.
 *
 * DeepSeek's prompt cache is prefix-based: a request reuses the KV cache of the longest
 * matching prefix of a previous request. The provider reports the result as
 * `prompt_cache_hit_tokens` / `prompt_cache_miss_tokens`, which
 * `model-request-trajectory.ts` already records per request. This command turns that
 * append-only log into the number an operator actually needs: hit rate by source and
 * by model, plus how much of the miss is cold-start versus warm-prefix churn.
 *
 * Deliberate boundary: this is read-only. It never changes a request, a model or a
 * config, so a wrong reading cannot make the system behave differently.
 *
 * Usage:
 *   tsx scripts/operator/lcx-model-cache-report.ts
 *   tsx scripts/operator/lcx-model-cache-report.ts --hours 24
 *   tsx scripts/operator/lcx-model-cache-report.ts --json
 */

import {
  readModelRequestTrajectory,
  modelRequestTrajectoryPath,
} from "../../src/agents/model-request-trajectory.ts";

type Bucket = { calls: number; hit: number; miss: number };

function emptyBucket(): Bucket {
  return { calls: 0, hit: 0, miss: 0 };
}

function addTo(bucket: Bucket, hit: number, miss: number): void {
  bucket.calls += 1;
  bucket.hit += hit;
  bucket.miss += miss;
}

function rate(bucket: Bucket): string {
  const denom = bucket.hit + bucket.miss;
  return denom > 0 ? `${((100 * bucket.hit) / denom).toFixed(1)}%` : "n/a";
}

function parseArgs(argv: readonly string[]): { hours?: number; json: boolean } {
  let hours: number | undefined;
  let json = false;
  for (let i = 0; i < argv.length; i += 1) {
    if (argv[i] === "--json") {
      json = true;
    } else if (argv[i] === "--hours") {
      const raw = Number(argv[i + 1]);
      if (Number.isFinite(raw) && raw > 0) {
        hours = raw;
        i += 1;
      }
    }
  }
  return { hours, json };
}

async function main(): Promise<void> {
  const { hours, json } = parseArgs(process.argv.slice(2));
  const records = await readModelRequestTrajectory();
  const cutoffMs = hours === undefined ? undefined : Date.now() - hours * 3_600_000;

  const overall = emptyBucket();
  const bySource = new Map<string, Bucket>();
  const byModel = new Map<string, Bucket>();
  const cold = emptyBucket();
  const warm = emptyBucket();

  for (const record of records) {
    if (record.stage !== "usage_received") {
      continue;
    }
    if (cutoffMs !== undefined && Date.parse(record.ts) < cutoffMs) {
      continue;
    }
    const hit = record.cacheHitTokens ?? record.cachedInputTokens ?? 0;
    const miss = record.cacheMissTokens ?? 0;
    if (hit + miss === 0) {
      continue;
    }
    addTo(overall, hit, miss);
    const sourceKey = record.source;
    if (!bySource.has(sourceKey)) {
      bySource.set(sourceKey, emptyBucket());
    }
    addTo(bySource.get(sourceKey)!, hit, miss);
    const modelKey = `${record.provider}/${record.modelId}`;
    if (!byModel.has(modelKey)) {
      byModel.set(modelKey, emptyBucket());
    }
    addTo(byModel.get(modelKey)!, hit, miss);
    addTo(hit === 0 ? cold : warm, hit, miss);
  }

  const summary = {
    file: modelRequestTrajectoryPath(),
    windowHours: hours ?? null,
    overall: {
      calls: overall.calls,
      hitTokens: overall.hit,
      missTokens: overall.miss,
      hitRate: rate(overall),
    },
    coldStart: { calls: cold.calls, missTokens: cold.miss },
    warm: { calls: warm.calls, hitTokens: warm.hit, missTokens: warm.miss, hitRate: rate(warm) },
    bySource: Object.fromEntries(
      [...bySource.entries()].map(([key, bucket]) => [
        key,
        {
          calls: bucket.calls,
          hitTokens: bucket.hit,
          missTokens: bucket.miss,
          hitRate: rate(bucket),
        },
      ]),
    ),
    byModel: Object.fromEntries(
      [...byModel.entries()].map(([key, bucket]) => [
        key,
        {
          calls: bucket.calls,
          hitTokens: bucket.hit,
          missTokens: bucket.miss,
          hitRate: rate(bucket),
        },
      ]),
    ),
  };

  if (json) {
    process.stdout.write(`${JSON.stringify(summary, null, 2)}\n`);
    return;
  }

  const lines: string[] = [];
  lines.push(`trajectory: ${summary.file}`);
  lines.push(`window: ${hours === undefined ? "all time" : `last ${hours}h`}`);
  lines.push(
    `overall: ${summary.overall.hitRate} hit (${overall.calls} calls, ${overall.hit} hit / ${overall.miss} miss tokens)`,
  );
  lines.push(
    `cold start (hit=0): ${cold.calls} calls, ${cold.miss} miss tokens — unavoidable first use of a prefix`,
  );
  lines.push(`warm (hit>0): ${summary.warm.hitRate} (${warm.calls} calls)`);
  lines.push("by source:");
  for (const [key, value] of Object.entries(summary.bySource)) {
    lines.push(`  ${key}: ${value.hitRate} (${value.calls} calls)`);
  }
  lines.push("by model:");
  for (const [key, value] of Object.entries(summary.byModel)) {
    lines.push(`  ${key}: ${value.hitRate} (${value.calls} calls)`);
  }
  process.stdout.write(`${lines.join("\n")}\n`);
}

main().catch((error: unknown) => {
  process.stderr.write(
    `model cache report failed: ${error instanceof Error ? error.message : String(error)}\n`,
  );
  process.exitCode = 1;
});
