import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { afterEach, describe, expect, it } from "vitest";
import { FINANCE_TRADER_DECISION_WORKFLOW } from "./finance-strategy-method-kit.js";
import { reviewPrompt } from "./finance-trade-decision-review.js";
import {
  buildFinanceWorldOpportunityContext,
  FINANCE_WORLD_OPPORTUNITY_BOUNDARY,
  WORLD_TOPIC_PROXY_INSTRUMENTS,
} from "./finance-world-opportunity-context.js";
import type { WorldOpportunity } from "./finance-world-opportunity.js";

const directory = fs.mkdtempSync(path.join(os.tmpdir(), "lcx-world-context-"));

afterEach(() => {
  fs.rmSync(directory, { recursive: true, force: true });
  fs.mkdirSync(directory, { recursive: true });
});

function opportunity(overrides: Partial<WorldOpportunity> = {}): WorldOpportunity {
  return {
    id: "spread:brent:wti",
    kind: "relative_value_spread",
    label: "Brent minus WTI at 7.33 USD/bbl, -2.2σ vs its own history",
    strength: "moderate",
    topics: ["brent", "wti"],
    evidence: ["spread 7.33 on 2026-10-20"],
    falsifier: "lagged prints, not simultaneous quotes",
    nextCheck: "confirm both legs are live quotes for the same session",
    ...overrides,
  };
}

function writeScan(asOf: string, opportunities: readonly WorldOpportunity[]): void {
  fs.writeFileSync(
    path.join(directory, "world-opportunities-latest.json"),
    JSON.stringify({
      schemaVersion: "lcx_world_opportunities_v1",
      asOf,
      boundary: "opportunity_candidates_not_orders",
      opportunities,
    }),
  );
}

describe("world opportunity context", () => {
  it("maps only declared proxy funds, and only for instruments in the packet", () => {
    writeScan("2026-10-25T08:00:00.000Z", [opportunity()]);
    const context = buildFinanceWorldOpportunityContext({
      directory,
      instruments: ["USO", "AAPL"],
      asOf: "2026-10-25T09:00:00.000Z",
    })!;
    expect(context.boundary).toBe(FINANCE_WORLD_OPPORTUNITY_BOUNDARY);
    expect(context.entries.map((entry) => entry.instrument)).toEqual(["USO"]);
    expect(context.entries[0]).toMatchObject({ topicId: "wti", kind: "relative_value_spread" });
    // AAPL has no declared proxy relation to a crude spread, so it gets nothing.
    expect(context.entries.some((entry) => entry.instrument === "AAPL")).toBe(false);
  });

  it("returns undefined when no scan exists, so a first run adds no section", () => {
    expect(
      buildFinanceWorldOpportunityContext({
        directory,
        instruments: ["GLD"],
        asOf: "2026-10-25T09:00:00.000Z",
      }),
    ).toBeUndefined();
  });

  it("refuses a stale scan and says so instead of looking current", () => {
    writeScan("2026-10-23T00:00:00.000Z", [opportunity({ topics: ["gold"] })]);
    const context = buildFinanceWorldOpportunityContext({
      directory,
      instruments: ["GLD"],
      asOf: "2026-10-25T09:00:00.000Z",
    })!;
    expect(context.entries).toEqual([]);
    expect(context.note).toContain("hours old; not used");
  });

  it("bounds how many candidates one instrument receives", () => {
    writeScan("2026-10-25T08:00:00.000Z", [
      opportunity({ id: "a", topics: ["gold"], label: "first" }),
      opportunity({ id: "b", topics: ["gold"], label: "second" }),
      opportunity({ id: "c", topics: ["gold"], label: "third" }),
    ]);
    const context = buildFinanceWorldOpportunityContext({
      directory,
      instruments: ["GLD"],
      asOf: "2026-10-25T09:00:00.000Z",
      maxPerInstrument: 2,
    })!;
    expect(context.entries).toHaveLength(2);
    expect(context.entries.map((entry) => entry.label)).toEqual(["first", "second"]);
  });

  it("keeps the proxy table to funds whose objective is the exposure", () => {
    // Guards against a future edit smuggling an opinion in: a miner or a broker is not
    // the metal or the coin, and an energy sector fund is not crude.
    expect(WORLD_TOPIC_PROXY_INSTRUMENTS.gold).toEqual(["GLD", "IAU"]);
    expect(WORLD_TOPIC_PROXY_INSTRUMENTS.wti).toEqual(["USO"]);
    expect(WORLD_TOPIC_PROXY_INSTRUMENTS.wti).not.toContain("XLE");
    expect(WORLD_TOPIC_PROXY_INSTRUMENTS.btc).not.toContain("COIN");
  });
});

describe("review prompt world context section", () => {
  const basePacket = {
    schemaVersion: "lcx_finance_intraday_trade_decision_review_v1",
    venue: "alpaca:paper",
    asOf: "2026-10-25T09:00:00.000Z",
    signalAnchor: "s1",
    ruleIds: ["r1"],
    equity: 100_000,
    caps: { maxOrderNotional: 1_000, maxInstrumentNotional: 5_000, maxOrdersPerRun: 3 },
    positionBookObservedAt: "2026-10-25T08:59:00.000Z",
    reconciliation: { status: "reconciled" },
    positions: [],
    candidates: [],
  };

  it("labels the block as background and states what it cannot do", () => {
    const prompt = reviewPrompt({
      ...basePacket,
      worldContext: {
        schemaVersion: "lcx_finance_world_opportunity_context_v1",
        boundary: FINANCE_WORLD_OPPORTUNITY_BOUNDARY,
        asOf: "2026-10-25T08:00:00.000Z",
        entries: [
          {
            instrument: "USO",
            topicId: "wti",
            kind: "relative_value_spread",
            strength: "moderate",
            label: "Brent minus WTI at 7.33",
            falsifier: "not simultaneous quotes",
            nextCheck: "confirm both legs",
          },
        ],
      },
    });
    expect(prompt).toContain("World opportunity context:");
    expect(prompt).toContain("does not satisfy the two-source requirement");
    expect(prompt).toContain("never authorizes an order");
    expect(prompt).toContain("Brent minus WTI at 7.33");
    // The original reasoning chain must still be whole: the injected block is additive
    // and sits before the deterministic context, never in place of the workflow rules.
    expect(prompt.startsWith(FINANCE_TRADER_DECISION_WORKFLOW)).toBe(true);
    expect(prompt).toContain("Deterministic opportunity context");
    expect(prompt.indexOf("World opportunity context:")).toBeLessThan(
      prompt.indexOf("Deterministic opportunity context"),
    );
  });

  it("adds nothing when the packet has no world context", () => {
    expect(reviewPrompt(basePacket)).not.toContain("World opportunity context:");
  });
});
