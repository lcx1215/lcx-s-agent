import { describe, expect, it } from "vitest";
import {
  arbitrateEntry,
  MAX_CONSECUTIVE_DEFERRALS,
  opinionInfluence,
  tiltTargetsByOpinion,
  type SecondOpinion,
} from "./finance-evidence-arbiter.js";

const asOf = "2026-11-24T14:30:00.000Z";
const fresh = (direction: SecondOpinion["direction"], conviction: number): SecondOpinion => ({
  direction,
  conviction,
  asOf: "2026-11-23T22:31:00.000Z",
});
/** 70 right of 100: one-sided 95% Wilson lower bound ~0.62, influence ~0.24. */
const proven = { scored: 100, correct: 70 };
const unproven = { scored: 3, correct: 1 };

describe("opinionInfluence", () => {
  it("is zero until the record is long enough and better than a coin flip at its lower bound", () => {
    expect(opinionInfluence(unproven)).toBe(0);
    expect(opinionInfluence({ scored: 20, correct: 12 })).toBe(0);
    expect(opinionInfluence(proven)).toBeGreaterThan(0.2);
    expect(opinionInfluence(proven)).toBeLessThan(0.3);
  });
});

describe("tiltTargetsByOpinion", () => {
  const targets = [
    { instrument: "MU", weight: 0.5 },
    { instrument: "XOM", weight: 0.5 },
  ];

  it("changes nothing for an unproven source", () => {
    const tilt = tiltTargetsByOpinion({
      targets,
      opinions: new Map([["MU", fresh("buy", 0.45)]]),
      reliability: unproven,
      asOf,
    });
    expect(tilt.changes).toEqual([]);
    expect(tilt.weights.size).toBe(0);
  });

  it("adds to a position a proven source backs, funded from the rest of the same sleeve", () => {
    const tilt = tiltTargetsByOpinion({
      targets,
      opinions: new Map([["MU", fresh("buy", 0.45)]]),
      reliability: proven,
      asOf,
    });
    const mu = tilt.weights.get("MU") ?? 0;
    const xom = tilt.weights.get("XOM") ?? 0;
    expect(mu).toBeGreaterThan(0.5);
    expect(xom).toBeLessThan(0.5);
    expect(mu + xom).toBeCloseTo(1, 10);
    expect(tilt.changes.map((change) => change.instrument)).toEqual(["MU"]);
  });

  it("trims a position a proven source disagrees with, never below the floor", () => {
    const tilt = tiltTargetsByOpinion({
      targets,
      opinions: new Map([["MU", fresh("sell", 1)]]),
      reliability: { scored: 400, correct: 380 },
      asOf,
    });
    const mu = tilt.weights.get("MU") ?? 0;
    expect(mu).toBeLessThan(0.5);
    expect(mu / 0.5).toBeGreaterThan(0.5 * 0.5); // floor 0.5 before renormalisation
  });

  it("ignores stale opinions and excluded instruments", () => {
    const tilt = tiltTargetsByOpinion({
      targets: [...targets, { instrument: "SPY", weight: -0.2 }],
      opinions: new Map([
        ["MU", { ...fresh("buy", 0.45), asOf: "2026-11-01T00:00:00.000Z" }],
        ["SPY", fresh("buy", 0.9)],
      ]),
      reliability: proven,
      asOf,
      exclude: new Set(["SPY"]),
    });
    expect(tilt.changes).toEqual([]);
    expect(tilt.weights.has("SPY")).toBe(false);
  });
});

describe("arbitrateEntry", () => {
  it("never makes an exit or a cover wait", () => {
    expect(
      arbitrateEntry({
        action: "sell",
        opinion: fresh("buy", 1),
        reliability: proven,
        priorConsecutiveDeferrals: 0,
        asOf,
      }).defer,
    ).toBe(false);
    expect(
      arbitrateEntry({
        action: "buy",
        positionEffect: "close",
        opinion: fresh("sell", 1),
        reliability: proven,
        priorConsecutiveDeferrals: 0,
        asOf,
      }).defer,
    ).toBe(false);
  });

  it("keeps an entry in full against an unproven disagreement", () => {
    expect(
      arbitrateEntry({
        action: "buy",
        opinion: fresh("sell", 0.9),
        reliability: unproven,
        priorConsecutiveDeferrals: 0,
        asOf,
      }),
    ).toMatchObject({ defer: false, multiplier: 1, verdict: "unproven_disagreement" });
  });

  it("waits on a proven strong disagreement, then proceeds after the deferral budget", () => {
    const first = arbitrateEntry({
      action: "buy",
      opinion: fresh("sell", 0.45),
      reliability: proven,
      priorConsecutiveDeferrals: 0,
      asOf,
    });
    expect(first).toMatchObject({ defer: true, multiplier: 0, verdict: "deferred" });
    const exhausted = arbitrateEntry({
      action: "buy",
      opinion: fresh("sell", 0.45),
      reliability: proven,
      priorConsecutiveDeferrals: MAX_CONSECUTIVE_DEFERRALS,
      asOf,
    });
    expect(exhausted).toMatchObject({ defer: false, multiplier: 1, verdict: "proceeds" });
  });

  it("treats a short open as an entry", () => {
    expect(
      arbitrateEntry({
        action: "sell",
        positionEffect: "open",
        opinion: fresh("buy", 0.45),
        reliability: proven,
        priorConsecutiveDeferrals: 0,
        asOf,
      }).defer,
    ).toBe(true);
  });
});
