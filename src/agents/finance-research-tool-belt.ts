import type { FinanceToolDefinition } from "./configured-finance-model-adapter.js";
import {
  createFinanceMarketCollectionRegistry,
  resolveFinanceMarketCollectionRegistryOptionsFromEnv,
  runFinanceMarketCollectionRefresh,
} from "./finance-market-collection-registry.js";
import {
  createFinanceRealtimeSourceRegistry,
  resolveFinanceRealtimeSourceRegistryOptionsFromEnv,
  runFinanceRealtimeRefresh,
} from "./finance-realtime-source-registry.js";

/**
 * A minimal, read-only tool belt for the finance research engine.
 *
 * Gives the model two real capabilities it can call natively before answering: current
 * market data and public news. Both are research evidence only, never an execution
 * quote. The belt is built from the same registries the research batch already uses, so
 * it adds no new provider, credential or quota owner.
 *
 * Deliberate boundary: the model chooses *which* evidence to fetch, but every safety
 * gate (validation, execution, quota) stays in the deterministic controller downstream.
 */
export function buildFinanceResearchToolBelt(options: { now?: () => number } = {}): {
  tools: FinanceToolDefinition[];
  executeTool: (call: { name: string; arguments: string }) => Promise<unknown>;
} {
  const now = options.now ?? (() => Date.now());
  const realtimeAdapters = createFinanceRealtimeSourceRegistry(
    resolveFinanceRealtimeSourceRegistryOptionsFromEnv(),
  );
  const collectionAdapters = createFinanceMarketCollectionRegistry(
    resolveFinanceMarketCollectionRegistryOptionsFromEnv(),
  );
  const tools: FinanceToolDefinition[] = [
    {
      type: "function",
      function: {
        name: "finance_realtime_refresh",
        description:
          "Read current market data for one instrument. Returns the selected sources and any missing evidence. Research evidence only, not an execution quote.",
        parameters: {
          type: "object",
          properties: { instrument: { type: "string", description: "Ticker, e.g. AAPL" } },
          required: ["instrument"],
          additionalProperties: false,
        },
      },
    },
    {
      type: "function",
      function: {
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
      },
    },
  ];
  const executeTool = async (call: { name: string; arguments: string }): Promise<unknown> => {
    let args: { instrument?: unknown; keyword?: unknown };
    try {
      args = JSON.parse(call.arguments || "{}") as typeof args;
    } catch {
      return { error: "arguments must be valid JSON" };
    }
    const instrument = typeof args.instrument === "string" ? args.instrument.trim() : "";
    if (!instrument) {
      return { error: "instrument is required" };
    }
    const asOf = new Date(now()).toISOString();
    if (call.name === "finance_realtime_refresh") {
      const receipt = await runFinanceRealtimeRefresh({
        request: { instrument, assetClass: "us_equity", useCase: "finance_research_run", asOf },
        adapters: realtimeAdapters,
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
    }
    if (call.name === "finance_news") {
      const keyword = typeof args.keyword === "string" ? args.keyword.trim() : "";
      const receipt = await runFinanceMarketCollectionRefresh({
        request: {
          instrument,
          assetClass: "us_equity",
          collection: "news",
          seriesId: keyword || instrument,
          asOf,
          limit: 5,
        },
        adapters: collectionAdapters,
        maxSources: 3,
        timeoutMs: 15_000,
      });
      return {
        status: receipt.status,
        selectedSourceIds: receipt.selectedSourceIds,
        records: receipt.records.slice(0, 5),
        boundary: "public_news_research_only_not_execution_quote",
      };
    }
    return { error: `unknown tool ${call.name}` };
  };
  return { tools, executeTool };
}
