import { describe, expect, it } from "vitest";
import { buildFinanceAdapterCatalog } from "./finance-adapter-catalog.js";

describe("finance adapter catalog", () => {
  it("builds both source families in one call", () => {
    const catalog = buildFinanceAdapterCatalog();
    expect(catalog.collection.length).toBeGreaterThan(0);
    expect(catalog.realtime.length).toBeGreaterThan(0);
  });

  it("uses explicit options instead of the environment default", () => {
    const catalog = buildFinanceAdapterCatalog({ collection: {}, realtime: {} });
    expect(catalog.collection.length).toBeGreaterThan(0);
    expect(catalog.realtime.length).toBeGreaterThan(0);
  });
});
