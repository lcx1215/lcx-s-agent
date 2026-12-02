import { describe, expect, it } from "vitest";
import {
  OUTCOME_CORRELATION_DEFAULT,
  OUTCOME_CORRELATION_FLOOR,
  effectiveOutcomeRecord,
  meanBound,
  normalCdf,
  normalQuantile,
  probabilisticSharpe,
} from "./finance-confidence-bounds.js";
import { financeExecutionQualityRow } from "./finance-daily-cycle.js";
import { opinionInfluence, opinionReliability } from "./finance-evidence-arbiter.js";
import { financeExecutionPriceCollarIssue } from "./finance-execution-safety.js";
import { compileExecutionIntent, marketableLimitPrice } from "./finance-intent-compiler.js";

const day = (n: number) => new Date(Date.UTC(2026, 8, 1 + n, 9)).toISOString();

describe("effective sample size of overlapping, correlated directional calls", () => {
  it("counts one night of 20 calls as about two independent ones", () => {
    const rows = Array.from({ length: 20 }, (_, i) => ({
      asOf: day(0),
      outcome: (i % 2) as 0 | 1,
    }));
    const record = effectiveOutcomeRecord(rows);
    expect(record.raw).toBe(20);
    expect(record.correlation).toBe(OUTCOME_CORRELATION_DEFAULT);
    expect(record.effective).toBeCloseTo(20 / (1 + 19 * 0.5), 6);
    expect(record.effectiveCorrect / record.effective).toBeCloseTo(0.5, 6);
  });

  it("treats calls a full horizon apart as independent", () => {
    const rows = Array.from({ length: 10 }, (_, i) => ({ asOf: day(i * 14), outcome: 1 as const }));
    const record = effectiveOutcomeRecord(rows);
    expect(record.windows).toBe(10);
    expect(record.effective).toBeCloseTo(10, 6);
  });

  it("never estimates the correlation below the floor", () => {
    const rows = Array.from({ length: 60 }, (_, i) => ({
      asOf: day(Math.floor(i / 6) * 14),
      outcome: (i % 2) as 0 | 1,
    }));
    const record = effectiveOutcomeRecord(rows);
    expect(record.correlation).toBeGreaterThanOrEqual(OUTCOME_CORRELATION_FLOOR);
    expect(record.effective).toBeLessThan(record.raw);
  });

  it("stops a second opinion with 70% on 40 calls over two nights from earning influence", () => {
    const lines = Array.from({ length: 40 }, (_, i) =>
      JSON.stringify({ asOf: day(i < 20 ? 0 : 14), outcome: i % 10 < 7 ? 1 : 0 }),
    );
    const reliability = opinionReliability(lines);
    expect(reliability.scored).toBe(40);
    expect(reliability.effectiveScored).toBeLessThan(6);
    // On raw counts 28/40 clears the 95% Wilson bound; on ~4 independent calls it cannot.
    expect(opinionInfluence({ scored: 40, correct: 28 })).toBeGreaterThan(0);
    expect(opinionInfluence(reliability)).toBe(0);
  });
});

describe("marketable limit orders and the price collar", () => {
  it("rounds a buy limit up and a sell limit down to the cent", () => {
    expect(marketableLimitPrice(100, "buy", 20)).toBe(100.2);
    expect(marketableLimitPrice(100.001, "buy", 20)).toBe(100.21);
    expect(marketableLimitPrice(100, "sell", 20)).toBe(99.8);
  });

  it("compiles a marketable limit sized at its limit, and keeps exact closes as market orders", () => {
    const base = {
      conclusion: {
        conclusionId: "c-limit",
        instrument: "SPY",
        direction: "buy" as const,
        conviction: 1,
        thesis: "trend",
        assetClass: "us_equity",
        horizonDays: 30,
        invalidationPrice: 90,
      },
      market: { referencePrice: 100, referencePriceAt: "2026-11-24T15:00:00.000Z" },
      equity: 1_000_000,
      runAuthorizationId: "auth-limit",
      maxAuthorizedNotional: 10_000,
    };
    const limited = compileExecutionIntent({ ...base, marketableLimitBps: 20 });
    expect(limited.ok).toBe(true);
    if (limited.ok) {
      expect(limited.intent.orderType).toBe("limit");
      expect(limited.intent.limitPrice).toBe(100.2);
      expect(limited.intent.quantity * 100.2).toBeLessThanOrEqual(10_000);
    }
    const plain = compileExecutionIntent(base);
    expect(plain.ok && plain.intent.orderType).toBe("market");
    const close = compileExecutionIntent({ ...base, marketableLimitBps: 20, quantityOverride: 5 });
    expect(close.ok && close.intent.orderType).toBe("market");
  });

  it("refuses a limit more than 3% from the live quote", () => {
    expect(financeExecutionPriceCollarIssue({ limitPrice: 100.2 }, 100)).toBeUndefined();
    expect(financeExecutionPriceCollarIssue({ limitPrice: 104 }, 100)).toBe(
      "execution_safety_limit_price_outside_collar",
    );
    expect(financeExecutionPriceCollarIssue({}, 100)).toBeUndefined();
  });
});

describe("implementation shortfall record", () => {
  it("splits a buy into delay, half spread and execution, with a live-like shadow fill", () => {
    const row = financeExecutionQualityRow({
      at: "2026-11-24T15:01:00.000Z",
      runAuthorizationId: "auth",
      instrument: "SPY",
      side: "buy",
      decisionPrice: 100,
      decisionAt: "2026-11-23",
      quote: {
        referencePrice: 100.11,
        referencePriceAt: "2026-11-24T15:00:00.000Z",
        sourceUrlOrArtifact: "test",
        bidPrice: 100.09,
        askPrice: 100.11,
        maxAgeMs: 60_000,
      },
      limitPrice: 100.32,
      fillPrice: 100.1,
      filledQuantity: 10,
      notional: 1001.1,
    });
    expect(row?.status).toBe("filled");
    expect(row?.delayBps).toBeCloseTo(10, 1);
    expect(row?.halfSpreadBps).toBeCloseTo(1, 1);
    expect(row?.executionBps).toBeCloseTo(0, 1);
    // Paper filled at mid; a live buy pays the ask plus a bit, about 2 bps worse.
    expect(row?.shadowGapBps).toBeCloseTo(2, 0);
  });
});

describe("correlated closes and the paper track record", () => {
  it("inflates a mean's standard error by the design effect", () => {
    const values = [0.01, -0.005, 0.02, 0.0, 0.015, -0.01, 0.005, 0.01, 0.0, 0.02];
    const independent = meanBound(values, 1.645);
    const correlated = meanBound(values, 1.645, { intraClassCorrelation: 0.3 });
    expect(independent && correlated).toBeTruthy();
    expect(correlated!.standardError / independent!.standardError).toBeCloseTo(
      Math.sqrt(1 + 9 * 0.3),
      6,
    );
    expect(correlated!.lower).toBeLessThan(independent!.lower);
  });

  it("has a normal CDF and quantile that agree", () => {
    expect(normalCdf(1.96)).toBeCloseTo(0.975, 4);
    expect(normalQuantile(0.975)).toBeCloseTo(1.96, 3);
    expect(normalQuantile(1 - 0.05 / 13)).toBeCloseTo(2.66, 1);
  });

  it("refuses a short lucky record and accepts a long steady one", () => {
    let seed = 7;
    const noise = () => {
      seed = (seed * 16807) % 2147483647;
      return seed / 2147483647 - 0.5;
    };
    const short = Array.from({ length: 20 }, () => 0.002 + 0.01 * noise());
    const long = Array.from({ length: 250 }, () => 0.001 + 0.01 * noise());
    const s = probabilisticSharpe(short)!;
    const l = probabilisticSharpe(long)!;
    expect(l.observations).toBe(250);
    expect(l.probabilisticSharpe).toBeGreaterThan(0.95);
    expect(l.observations).toBeGreaterThan(l.minimumTrackRecord);
    expect(s.minimumTrackRecord).toBeGreaterThan(0);
  });
});

describe("excess-basis records", () => {
  it("credits one night of excess-scored calls with more independent evidence", () => {
    const absolute = Array.from({ length: 10 }, (_, i) => ({
      asOf: day(0),
      outcome: (i % 2) as 0 | 1,
    }));
    const excess = absolute.map((row) => ({
      ...row,
      outcomeBasis: "excess_vs_benchmark" as const,
    }));
    const a = effectiveOutcomeRecord(absolute);
    const e = effectiveOutcomeRecord(excess);
    expect(a.correlation).toBe(0.5);
    expect(e.correlation).toBe(0.25);
    expect(e.effective).toBeGreaterThan(a.effective);
  });

  it("keeps the market-level prior for a mixed record", () => {
    const mixed = [
      { asOf: day(0), outcome: 1 as const, outcomeBasis: "excess_vs_benchmark" as const },
      { asOf: day(0), outcome: 0 as const },
    ];
    expect(effectiveOutcomeRecord(mixed).correlation).toBe(0.5);
  });
});
