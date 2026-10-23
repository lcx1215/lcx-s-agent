import {
  createFinanceMarketCollectionRegistry,
  resolveFinanceMarketCollectionRegistryOptionsFromEnv,
  type FinanceMarketCollectionAdapter,
} from "./finance-market-collection-registry.js";
import {
  createFinanceRealtimeSourceRegistry,
  resolveFinanceRealtimeSourceRegistryOptionsFromEnv,
  type FinanceRealtimeSourceAdapter,
} from "./finance-realtime-source-registry.js";

/**
 * One place that builds every finance source adapter from the environment.
 *
 * Before this, the collection and realtime registries were constructed separately in
 * several call sites, each resolving its own options — the "electrical box" the wiring
 * map describes. This catalog does not change any adapter; it only gives the two
 * same-shaped registries one construction point, so a caller that wants "all sources"
 * asks once instead of importing two registries and two env resolvers.
 *
 * Deliberate boundary: it resolves credentials from the environment only. A caller that
 * needs a different key set passes explicit options instead of relying on this default.
 */
export function buildFinanceAdapterCatalog(
  options: {
    collection?: Parameters<typeof createFinanceMarketCollectionRegistry>[0];
    realtime?: Parameters<typeof createFinanceRealtimeSourceRegistry>[0];
  } = {},
): {
  collection: readonly FinanceMarketCollectionAdapter[];
  realtime: readonly FinanceRealtimeSourceAdapter[];
} {
  return {
    collection: createFinanceMarketCollectionRegistry(
      options.collection ?? resolveFinanceMarketCollectionRegistryOptionsFromEnv(),
    ),
    realtime: createFinanceRealtimeSourceRegistry(
      options.realtime ?? resolveFinanceRealtimeSourceRegistryOptionsFromEnv(),
    ),
  };
}
