import {
  runChartAnalysisForInstrument,
  runLedgerReadForInstrument,
} from "./finance-capability-dispatcher.js";
import { defaultEvidenceWindow } from "./finance-evidence-window.js";
import { analystTargetSignal } from "./finance-fundamental-signal.js";
import { insiderFlowSignal, type InsiderTransaction } from "./finance-insider-signal.js";
import { runFinanceMarketCollectionRefresh } from "./finance-market-collection-registry.js";
import { newsSentimentSignal, scoreHeadline } from "./finance-news-sentiment-signal.js";
import { runFinanceRealtimeRefresh } from "./finance-realtime-source-registry.js";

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
  ];
}
