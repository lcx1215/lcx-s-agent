import { describe, expect, it } from "vitest";
import {
  financeLeadLagFollowDecision,
  validateFinanceRelationFollowDeclaration,
} from "./finance-daily-strategy.js";
import { validateFinanceStrategyImplementation } from "./finance-strategy-implementation.js";

const rule = {
  ruleId: "relation_leadlag_IWM_SPY_v1",
  state: "active" as const,
  form: "relation_lead_lag_follow",
  formVersion: "1",
  emits: "target_weights",
  schedule: { kind: "daily" },
  instruments: ["IWM", "SPY"],
  body: { frozenRule: { leader: "IWM", follower: "SPY", lagSessions: 2 } },
};

describe("relation_lead_lag_follow execution owner", () => {
  it("validates the native declaration and dispatches to finance-daily-strategy", () => {
    const bound = validateFinanceRelationFollowDeclaration(rule);
    expect(bound.leader).toBe("IWM");
    expect(bound.follower).toBe("SPY");
    expect(bound.lagSessions).toBe(2);
    expect(validateFinanceStrategyImplementation(rule as never).owner).toBe(
      "finance-daily-strategy",
    );
  });

  it("refuses malformed declarations rather than substituting trend logic", () => {
    expect(() =>
      validateFinanceRelationFollowDeclaration({ ...rule, schedule: { kind: "monthly" } }),
    ).toThrow(/requires daily/u);
    expect(() =>
      validateFinanceRelationFollowDeclaration({
        ...rule,
        body: { frozenRule: { leader: "IWM", follower: "SPY", lagSessions: 20 } },
      }),
    ).toThrow(/lagSessions/u);
    expect(() =>
      validateFinanceRelationFollowDeclaration({ ...rule, instruments: ["SPY"] }),
    ).toThrow(/declared instruments/u);
  });

  it("decides long-only from the last completed bar and explicit lag", () => {
    expect(
      financeLeadLagFollowDecision({ leaderCloses: [100, 101, 105, 110], lagSessions: 2 }),
    ).toEqual({ holdFollower: true });
    expect(
      financeLeadLagFollowDecision({ leaderCloses: [100, 105, 101, 102], lagSessions: 2 }),
    ).toEqual({ holdFollower: false });
    expect(financeLeadLagFollowDecision({ leaderCloses: [100], lagSessions: 2 })).toEqual({
      holdFollower: false,
    });
  });
});
