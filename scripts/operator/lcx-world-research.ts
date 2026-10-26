/**
 * Run the world digest once and persist it where the next reader finds it.
 *
 * Scheduled by the finance scheduler during idle windows (outside the US cash
 * session: nights and weekends), once per ET date, detached — the same shape as
 * premarket research. Writes `<finance state>/world-research-<etDate>.json`, the same
 * digest rendered as `.md` for a model to read directly, and a latest pointer, with
 * the agent self-assessment attached so the digest and the grade of the run that
 * produced it travel together.
 *
 * Topics come from the default lens, `--watchlist <file>`, or `--topic "..."` repeated;
 * the watchlist file replaces the lens, extra topics append to it.
 */
import { randomUUID } from "node:crypto";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { pathToFileURL } from "node:url";
import { resolveFinanceCredentialEnv } from "../../src/agents/finance-credential-env.js";
import { createFinanceNativeFetch } from "../../src/agents/finance-live-market-source.js";
import {
  createFinanceMarketCollectionRegistry,
  resolveFinanceMarketCollectionRegistryOptionsFromEnv,
} from "../../src/agents/finance-market-collection-registry.js";
import { FINANCE_NEWS_ANNOTATION_LATEST } from "../../src/agents/finance-news-annotation-context.js";
import {
  annotateNewsItems,
  NEWS_ANNOTATION_LABELS,
  NEWS_ANNOTATION_SCHEMA,
  renderNewsAnnotationDigest,
  renderNewsAnnotationSummary,
  type LocalLabelResult,
  type NewsAnnotation,
} from "../../src/agents/finance-news-annotation.js";
import {
  createAlpacaNewsWire,
  createNewsWireChain,
  createRssNewsWire,
  resolveNewsWireSources,
  type NewsWireFetch,
  type NewsWireResult,
} from "../../src/agents/finance-news-wire.js";
import {
  renderWorldOpportunities,
  scanWorldOpportunities,
  type WorldOpportunity,
} from "../../src/agents/finance-world-opportunity.js";
import {
  collectWorldResearch,
  createWorldResearchCollector,
  renderWorldResearchDigest,
  resolveWorldResearchTopics,
  WORLD_RESEARCH_SCHEMA,
  WORLD_RESEARCH_TOPICS,
  type WorldResearchResult,
  type WorldResearchTopic,
} from "../../src/agents/finance-world-research.js";

/**
 * The scheduler spawns this script without the serve process's `--env-file`, so
 * the clef credentials would be absent and every annotation would degrade to
 * "disabled". Load the same credentials file the serve plist uses, only for keys
 * that are not already present, so an explicit environment still wins.
 */
function loadClefCredentials(): void {
  if (process.env.LCX_CLEF_ENABLED === "1") {
    return;
  }
  try {
    const file = path.join(os.homedir(), ".openclaw", "credentials", "clef.env");
    for (const line of fs.readFileSync(file, "utf8").split(/\r?\n/u)) {
      const match = /^\s*(LCX_CLEF_[A-Z0-9_]+)\s*=\s*(.*)$/u.exec(line);
      if (!match) {
        continue;
      }
      const [, key, rawValue] = match;
      if (process.env[key] !== undefined) {
        continue;
      }
      process.env[key] = rawValue.trim().replace(/^["']|["']$/gu, "");
    }
  } catch {
    // No credentials file: clef stays disabled and annotation degrades honestly.
  }
}

export function worldResearchMarkerPath(directory: string, etDate: string): string {
  return path.join(directory, `world-research-${etDate}.json`);
}

function readJsonFile(filePath: string): unknown {
  return JSON.parse(fs.readFileSync(filePath, "utf8")) as unknown;
}

/**
 * The licensed news wire, bound to the same proxy-aware fetch the finance adapters use.
 *
 * Without credentials this returns undefined rather than a wire that throws on every
 * run: a missing key is a coverage fact ("no news source"), and a permanent error would
 * bury it under noise. The fetch is `createFinanceNativeFetch` so the request follows
 * the declared egress route — the public news hosts are only reachable through it.
 */
function defaultNewsWire(): ((signal: AbortSignal) => Promise<NewsWireResult>) | undefined {
  const env = resolveFinanceCredentialEnv(process.env);
  const apiKeyId = env.ALPACA_API_KEY_ID?.trim();
  const apiSecretKey = env.ALPACA_API_SECRET_KEY?.trim();
  // The pool is declared, not hardcoded: an operator widens it with
  // LCX_NEWS_WIRE_SOURCES (a JSON array of {provider,url,maxItems}) without a code
  // change. The pool is free — the token cost is decided by the consumption budgets
  // downstream — and `LCX_NEWS_WIRE_POOL_MAX` caps the fetch so a fifty-source list
  // cannot become an unbounded one.
  const pool = resolveNewsWireSources(process.env);
  const sources: { provider: string; fetch: NewsWireFetch }[] = [
    // The licensed wire first: it carries symbols and the widest company coverage.
    ...(apiKeyId && apiSecretKey
      ? [{ provider: "alpaca-news", fetch: createAlpacaNewsWire({ apiKeyId, apiSecretKey }) }]
      : []),
    // Public feeds add the macro and official voice the licensed wire lacks. Each is
    // its own source, so one being down costs only its own headlines.
    ...pool.sources.map((spec) => ({
      provider: spec.provider,
      fetch: createRssNewsWire(spec),
    })),
  ];
  if (sources.length === 0) {
    return undefined;
  }
  const poolMax = Number.parseInt(process.env.LCX_NEWS_WIRE_POOL_MAX ?? "", 10);
  const chainOptions: { maxPoolItems?: number } = {};
  if (Number.isFinite(poolMax) && poolMax > 0) {
    chainOptions.maxPoolItems = poolMax;
  }
  const chain = createNewsWireChain(sources, chainOptions);
  const fetchImpl = createFinanceNativeFetch() as unknown as typeof fetch;
  return (signal) => chain({ signal }, fetchImpl);
}

/**
 * Start the resident local specialist for one annotation batch.
 *
 * The service loads Qwen3.5-2B-4bit lazily on the first request and is stopped
 * after the batch so it does not hold memory between runs. Any failure returns
 * undefined: annotation is advisory and must never fail the research run.
 */
async function createLocalClassifier(
  signal: AbortSignal,
): Promise<
  { classify: (text: string) => Promise<LocalLabelResult>; stop: () => Promise<void> } | undefined
> {
  try {
    const { createLocalSpecialistTool, startLocalSpecialistService } =
      await import("../../src/agents/tools/local-specialist-tool.js");
    const service = await startLocalSpecialistService();
    const tool = createLocalSpecialistTool();
    return {
      classify: async (text) => {
        const result = await tool.execute(
          `annotate:${randomUUID()}`,
          { task: "classify", text, labels: [...NEWS_ANNOTATION_LABELS] },
          signal,
        );
        const details = (
          result as {
            details?: { status?: string; reason?: string; result?: { label?: unknown } };
          }
        ).details;
        const label = details?.result?.label;
        return {
          label: typeof label === "string" ? label : null,
          status: details?.status ?? "fallback_to_agent",
          ...(details?.reason ? { reason: details.reason } : {}),
        };
      },
      stop: () => service.stop(),
    };
  } catch {
    return undefined;
  }
}

export async function runWorldResearchOnce(params: {
  directory: string;
  asOf: string;
  topics?: readonly WorldResearchTopic[];
  signal?: AbortSignal;
  /** Test seam: a collector stub instead of the registered adapters. */
  collect?: ReturnType<typeof createWorldResearchCollector>;
  /** Test seam: a wire stub instead of the licensed news feed. */
  newsWire?: (signal: AbortSignal) => Promise<NewsWireResult>;
  /**
   * Test seam for the local label pass. Production starts the resident specialist; a
   * test that only needs the wiring must not load a model to prove the file was read.
   */
  classify?: (text: string) => Promise<LocalLabelResult>;
  /** Default on; a caller may disable the advisory annotation pass entirely. */
  annotate?: boolean;
}): Promise<{
  writtenPath: string;
  digestPath: string;
  opportunitiesPath: string;
  annotationsPath?: string;
  topicsWithCitations: number;
  topics: number;
  opportunities: readonly WorldOpportunity[];
  result: WorldResearchResult;
}> {
  const topics = params.topics ?? WORLD_RESEARCH_TOPICS;
  const collect =
    params.collect ??
    createWorldResearchCollector(
      createFinanceMarketCollectionRegistry(
        resolveFinanceMarketCollectionRegistryOptionsFromEnv(
          resolveFinanceCredentialEnv(process.env),
        ),
      ),
    );
  const newsWire = params.newsWire ?? defaultNewsWire();
  const signal = params.signal ?? AbortSignal.timeout(900_000);
  let annotations: readonly NewsAnnotation[] = [];
  let annotationSummary: string | undefined;
  // Deterministic advisory annotation: every headline the wire returns is labelled
  // locally and a few are classified by clef, inside its daily call budget. The
  // wrapper never changes the wire result and never fails the run.
  const annotatedWire =
    newsWire && (params.annotate ?? true)
      ? async (wireSignal: AbortSignal): Promise<NewsWireResult> => {
          const wire = await newsWire(wireSignal);
          const local = params.classify
            ? { classify: params.classify, stop: async () => undefined }
            : await createLocalClassifier(wireSignal);
          try {
            const outcome = await annotateNewsItems({
              items: wire.items.map((item) => ({
                id: item.id,
                headline: item.headline,
                ...(item.summary ? { summary: item.summary } : {}),
              })),
              directory: params.directory,
              ...(local ? { classify: local.classify } : {}),
              signal: wireSignal,
            });
            annotations = outcome.annotations;
            annotationSummary = renderNewsAnnotationSummary(outcome.annotations, outcome.budget);
          } catch (error) {
            annotationSummary = `annotations skipped: ${
              error instanceof Error ? error.message : String(error)
            }`;
          } finally {
            await local?.stop().catch(() => undefined);
          }
          return wire;
        }
      : newsWire;
  const result = await collectWorldResearch({
    asOf: params.asOf,
    collect,
    topics,
    ...(annotatedWire ? { newsWire: annotatedWire } : {}),
    // A wider lens means more news requests; give the run room to pace them.
    signal,
  });
  const opportunities = scanWorldOpportunities(result);
  fs.mkdirSync(params.directory, { recursive: true });
  const etDate = params.asOf.slice(0, 10);
  const dated = worldResearchMarkerPath(params.directory, etDate);
  const latest = path.join(params.directory, "world-research-latest.json");
  const digestPath = path.join(params.directory, `world-research-${etDate}.md`);
  const opportunitiesPath = path.join(params.directory, `world-opportunities-${etDate}.json`);
  const opportunitiesLatest = path.join(params.directory, "world-opportunities-latest.json");
  const payload = `${JSON.stringify(result, null, 2)}\n`;
  fs.writeFileSync(dated, payload, { mode: 0o600 });
  fs.writeFileSync(latest, payload, { mode: 0o600 });
  // The digest is what the research reader actually reads, so the annotations must
  // land here — a side file nobody opens would not improve a single decision.
  const annotationDigest = renderNewsAnnotationDigest(annotations);
  fs.writeFileSync(
    digestPath,
    [
      renderWorldResearchDigest(result),
      renderWorldOpportunities(opportunities),
      ...(annotationDigest ? [annotationDigest] : []),
    ].join("\n"),
    { mode: 0o600 },
  );
  const opportunitiesPayload = `${JSON.stringify(
    {
      schemaVersion: "lcx_world_opportunities_v1",
      asOf: params.asOf,
      boundary: "opportunity_candidates_not_orders",
      opportunities,
    },
    null,
    2,
  )}\n`;
  fs.writeFileSync(opportunitiesPath, opportunitiesPayload, { mode: 0o600 });
  // A pointer the trade reviewer can read without knowing today's ET date.
  fs.writeFileSync(opportunitiesLatest, opportunitiesPayload, { mode: 0o600 });
  const annotationsPath = path.join(params.directory, `world-annotations-${etDate}.json`);
  const hasAnnotations = annotations.length > 0 || annotationSummary !== undefined;
  if (hasAnnotations) {
    const annotationPayload = `${JSON.stringify(
      {
        schemaVersion: NEWS_ANNOTATION_SCHEMA,
        asOf: params.asOf,
        boundary: "advisory_annotations_only",
        summary: annotationSummary,
        annotations,
      },
      null,
      2,
    )}\n`;
    fs.writeFileSync(annotationsPath, annotationPayload, { mode: 0o600 });
    // A pointer the downstream reader can open without knowing today's ET date. The
    // dated file stays for operators; without this, the artifact has no consumer.
    fs.writeFileSync(
      path.join(params.directory, FINANCE_NEWS_ANNOTATION_LATEST),
      annotationPayload,
      {
        mode: 0o600,
      },
    );
  }
  return {
    writtenPath: dated,
    digestPath,
    opportunitiesPath,
    ...(hasAnnotations ? { annotationsPath } : {}),
    topicsWithCitations: result.topics.filter((entry) => entry.citations.length > 0).length,
    topics: result.topics.length,
    opportunities,
    result,
  };
}

export async function runWorldResearchCli(
  argv: readonly string[] = process.argv.slice(2),
): Promise<number> {
  loadClefCredentials();
  let directory = process.env.FINANCE_STATE_DIR?.trim() || "";
  let watchlistPath: string | undefined;
  const extraQueries: string[] = [];
  let json = false;
  for (let index = 0; index < argv.length; index += 1) {
    const arg = argv[index];
    if (arg === "--dir") {
      const value = argv[index + 1];
      if (!value) {
        throw new Error("--dir needs the finance state directory");
      }
      directory = value;
      index += 1;
    } else if (arg === "--watchlist") {
      const value = argv[index + 1];
      if (!value) {
        throw new Error("--watchlist needs a path to a JSON watchlist");
      }
      watchlistPath = value;
      index += 1;
    } else if (arg === "--topic") {
      const value = argv[index + 1];
      if (!value) {
        throw new Error("--topic needs a question");
      }
      extraQueries.push(value);
      index += 1;
    } else if (arg === "--json") {
      json = true;
    } else {
      throw new Error(`unknown argument: ${arg}`);
    }
  }
  if (!directory) {
    throw new Error("world research needs --dir or FINANCE_STATE_DIR");
  }
  const topics = resolveWorldResearchTopics({
    ...(watchlistPath ? { watchlist: readJsonFile(watchlistPath) } : {}),
    extraQueries,
  });
  const asOf = new Date().toISOString();
  const outcome = await runWorldResearchOnce({ directory, asOf, topics });
  if (json) {
    process.stdout.write(
      `${JSON.stringify({
        schemaVersion: WORLD_RESEARCH_SCHEMA,
        asOf,
        topics: outcome.topics,
        topicsWithCitations: outcome.topicsWithCitations,
        opportunities: outcome.opportunities.length,
        writtenPath: outcome.writtenPath,
        digestPath: outcome.digestPath,
        opportunitiesPath: outcome.opportunitiesPath,
      })}\n`,
    );
  } else {
    process.stdout.write(
      `world research asOf=${asOf} topics=${outcome.topics} withCitations=${outcome.topicsWithCitations} opportunities=${outcome.opportunities.length} written=${outcome.writtenPath} digest=${outcome.digestPath} opportunitiesFile=${outcome.opportunitiesPath}\n`,
    );
  }
  return 0;
}

if (process.argv[1] && import.meta.url === pathToFileURL(process.argv[1]).href) {
  void runWorldResearchCli().then(
    (code) => {
      process.exitCode = code;
    },
    (error: unknown) => {
      process.stderr.write(
        `world research failed: ${error instanceof Error ? error.message : String(error)}\n`,
      );
      process.exitCode = 1;
    },
  );
}
