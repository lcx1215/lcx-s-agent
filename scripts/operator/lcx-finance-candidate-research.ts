/**
 * Candidate research producer for pair / options / cross-asset sleeves.
 *
 * Operator script. This is the *producer* half the daily cycle consumes: it runs
 * the real analytical modules for ③/④/⑤, lets the model judge, and records
 * candidates through the generic `finance_portfolio_candidate` tool — the same
 * sink the agent uses. The daily cycle (`lcx-finance-daily-cycle.ts`) then reads
 * the candidate ledger and composes these into the budget-controlled portfolio.
 *
 * Nothing here hard-codes a strategy. Each sleeve only supplies the real source
 * data; the model chooses weights, stances and whether to emit. Per-sleeve
 * failures (no credential, no data, model unavailable) are recorded as refusals
 * and do not abort the run.
 *
 * Usage:
 *   node --import tsx scripts/operator/lcx-finance-candidate-research.ts \
 *     --directory <state-dir> \
 *     --pair AAPL:MSFT \
 *     --option AAPL \
 *     --crypto BTC \
 *     --run-authorization ID [--json]
 */
import { randomUUID } from "node:crypto";
import { resolve } from "node:path";
import { pathToFileURL } from "node:url";
import {
  emitCrossAssetCandidate,
  emitOptionsCandidate,
  emitPairCandidate,
  type EmitModelInvoker,
} from "../../src/agents/finance-candidate-research-emit.js";
import { resolveFinanceCredentialEnv } from "../../src/agents/finance-credential-env.js";
import { createDeribitPublicCollectionAdapters } from "../../src/agents/finance-deribit-collection.js";
import { createFmpFreeBasicEodCollectionAdapter } from "../../src/agents/finance-free-market-collection-adapters.js";
import {
  type FinanceMarketCollectionItem,
  runFinanceMarketCollectionRefresh,
} from "../../src/agents/finance-market-collection-registry.js";
import { createRegisteredCapabilityAdapters } from "../../src/agents/finance-registered-capability-adapters.js";
import { resolveFinanceStateDir } from "../../src/agents/finance-state-dir.js";

type SleeveResult = {
  sleeve: string;
  emitted: boolean;
  reason?: string;
};

function readArg(args: readonly string[], name: string): string | undefined {
  const index = args.indexOf(name);
  return index === -1 ? undefined : args[index + 1];
}

function splitList(value: string | undefined): string[] {
  if (value === undefined) {
    return [];
  }
  return value
    .split(",")
    .map((part) => part.trim().toUpperCase())
    .filter((part) => part.length > 0);
}

async function invokeModelViaAgent(prompt: string, signal?: AbortSignal): Promise<string> {
  const response = await fetch("http://127.0.0.1:8788/agent", {
    method: "POST",
    headers: { "content-type": "application/json" },
    signal: AbortSignal.any([AbortSignal.timeout(170_000), ...(signal ? [signal] : [])]),
    body: JSON.stringify({
      message: prompt,
      sessionKey: `finance-candidate-research:${randomUUID()}`,
      timeoutSeconds: 150,
    }),
  });
  if (!response.ok) {
    throw new Error(`candidate research model HTTP ${response.status}`);
  }
  const raw = await response.text();
  try {
    const parsed = JSON.parse(raw) as { payloads?: Array<{ text?: string }> };
    return parsed.payloads?.[0]?.text ?? raw;
  } catch {
    return raw;
  }
}

async function fetchEodBars(
  instrument: string,
  apiKey: string,
  _signal?: AbortSignal,
): Promise<Array<{ timestamp: string; close: number }>> {
  const result = await runFinanceMarketCollectionRefresh({
    request: {
      collection: "eod_history",
      instrument,
      assetClass: "us_equity",
      asOf: new Date().toISOString(),
      limit: 250,
      fromDate: new Date(Date.now() - 400 * 86_400_000).toISOString().slice(0, 10),
      toDate: new Date().toISOString().slice(0, 10),
    } as never,
    adapters: [createFmpFreeBasicEodCollectionAdapter({ apiKey })],
  });
  return (result.records ?? [])
    .map((record) => {
      const data = (record as { data?: Record<string, unknown> }).data ?? {};
      const close = Number(data.close);
      const date = typeof data.date === "string" ? data.date : undefined;
      return date && Number.isFinite(close) && close > 0
        ? { timestamp: new Date(date + "T00:00:00.000Z").toISOString(), close }
        : null;
    })
    .filter((row): row is { timestamp: string; close: number } => row !== null)
    .toSorted((a, b) => a.timestamp.localeCompare(b.timestamp));
}

async function runPairSleeve(
  spec: string,
  invokeModel: EmitModelInvoker,
  directory: string,
  apiKey: string,
  signal?: AbortSignal,
): Promise<SleeveResult> {
  const [instrumentA, instrumentB] = spec.split(":").map((s) => s.trim().toUpperCase());
  if (!instrumentA || !instrumentB || instrumentA === instrumentB) {
    return {
      sleeve: `pair:${spec}`,
      emitted: false,
      reason: "pair requires two distinct instruments (A:B)",
    };
  }
  const barsA = await fetchEodBars(instrumentA, apiKey, signal);
  const barsB = await fetchEodBars(instrumentB, apiKey, signal);
  const n = Math.min(barsA.length, barsB.length);
  if (n < 31) {
    return {
      sleeve: `pair:${instrumentA}:${instrumentB}`,
      emitted: false,
      reason: `insufficient EOD history (have ${n}, need >30)`,
    };
  }
  const observations = Array.from({ length: n }, (_, i) => ({
    timestamp: barsA[i].timestamp,
    priceA: barsA[i].close,
    priceB: barsB[i].close,
  }));
  const out = await emitPairCandidate({
    directory,
    strategyId: `pair-${instrumentA}-${instrumentB}`.slice(0, 60),
    evidenceReceiptId: `eod:${instrumentA}-${instrumentB}`,
    invokeModel,
    pair: {
      pairId: `${instrumentA}-${instrumentB}`,
      instrumentA,
      instrumentB,
      relationshipRationale: "operator-supplied pair sleeve",
      sourceRef: "fmp-eod",
      construction: "price_ratio",
      lookbackWindow: 30,
      observations,
    },
    signal,
  });
  return { sleeve: `pair:${instrumentA}:${instrumentB}`, emitted: out.emitted, reason: out.reason };
}

async function runOptionSleeve(
  underlying: string,
  invokeModel: EmitModelInvoker,
  directory: string,
  apiKey: string,
  signal?: AbortSignal,
): Promise<SleeveResult> {
  const now = new Date().toISOString();
  const chain = await runFinanceMarketCollectionRefresh({
    request: {
      collection: "options_chain",
      instrument: underlying,
      assetClass: "us_equity",
      asOf: now,
      limit: 200,
    } as never,
    adapters: createRegisteredCapabilityAdapters({ fmpApiKey: apiKey }).filter(
      (a) => a.id === "massive_us_equity_options_chain",
    ),
  });
  const rows = (chain.records ?? []) as FinanceMarketCollectionItem[];
  const bars = await fetchEodBars(underlying, apiKey, signal);
  const spot = bars.length > 0 ? bars[bars.length - 1].close : 0;
  if (spot <= 0) {
    return {
      sleeve: `option:${underlying}`,
      emitted: false,
      reason: "no underlying spot available",
    };
  }
  const out = await emitOptionsCandidate({
    directory,
    strategyId: `option-${underlying}`.slice(0, 60),
    evidenceReceiptId: `options-chain:${underlying}`,
    invokeModel,
    rows,
    options: { asOf: now, underlyingSpot: spot, underlyingSpotAt: bars[bars.length - 1].timestamp },
    signal,
  });
  return { sleeve: `option:${underlying}`, emitted: out.emitted, reason: out.reason };
}

async function runCryptoSleeve(
  instrument: string,
  invokeModel: EmitModelInvoker,
  directory: string,
  signal?: AbortSignal,
): Promise<SleeveResult> {
  const now = new Date().toISOString();
  const adapters = createDeribitPublicCollectionAdapters();
  const records: Array<{ instrument: string; markPrice: number; openInterest: number }> = [];
  for (const kind of ["future", "option"] as const) {
    const adapter = adapters.find((a) => a.id === `deribit_public_${kind}_summary`);
    if (!adapter) {
      continue;
    }
    try {
      const result = await adapter.collect(
        {
          collection: kind === "future" ? "market_reference" : "options_chain",
          instrument,
          assetClass: "crypto",
          asOf: now,
          asOfMode: "live_now",
          limit: 20,
        } as never,
        signal ?? new AbortController().signal,
      );
      const rows = result as unknown as FinanceMarketCollectionItem[];
      for (const record of rows) {
        const data = (record as { data?: Record<string, unknown> }).data ?? {};
        const markPrice = Number(data.mark_price);
        const openInterest = Number(data.open_interest);
        const name = typeof data.instrument_name === "string" ? data.instrument_name : instrument;
        if (Number.isFinite(markPrice) && markPrice > 0) {
          records.push({
            instrument: name,
            markPrice,
            openInterest: Number.isFinite(openInterest) ? openInterest : 0,
          });
        }
      }
    } catch {
      // a failing Deribit leg should not abort the whole run
    }
  }
  if (records.length === 0) {
    return {
      sleeve: `crypto:${instrument}`,
      emitted: false,
      reason: "no Deribit snapshot available",
    };
  }
  const out = await emitCrossAssetCandidate({
    directory,
    strategyId: `cross-asset-${instrument}`.slice(0, 60),
    evidenceReceiptId: `deribit:${instrument}`,
    invokeModel,
    snapshots: records,
    signal,
  });
  return { sleeve: `crypto:${instrument}`, emitted: out.emitted, reason: out.reason };
}

export async function runFinanceCandidateResearch(
  args: readonly string[],
  deps: { invokeModel?: EmitModelInvoker; signal?: AbortSignal } = {},
): Promise<{ results: SleeveResult[]; summary: string }> {
  const directoryArg = readArg(args, "--directory");
  const directory = resolveFinanceStateDir(
    directoryArg ? { directory: directoryArg } : {},
  ).directory;
  const authorization = readArg(args, "--run-authorization") ?? "";
  if (!authorization) {
    return { results: [], summary: "refused: --run-authorization is required" };
  }
  const env = resolveFinanceCredentialEnv({
    ...process.env,
    LCX_FINANCE_STATE_DIR: directory,
  }) as Record<string, unknown>;
  const apiKey = typeof env.FMP_API_KEY === "string" ? env.FMP_API_KEY : "";
  const invokeModel = deps.invokeModel ?? invokeModelViaAgent;

  const pairs = splitList(readArg(args, "--pair"));
  const options = splitList(readArg(args, "--option"));
  const cryptos = splitList(readArg(args, "--crypto"));

  const results: SleeveResult[] = [];
  for (const pair of pairs) {
    try {
      results.push(await runPairSleeve(pair, invokeModel, directory, apiKey, deps.signal));
    } catch (error) {
      results.push({
        sleeve: `pair:${pair}`,
        emitted: false,
        reason: error instanceof Error ? error.message : String(error),
      });
    }
  }
  for (const underlying of options) {
    try {
      results.push(await runOptionSleeve(underlying, invokeModel, directory, apiKey, deps.signal));
    } catch (error) {
      results.push({
        sleeve: `option:${underlying}`,
        emitted: false,
        reason: error instanceof Error ? error.message : String(error),
      });
    }
  }
  for (const instrument of cryptos) {
    try {
      results.push(await runCryptoSleeve(instrument, invokeModel, directory, deps.signal));
    } catch (error) {
      results.push({
        sleeve: `crypto:${instrument}`,
        emitted: false,
        reason: error instanceof Error ? error.message : String(error),
      });
    }
  }
  const emitted = results.filter((r) => r.emitted).length;
  const summary = `${emitted}/${results.length} sleeves emitted candidates`;
  return { results, summary };
}

if (process.argv[1] && import.meta.url === pathToFileURL(resolve(process.argv[1])).href) {
  const json = readArg(process.argv.slice(2), "--json") !== undefined;
  const outcome = await runFinanceCandidateResearch(process.argv.slice(2));
  if (json) {
    process.stdout.write(JSON.stringify(outcome, null, 2) + "\n");
  } else {
    for (const result of outcome.results) {
      process.stdout.write(
        `${result.emitted ? "EMITTED" : "skipped"} ${result.sleeve}${result.reason ? " — " + result.reason : ""}\n`,
      );
    }
    process.stdout.write(outcome.summary + "\n");
  }
}
