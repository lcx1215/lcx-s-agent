import { describe, expect, it } from "vitest";
import { createOpenClawTools } from "./openclaw-tools.js";

describe("createOpenClawTools finance market regime read registration", () => {
  it("includes the finance market regime read tool", () => {
    const tools = createOpenClawTools({ workspaceDir: "/tmp/openclaw" });
    const tool = tools.find((candidate) => candidate.name === "finance_market_regime_read");
    expect(tool).toBeDefined();
    expect(tool?.name).toBe("finance_market_regime_read");
  });
});
