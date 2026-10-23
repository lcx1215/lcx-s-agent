import { describe, expect, it } from "vitest";
import { buildFinanceResearchToolBelt } from "./finance-research-tool-belt.js";

describe("finance research tool belt", () => {
  const belt = buildFinanceResearchToolBelt({ now: () => 0 });

  it("exposes exactly two read-only research tools", () => {
    const names = belt.tools.map((tool) => tool.function.name).toSorted();
    expect(names).toEqual(["finance_news", "finance_realtime_refresh"]);
    for (const tool of belt.tools) {
      expect(tool.type).toBe("function");
      expect(tool.function.parameters).toBeTruthy();
    }
  });

  it("rejects a missing instrument", async () => {
    expect(await belt.executeTool({ name: "finance_realtime_refresh", arguments: "{}" })).toEqual({
      error: "instrument is required",
    });
  });

  it("rejects invalid JSON arguments", async () => {
    expect(await belt.executeTool({ name: "finance_news", arguments: "not-json" })).toEqual({
      error: "arguments must be valid JSON",
    });
  });

  it("rejects an unknown tool", async () => {
    expect(await belt.executeTool({ name: "nope", arguments: '{"instrument":"AAPL"}' })).toEqual({
      error: "unknown tool nope",
    });
  });
});
