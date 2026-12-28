import { readFinanceBarLedger } from "./finance-bar-ledger.js";
import {
  runChartAnalysisForInstrument,
  runLedgerReadForInstrument,
} from "./finance-capability-dispatcher.js";
import { brierScore, overconfidenceGap } from "./finance-conclusion-intake.js";
import { defaultEvidenceWindow } from "./finance-evidence-window.js";
import { analystTargetSignal } from "./finance-fundamental-signal.js";
import { insiderFlowSignal, type InsiderTransaction } from "./finance-insider-signal.js";
import { macroRouteFor, macroTrendSignal } from "./finance-macro-signal.js";
import { scanMarketAnomalies } from "./finance-market-anomaly-scan.js";
import { runFinanceMarketCollectionRefresh } from "./finance-market-collection-registry.js";
import { newsSentimentSignal, scoreHeadline } from "./finance-news-sentiment-signal.js";
import { scanPairOpportunities } from "./finance-pair-opportunity-scan.js";
import { runFinanceRealtimeRefresh } from "./finance-realtime-source-registry.js";
import type { RelativeValueBar } from "./finance-relative-value-signal.js";
import { fuseSignals } from "./finance-signal-fusion.js";
import { scanStatisticalRelations } from "./finance-statistical-relation-scan.js";
import { readStockAnalysisScore } from "./finance-stock-analysis-skill.js";
import type { AnyAgentTool } from "./tools/common.js";
import { createFinanceCalibrationReadTool } from "./tools/finance-calibration-read-tool.js";
import { createFinanceStrategyRuleLedgerReadTool } from "./tools/finance-strategy-rule-ledger-read-tool.js";
import { createFinanceThesisLedgerReadTool } from "./tools/finance-thesis-ledger-read-tool.js";
import { createQuantLabTool, QuantLabSchema } from "./tools/quant-lab-tool.js";

/**
 * Declarative, read-only / deterministic-compute tools the finance research model may call in
 * its native tool loop (the "capability axis"). One declaration per capability: adding a tool is
 * a single registry entry, not bespoke wiring threaded through the belt.
 *
 * Boundary (unchanged from the hand-wired belt): every entry is Tier 0 (read-only evidence) or
 * Tier 1 (deterministic compute). Execution, price substitution, future quotes and quota bypass
 * are never registered here — those stay behind the deterministic execution gate the model never
 * crosses. Every result carries a `boundary` tag so the model cannot mistake research evidence
 * for an execution quote.
 */
export type FinanceResearchToolContext = Readonly<{
  /** Cutoff-bound "now" the tool reads under; never live_now. */
  asOf: string;
  /** State directory for ledger/chart reads. */
  directory: string;
  signal: AbortSignal;
  now: () => number;
  realtimeAdapters: readonly unknown[];
  collectionAdapters: readonly unknown[];
}>;

export type FinanceResearchTool = Readonly<{
  name: string;
  description: string;
  parameters: Readonly<Record<string, unknown>>;
  boundary: string;
  execute: (
    args: Readonly<Record<string, unknown>>,
    ctx: FinanceResearchToolContext,
  ) => Promise<unknown>;
}>;

/** Shared arg reader for evidence tools: a non-empty trimmed `instrument` string. */
export function readInstrumentArg(args: Readonly<Record<string, unknown>>): string | undefined {
  return typeof args.instrument === "string" && args.instrument.trim()
    ? args.instrument.trim()
    : undefined;
}

const INSTRUMENT_REQUIRED = { error: "instrument is required" } as const;

/**
 * Reuse an existing read-only finance owner as a research tool. The owner keeps its own
 * validation, provenance and boundaries; this adapter only injects the research state
 * directory when the caller did not name one.
 */
function researchReadTool(tool: AnyAgentTool): FinanceResearchTool {
  return {
    name: tool.name,
    description: tool.description,
    parameters: tool.parameters as unknown as Record<string, unknown>,
    boundary: "read_only_existing_finance_owner_research_evidence",
    execute: async (args, ctx) => {
      const params =
        typeof args.directory === "string" && args.directory.trim()
          ? args
          : { ...args, directory: ctx.directory };
      const result = await tool.execute(`finance-research-${tool.name}`, params, ctx.signal);
      return (result as { details?: unknown }).details ?? result;
    },
  };
}

/**
 * The registry. Add a Tier-0/1 capability here and the belt exposes it automatically. Each
 * entry receives the per-call context (fresh cutoff-bound `asOf`, adapters, directory, signal)
 * from the belt, so nothing is captured at build time.
 */
export function buildFinanceResearchToolRegistry(): FinanceResearchTool[] {
  return [
    {
      name: "finance_realtime_refresh",
      description:
        "Read current market data for one instrument. Returns the selected sources and any missing evidence. Research evidence only, not an execution quote.",
      parameters: {
        type: "object",
        properties: { instrument: { type: "string", description: "Ticker, e.g. AAPL" } },
        required: ["instrument"],
        additionalProperties: false,
      },
      boundary: "realtime_refresh_research_only_not_execution_quote",
      execute: async (args, ctx) => {
        const instrument = readInstrumentArg(args);
        if (!instrument) {
          return INSTRUMENT_REQUIRED;
        }
        const receipt = await runFinanceRealtimeRefresh({
          request: {
            instrument,
            assetClass: "us_equity",
            useCase: "finance_research_run",
            asOf: ctx.asOf,
          },
          adapters: ctx.realtimeAdapters as never,
          maxSources: 3,
          timeoutMs: 15_000,
        });
        return {
          status: receipt.status,
          selectedSourceIds: receipt.selectedSourceIds,
          missingEvidence: receipt.missingEvidence,
          snapshot: receipt.snapshot ?? null,
          boundary: "realtime_refresh_research_only_not_execution_quote",
        };
      },
    },
    {
      name: "finance_news",
      description:
        "Search public news for one instrument. Returns up to five records. Research evidence only, not an execution quote.",
      parameters: {
        type: "object",
        properties: {
          instrument: { type: "string", description: "Ticker, e.g. AAPL" },
          keyword: { type: "string", description: "Optional topic to narrow the search" },
        },
        required: ["instrument"],
        additionalProperties: false,
      },
      boundary: "public_news_research_only_not_execution_quote",
      execute: async (args, ctx) => {
        const instrument = readInstrumentArg(args);
        if (!instrument) {
          return INSTRUMENT_REQUIRED;
        }
        const keyword = typeof args.keyword === "string" ? args.keyword.trim() : "";
        const receipt = await runFinanceMarketCollectionRefresh({
          request: {
            instrument,
            assetClass: "us_equity",
            collection: "news",
            seriesId: keyword || instrument,
            asOf: ctx.asOf,
            limit: 5,
          },
          adapters: ctx.collectionAdapters as never,
          maxSources: 3,
          timeoutMs: 15_000,
        });
        return {
          status: receipt.status,
          selectedSourceIds: receipt.selectedSourceIds,
          records: receipt.records.slice(0, 5),
          boundary: "public_news_research_only_not_execution_quote",
        };
      },
    },
    {
      name: "finance_chart_analysis",
      description:
        "Analyze recorded daily chart structure for one instrument (pattern/shape over verified ledger history). Returns the analysis. Research evidence only, not a current quote.",
      parameters: {
        type: "object",
        properties: { instrument: { type: "string", description: "Ticker, e.g. AAPL" } },
        required: ["instrument"],
        additionalProperties: false,
      },
      boundary: "recorded_chart_structure_not_fresh_quote",
      execute: async (args, ctx) => {
        const instrument = readInstrumentArg(args);
        if (!instrument) {
          return INSTRUMENT_REQUIRED;
        }
        const receipt = await runChartAnalysisForInstrument({
          instrument,
          directory: ctx.directory,
          asOf: ctx.asOf,
          signal: ctx.signal,
        });
        return {
          status: receipt.status,
          ...(receipt.output as Record<string, unknown>),
          sourceRef: receipt.sourceRef,
          priority: receipt.priority,
          boundary: "recorded_chart_structure_not_fresh_quote",
        };
      },
    },
    {
      name: "finance_ledger_read",
      description:
        "Read the system's own recorded intraday decisions and outcomes for one instrument (historical, account-scoped). Research evidence only, not a current quote or net profit.",
      parameters: {
        type: "object",
        properties: { instrument: { type: "string", description: "Ticker, e.g. AAPL" } },
        required: ["instrument"],
        additionalProperties: false,
      },
      boundary:
        "recorded_intraday_outcomes_historical_account_scoped_not_current_quote_or_net_profit",
      execute: async (args, ctx) => {
        const instrument = readInstrumentArg(args);
        if (!instrument) {
          return INSTRUMENT_REQUIRED;
        }
        const receipt = await runLedgerReadForInstrument({
          instrument,
          directory: ctx.directory,
          asOf: ctx.asOf,
          signal: ctx.signal,
        });
        return {
          status: receipt.status,
          ...(receipt.output as Record<string, unknown>),
          sourceRef: receipt.sourceRef,
          priority: receipt.priority,
          boundary:
            "recorded_intraday_outcomes_historical_account_scoped_not_current_quote_or_net_profit",
        };
      },
    },
    researchReadTool(createFinanceStrategyRuleLedgerReadTool()),
    researchReadTool(createFinanceThesisLedgerReadTool()),
    researchReadTool(createFinanceCalibrationReadTool()),
    {
      name: "finance_price_history",
      description:
        "Read a bounded recorded daily history for one instrument from the append-only bar ledger, with dates, simple returns and optionally full OHLCV bars. Use the returned series with quant_lab for regression, correlation, ADF, lead-lag, event studies, range or volatility work. Research evidence only, not a current quote.",
      parameters: {
        type: "object",
        properties: {
          instrument: { type: "string", description: "Ticker, e.g. AAPL" },
          limit: {
            type: "integer",
            minimum: 20,
            maximum: 500,
            description: "Most recent recorded bars to return (default 252, capped at 500)",
          },
          includeBars: {
            type: "boolean",
            description:
              "Include full OHLCV bars (date, open, high, low, close, volume). Off by default: dates/closes stay compact.",
          },
        },
        required: ["instrument"],
        additionalProperties: false,
      },
      boundary: "recorded_daily_bars_research_only_not_execution_quote",
      execute: async (args, ctx) => {
        const instrument = readInstrumentArg(args);
        if (!instrument) {
          return INSTRUMENT_REQUIRED;
        }
        const requested = typeof args.limit === "number" ? args.limit : 252;
        const limit = Number.isFinite(requested)
          ? Math.min(500, Math.max(20, Math.trunc(requested)))
          : 252;
        const includeBars = args.includeBars === true;
        const ledger = await readFinanceBarLedger(ctx.directory, {
          asOf: ctx.asOf,
          instrument,
        });
        // Divergent observations of one date stay separate in the ledger, which collapses
        // them to its first retained bar. Report the conflict count, never relabel that
        // retained bar as "the latest observation".
        const byDate = new Map<
          string,
          { date: string; open: number; high: number; low: number; close: number; volume?: number }
        >();
        for (const bar of ledger.bars) {
          byDate.set(bar.date, {
            date: bar.date,
            open: bar.open,
            high: bar.high,
            low: bar.low,
            close: bar.close,
            ...(bar.volume === undefined ? {} : { volume: bar.volume }),
          });
        }
        const rows = [...byDate.values()]
          .toSorted((left, right) => left.date.localeCompare(right.date))
          .slice(-limit);
        if (rows.length < 2) {
          return {
            status: "unavailable",
            reason: "insufficient_recorded_bars",
            instrument,
            barCount: rows.length,
            boundary: "recorded_daily_bars_research_only_not_execution_quote",
          };
        }
        const closes = rows.map((row) => row.close);
        return {
          status: "ok",
          instrument,
          barCount: rows.length,
          requestedLimit: limit,
          firstDate: rows[0].date,
          lastDate: rows.at(-1)!.date,
          dates: rows.map((row) => row.date),
          closes,
          simpleReturns: closes.slice(1).map((close, index) => close / closes[index] - 1),
          ...(includeBars ? { bars: rows } : {}),
          divergentDateCount: ledger.divergentDates.length,
          seriesSelection: "latest_recorded_observation_per_date",
          boundary: "recorded_daily_bars_research_only_not_execution_quote",
        };
      },
    },
    {
      name: "finance_discover_opportunities",
      description:
        "Actively search the recorded bar ledger for opportunities the model did not pre-name. Modes: `pairs` (two-leg relative-value dislocations with date alignment, correlation, 5% ADF stationarity and split-jump guards), `anomalies` (bottom-up return shocks, correlation breakdowns, volatility shifts and relative divergences outside any preset topic or sector), `relations` (data profile plus FDR-corrected return regressions, lead-lag correlation and Granger predictive precedence). Pass an explicit `instruments` pool to follow a hypothesis, or omit it to scan the whole recorded ledger (capped). All outputs are OPEN QUESTIONS with evidence and falsifiers -- never buy/sell votes, never current quotes or execution authority.",
      parameters: {
        type: "object",
        properties: {
          mode: {
            type: "string",
            enum: ["pairs", "anomalies", "relations"],
            description: "Which active discovery scan to run.",
          },
          instruments: {
            type: "array",
            items: { type: "string" },
            description:
              "Optional ticker pool, e.g. ['SPY','QQQ','EFA']. Omit to scan the whole recorded ledger (bounded to 80 instruments).",
          },
          limit: {
            type: "integer",
            minimum: 1,
            maximum: 10,
            description: "Maximum findings to return (default 5).",
          },
          maxStalenessDays: {
            type: "integer",
            minimum: 0,
            maximum: 30,
            description:
              "Maximum age in days of the last shared session (default 5). Stale tape is refused, never presented as current.",
          },
        },
        required: ["mode"],
        additionalProperties: false,
      },
      boundary: "recorded_daily_bars_open_questions_research_only_not_execution_quote_or_direction",
      execute: async (args, ctx) => {
        const mode = args.mode;
        if (mode !== "pairs" && mode !== "anomalies" && mode !== "relations") {
          return { status: "invalid", reason: "mode must be pairs, anomalies or relations" };
        }
        const rawInstruments = Array.isArray(args.instruments) ? args.instruments : undefined;
        const requested = (rawInstruments ?? [])
          .filter((value): value is string => typeof value === "string")
          .map((value) => value.trim().toUpperCase())
          .filter((value) => /^[A-Z0-9.-]{1,12}$/.test(value))
          .slice(0, 80);
        if (rawInstruments !== undefined && requested.length === 0) {
          return {
            status: "invalid",
            reason: "instruments must contain at least one valid symbol",
            mode,
          };
        }
        const limit =
          typeof args.limit === "number" && Number.isFinite(args.limit)
            ? Math.min(10, Math.max(1, Math.trunc(args.limit)))
            : 5;
        const maxStalenessDays =
          typeof args.maxStalenessDays === "number" && Number.isFinite(args.maxStalenessDays)
            ? Math.min(30, Math.max(0, Math.trunc(args.maxStalenessDays)))
            : 5;
        const ledger = await readFinanceBarLedger(ctx.directory, {
          asOf: ctx.asOf,
          ...(requested.length > 0 ? { instruments: requested } : {}),
        });
        const allowed = requested.length > 0 ? new Set(requested) : undefined;
        // `readFinanceBarLedger` collapses divergent sessions to its first retained bar, so no
        // Map.set here can recover an authoritative "latest" close. Refuse divergent tape
        // instead of running anomaly/relation tests on an arbitrarily chosen observation.
        const divergentDates = ledger.divergentDates.filter((key) => {
          const instrument = key.split("@")[0];
          return !allowed || allowed.has(instrument);
        });
        if (divergentDates.length > 0) {
          return {
            status: "unavailable",
            reason: "divergent_recorded_bars",
            mode,
            divergentDateCount: divergentDates.length,
            divergentDates: divergentDates.slice(0, 10),
            boundary:
              "recorded_daily_bars_open_questions_research_only_not_execution_quote_or_direction",
          };
        }
        const byInstrument = new Map<string, Map<string, number>>();
        for (const bar of ledger.bars) {
          if (!(bar.close > 0) || typeof bar.date !== "string") {
            continue;
          }
          let byDate = byInstrument.get(bar.instrument);
          if (!byDate) {
            byDate = new Map();
            byInstrument.set(bar.instrument, byDate);
          }
          // Retained ledger observation per date; divergent keys were refused above.
          byDate.set(bar.date, bar.close);
        }
        const pool = new Map<string, RelativeValueBar[]>();
        for (const [instrument, byDate] of byInstrument) {
          if (allowed && !allowed.has(instrument)) {
            continue;
          }
          if (pool.size >= 80) {
            break;
          }
          const bars = [...byDate.entries()]
            .toSorted((a, b) => a[0].localeCompare(b[0]))
            .map(([date, close]) => ({ date, close }));
          pool.set(instrument, bars.slice(-180));
        }
        const options = { observedAt: ctx.asOf, maxStalenessDays };
        if (mode === "pairs") {
          const opportunities = scanPairOpportunities(pool, { ...options, maxPairs: limit });
          return {
            status: "ok",
            mode,
            poolSize: pool.size,
            count: opportunities.length,
            opportunities,
            boundary:
              "recorded_daily_bars_open_questions_research_only_not_execution_quote_or_direction",
          };
        }
        if (mode === "anomalies") {
          const anomalies = scanMarketAnomalies(pool, { ...options, maxItems: limit });
          return {
            status: "ok",
            mode,
            poolSize: pool.size,
            count: anomalies.length,
            anomalies,
            boundary:
              "recorded_daily_bars_open_questions_research_only_not_execution_quote_or_direction",
          };
        }
        const findings = scanStatisticalRelations(pool, { ...options, maxItems: limit });
        return {
          status: "ok",
          mode,
          poolSize: pool.size,
          count: findings.length,
          findings,
          boundary:
            "recorded_daily_bars_open_questions_research_only_not_execution_quote_or_direction",
        };
      },
    },
    {
      name: "quant_lab",
      description:
        "Deterministic quantitative toolkit over caller-supplied series: regression_diagnostics (bivariate), ols_fit (multi-regressor OLS — pass `dependent` plus `regressors` as one column per predictor to combine several series into one fit), correlation_test, correlation_matrix, adf_test, acf/pacf, lead_lag_correlation, granger_causality, event_study, pair_spread_diagnostics, regime detection and portfolio construction. Pair with finance_price_history to bound a recorded series, then feed the returned series into any calculation. Research evidence only; no execution authority.",
      parameters: QuantLabSchema as unknown as Record<string, unknown>,
      boundary: "deterministic_quant_compute_research_only_not_execution_quote",
      execute: async (args, ctx) => {
        const quant = (await createQuantLabTool().execute(
          "finance-research-quant-lab",
          args,
          ctx.signal,
        )) as { details?: unknown };
        return quant.details ?? quant;
      },
    },
    {
      name: "finance_stock_analysis_score",
      description:
        "Run the vendored 8-dimension stock-analysis scorer (earnings, fundamentals, analysts, historical, market context, sector, momentum, sentiment) for one US ticker via Yahoo Finance data. Returns a bounded score, recommendation and components as LLM research context only: not a current execution quote, not a second independent price source, and no order authority. Reports an explicit error when the local `uv` runtime, dependencies or data source are unavailable.",
      parameters: {
        type: "object",
        properties: {
          instrument: { type: "string", description: "US ticker, e.g. AAPL" },
        },
        required: ["instrument"],
        additionalProperties: false,
      },
      boundary: "stock_analysis_research_only_not_execution_quote",
      execute: async (args, ctx) => {
        const instrument = readInstrumentArg(args);
        if (!instrument) {
          return INSTRUMENT_REQUIRED;
        }
        if (ctx.signal.aborted) {
          throw new Error("stock-analysis tool cancelled before dispatch");
        }
        return await readStockAnalysisScore(instrument, {
          observedAt: () => new Date(ctx.now()),
        });
      },
    },
    {
      name: "finance_headline_sentiment",
      description:
        "Score one news headline's tone with a fixed, auditable lexicon (roughly -1..1). Deterministic compute; returns null when the headline carries no sentiment term. Research evidence only, not an execution quote.",
      parameters: {
        type: "object",
        properties: { text: { type: "string", description: "Headline text to score" } },
        required: ["text"],
        additionalProperties: false,
      },
      boundary: "deterministic_headline_lexicon_research_evidence_not_execution_quote",
      execute: async (args) => {
        const text = typeof args.text === "string" ? args.text : "";
        const score = scoreHeadline(text);
        return {
          score: score ?? null,
          boundary: "deterministic_headline_lexicon_research_evidence_not_execution_quote",
        };
      },
    },
    {
      name: "finance_insider_flow",
      description:
        "Compute an insider-flow signal from open-market transactions (buys vs sells, scale-free ratio) over a 30-day evidence window. Deterministic compute on caller-supplied transactions. Research evidence only, not an execution quote.",
      parameters: {
        type: "object",
        properties: {
          transactions: {
            type: "array",
            items: {
              type: "object",
              properties: {
                transactionDate: { type: "string", description: "ISO date of the transaction" },
                change: { type: "number", description: "Signed share change; negative = sale" },
                transactionCode: {
                  type: "string",
                  description: "Optional filing code; P/S are open-market",
                },
              },
              required: ["transactionDate", "change"],
            },
          },
          observedAt: {
            type: "string",
            description: "Optional ISO judgement time; defaults to the tool cutoff",
          },
        },
        required: ["transactions"],
        additionalProperties: false,
      },
      boundary: "deterministic_insider_flow_research_evidence_not_execution_quote",
      execute: async (args, ctx) => {
        const transactions = (Array.isArray(args.transactions) ? args.transactions : []).filter(
          (tx): tx is InsiderTransaction =>
            typeof tx === "object" &&
            tx !== null &&
            typeof (tx as { transactionDate?: unknown }).transactionDate === "string" &&
            typeof (tx as { change?: unknown }).change === "number",
        );
        const observedAt =
          typeof args.observedAt === "string" && args.observedAt.trim()
            ? args.observedAt
            : ctx.asOf;
        const signal = insiderFlowSignal(transactions, {
          observedAt,
          window: defaultEvidenceWindow({ horizonDays: 30 }),
        });
        return {
          signal,
          boundary: "deterministic_insider_flow_research_evidence_not_execution_quote",
        };
      },
    },
    {
      name: "finance_analyst_target",
      description:
        "Compute a fundamental signal from the analyst consensus price-target gap (upside vs current price). Deterministic compute; a small gap is silence (hold). Research evidence only, not an execution quote.",
      parameters: {
        type: "object",
        properties: {
          currentPrice: { type: "number" },
          avgTarget: { type: "number", description: "Consensus analyst target price" },
          analystCount: { type: "number", description: "How many analysts back the target" },
          window: { type: "string", description: "Target window label, e.g. 12m" },
          observedAt: {
            type: "string",
            description: "Optional ISO judgement time; defaults to the tool cutoff",
          },
        },
        required: ["currentPrice", "avgTarget", "analystCount", "window"],
        additionalProperties: false,
      },
      boundary: "deterministic_analyst_target_research_evidence_not_execution_quote",
      execute: async (args, ctx) => {
        const observedAt =
          typeof args.observedAt === "string" && args.observedAt.trim()
            ? args.observedAt
            : ctx.asOf;
        const signal = analystTargetSignal(
          {
            currentPrice: Number(args.currentPrice),
            avgTarget: Number(args.avgTarget),
            analystCount: Number(args.analystCount),
            window: typeof args.window === "string" ? args.window : "",
          },
          { observedAt },
        );
        return {
          signal,
          boundary: "deterministic_analyst_target_research_evidence_not_execution_quote",
        };
      },
    },
    {
      name: "finance_answer_grounding",
      description:
        "Check that an answer's figures are grounded: every value-shaped number in the prose must be declared in a ```figures``` block (observed/derived/proposed/cited/count). Deterministic anti-hallucination self-check; returns verdict + ungrounded/undeclared. Research self-check only, not an execution quote.",
      parameters: {
        type: "object",
        properties: {
          answerText: {
            type: "string",
            description: "The answer prose (may contain a ```figures``` block)",
          },
          askText: {
            type: "string",
            description: "Optional the reader's question; its numbers are exempt from the check",
          },
        },
        required: ["answerText"],
        additionalProperties: false,
      },
      boundary: "deterministic_answer_grounding_self_check_not_execution_quote",
      execute: async (args) => {
        // Lazy import on purpose: an eager top-level import of finance-answer-grounding-gate
        // (-> finance-calculation-ledger) forms a module-init cycle with the scheduler's load
        // order and crashes it on startup (TDZ). Deferring to call time breaks the cycle; this
        // is read-only compute, so only *when* the module loads changes, not what it does.
        const { checkAnswerGrounding } = await import("./finance-answer-grounding-gate.js");
        const answerText = typeof args.answerText === "string" ? args.answerText : "";
        const askText = typeof args.askText === "string" ? args.askText : undefined;
        const result = checkAnswerGrounding({ answerText, ...(askText ? { askText } : {}) });
        return {
          ...result,
          boundary: "deterministic_answer_grounding_self_check_not_execution_quote",
        };
      },
    },
    {
      name: "finance_news_sentiment_cohort",
      description:
        "Turn a cohort of scored news into one calibrated sentiment signal (recency-weighted, neutral band applied) over a 30-day window. Composes with finance_news + finance_headline_sentiment. Deterministic compute; returns null when the cohort is thin or neutral (silence, not a direction). Research evidence only, not an execution quote.",
      parameters: {
        type: "object",
        properties: {
          items: {
            type: "array",
            items: {
              type: "object",
              properties: {
                ageDays: { type: "number", description: "Age in days at judgement time" },
                score: { type: "number", description: "Sentiment score, roughly -1..1" },
              },
              required: ["ageDays", "score"],
            },
          },
          sourceId: {
            type: "string",
            description: "Optional source id; defaults to a news-tone label",
          },
          observedAt: {
            type: "string",
            description: "Optional ISO judgement time; defaults to the tool cutoff",
          },
        },
        required: ["items"],
        additionalProperties: false,
      },
      boundary: "deterministic_news_cohort_research_evidence_not_execution_quote",
      execute: async (args, ctx) => {
        const items = (Array.isArray(args.items) ? args.items : []).filter(
          (item): item is { ageDays: number; score: number } =>
            typeof item === "object" &&
            item !== null &&
            typeof (item as { ageDays?: unknown }).ageDays === "number" &&
            typeof (item as { score?: unknown }).score === "number",
        );
        const observedAt =
          typeof args.observedAt === "string" && args.observedAt.trim()
            ? args.observedAt
            : ctx.asOf;
        const sourceId =
          typeof args.sourceId === "string" && args.sourceId.trim() ? args.sourceId : "news-cohort";
        const signal = newsSentimentSignal({
          sourceId,
          items,
          observedAt,
          policy: defaultEvidenceWindow({ horizonDays: 30 }),
        });
        return {
          signal: signal ?? null,
          boundary: "deterministic_news_cohort_research_evidence_not_execution_quote",
        };
      },
    },
    {
      name: "finance_signal_fusion",
      description:
        "Fuse several directional signals into one research view (winning side, agreement, conviction). One source is one vote; a neutral source is silence. Refuses when fewer than the minimum distinct sources speak or agreement is below the floor — silence, not a fabricated direction. Deterministic compute on caller-supplied signals. Research evidence only, not an execution quote.",
      parameters: {
        type: "object",
        properties: {
          signals: {
            type: "array",
            description:
              "Signals to fuse; each carries sourceId, direction, strength 0..1, confidence 0..1, observedAt",
            items: {
              type: "object",
              properties: {
                sourceId: {
                  type: "string",
                  description:
                    "Distinct source identity; repeated readings from one source collapse to its latest view",
                },
                direction: { type: "string", enum: ["buy", "sell", "hold"] },
                strength: { type: "number", description: "0..1" },
                confidence: { type: "number", description: "0..1" },
                observedAt: { type: "string", description: "ISO time of the reading" },
              },
              required: ["sourceId", "direction", "strength", "confidence", "observedAt"],
            },
          },
          minSources: {
            type: "number",
            description: "Minimum distinct opinionated sources; default 2",
          },
          minAgreement: {
            type: "number",
            description: "Minimum winning-side share of opinionated sources; default 0.6",
          },
        },
        required: ["signals"],
        additionalProperties: false,
      },
      boundary: "deterministic_signal_fusion_research_evidence_not_execution_quote",
      execute: async (args) => {
        const signals = Array.isArray(args.signals) ? args.signals : [];
        const result = fuseSignals(signals, {
          ...(typeof args.minSources === "number" ? { minSources: args.minSources } : {}),
          ...(typeof args.minAgreement === "number" ? { minAgreement: args.minAgreement } : {}),
        });
        return {
          ...result,
          boundary: "deterministic_signal_fusion_research_evidence_not_execution_quote",
        };
      },
    },
    {
      name: "finance_calibration_brier",
      description:
        "Score claimed probabilities against what happened: the Brier score (0 perfect, 0.25 always-50/50, 1 always wrong) and the overconfidence gap (claimed minus realized; positive = overselling). Returns null with no records rather than 0, because 0 would read as perfect. Deterministic compute on caller-supplied records. Research evidence only, not an execution quote.",
      parameters: {
        type: "object",
        properties: {
          records: {
            type: "array",
            items: {
              type: "object",
              properties: {
                claimedProbability: { type: "number", description: "0..1 probability claimed" },
                outcome: {
                  type: "number",
                  enum: [0, 1],
                  description: "1 if the call worked out, 0 if it did not",
                },
              },
              required: ["claimedProbability", "outcome"],
            },
          },
        },
        required: ["records"],
        additionalProperties: false,
      },
      boundary: "deterministic_calibration_brier_research_evidence_not_execution_quote",
      execute: async (args) => {
        const records = (Array.isArray(args.records) ? args.records : []).filter(
          (record): record is { claimedProbability: number; outcome: 0 | 1 } =>
            typeof record === "object" &&
            record !== null &&
            typeof (record as { claimedProbability?: unknown }).claimedProbability === "number" &&
            ((record as { outcome?: unknown }).outcome === 0 ||
              (record as { outcome?: unknown }).outcome === 1),
        );
        return {
          recordCount: records.length,
          brier: brierScore(records),
          overconfidenceGap: overconfidenceGap(records),
          boundary: "deterministic_calibration_brier_research_evidence_not_execution_quote",
        };
      },
    },
    {
      name: "finance_macro_trend",
      description:
        "Turn a macro series (e.g. a FRED rate or inflation series) into a directional signal for an instrument with an argued route. The FRED fetch stays outside this tool: supply the observations and this deterministic compute reads the trend, or returns null when the series is missing, flat, or too short — no opinion, never a fabricated direction. Research evidence only, not an execution quote.",
      parameters: {
        type: "object",
        properties: {
          instrument: {
            type: "string",
            description: "Ticker with an argued macro route, e.g. TLT",
          },
          observations: {
            type: "array",
            description: "Dated series values; at least two are required for a trend",
            items: {
              type: "object",
              properties: {
                date: { type: "string", description: "ISO date of the observation" },
                value: { type: "number" },
              },
              required: ["date", "value"],
            },
          },
          observedAt: {
            type: "string",
            description: "Optional ISO judgement time; defaults to the tool cutoff",
          },
        },
        required: ["instrument", "observations"],
        additionalProperties: false,
      },
      boundary: "deterministic_macro_trend_research_evidence_not_execution_quote",
      execute: async (args, ctx) => {
        const instrument = readInstrumentArg(args);
        if (!instrument) {
          return INSTRUMENT_REQUIRED;
        }
        const route = macroRouteFor(instrument);
        if (!route) {
          return {
            signal: null,
            reason: `no argued macro route for ${instrument.toUpperCase()}; this source has no opinion`,
            boundary: "deterministic_macro_trend_research_evidence_not_execution_quote",
          };
        }
        const observations = (Array.isArray(args.observations) ? args.observations : []).filter(
          (point): point is { date: string; value: number } =>
            typeof point === "object" &&
            point !== null &&
            typeof (point as { date?: unknown }).date === "string" &&
            typeof (point as { value?: unknown }).value === "number",
        );
        const observedAt =
          typeof args.observedAt === "string" && args.observedAt.trim()
            ? args.observedAt
            : ctx.asOf;
        const signal = macroTrendSignal({ route, observations, observedAt });
        return {
          signal: signal ?? null,
          boundary: "deterministic_macro_trend_research_evidence_not_execution_quote",
        };
      },
    },
  ];
}
