import type { FinanceToolDefinition } from "./configured-finance-model-adapter.js";
import { buildFinanceAdapterCatalog } from "./finance-adapter-catalog.js";
import { buildFinanceResearchToolRegistry } from "./finance-research-tool-registry.js";
import { resolveFinanceStateDir } from "./finance-state-dir.js";

/**
 * A minimal, read-only tool belt for the finance research engine.
 *
 * Gives the model real capabilities it can call natively before answering: current market data,
 * public news, recorded chart structure, and the system's own recorded outcomes — plus any
 * deterministic-compute tools registered in the tool registry. Everything is research evidence
 * only, never an execution quote. The belt is built from the same registries the research batch
 * already uses, so it adds no new provider, credential or quota owner.
 *
 * The tool set is now registry-driven: `buildFinanceResearchToolRegistry` is the single place a
 * Tier-0/1 capability is declared, and this factory just maps each declaration to a function-tool
 * definition and dispatches by name. Adding a capability is a registry entry, not bespoke wiring.
 *
 * Deliberate boundary: the model chooses *which* evidence to fetch, but every safety gate
 * (validation, execution, quota) stays in the deterministic controller downstream.
 */
export function buildFinanceResearchToolBelt(
  options: {
    now?: () => number;
    /** State directory for ledger/chart reads; defaults to the resolved finance state dir. */
    directory?: string;
  } = {},
): {
  tools: FinanceToolDefinition[];
  executeTool: (call: { name: string; arguments: string }) => Promise<unknown>;
} {
  const now = options.now ?? (() => Date.now());
  const directory = options.directory ?? resolveFinanceStateDir().directory;
  const toolSignal = new AbortController().signal;
  const { collection: collectionAdapters, realtime: realtimeAdapters } =
    buildFinanceAdapterCatalog();
  const registry = buildFinanceResearchToolRegistry();
  const tools: FinanceToolDefinition[] = registry.map((tool) => ({
    type: "function",
    function: {
      name: tool.name,
      description: tool.description,
      parameters: tool.parameters,
    },
  }));
  const executeTool = async (call: { name: string; arguments: string }): Promise<unknown> => {
    let args: Record<string, unknown>;
    try {
      args = JSON.parse(call.arguments || "{}") as Record<string, unknown>;
    } catch {
      return { error: "arguments must be valid JSON" };
    }
    const tool = registry.find((entry) => entry.name === call.name);
    if (!tool) {
      return { error: `unknown tool ${call.name}` };
    }
    return tool.execute(args, {
      asOf: new Date(now()).toISOString(),
      directory,
      signal: toolSignal,
      now,
      realtimeAdapters,
      collectionAdapters,
    });
  };
  return { tools, executeTool };
}
