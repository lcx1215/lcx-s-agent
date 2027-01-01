import { describe, expect, it } from "vitest";
import {
  PAIR_OPPORTUNITY_BOUNDARY,
  scanPairOpportunities,
  type PairOpportunity,
} from "./finance-pair-opportunity-scan.js";
import type { RelativeValueBar } from "./finance-relative-value-signal.js";

// One day after the last date in the default 140-day calendar (2026-10-18), so the freshness
// gate passes for in-calendar pairs and can be tested explicitly for stale ones.
const OBSERVED_AT = "2026-10-19T00:00:00.000Z";

function dates(n: number, start = "2026-06-01"): string[] {
  const out: string[] = [];
  const base = Date.parse(start + "T00:00:00.000Z");
  for (let i = 0; i < n; i += 1) {
    out.push(new Date(base + i * 86_400_000).toISOString().slice(0, 10));
  }
  return out;
}

function toBars(closes: readonly number[], calendar = dates(closes.length)): RelativeValueBar[] {
  return closes.map((close, index) => ({ date: calendar[index], close }));
}

/**
 * Two series sharing the same return pattern with a stationary AR(1) log-price spread.
 * Same construction independently verified in Python for finance-relative-value-signal.test.ts:
 * correlation 0.945, ADF -5.69, inside-band z -1.20. A 0.04 last-point perturbation clears
 * entryZ=2 without tripping the 0.35 split-jump guard.
 */
function buildTrackingPair(n = 140): { a: number[]; b: number[]; spread: number[] } {
  const la = [Math.log(100)];
  const lb = [Math.log(100)];
  const spread = [0];
  for (let i = 1; i < n; i += 1) {
    const sharedReturn = 0.01 * Math.sin(i * 0.7) + 0.003 * Math.sin(i * 2.1);
    const s = 0.7 * spread[i - 1] + 0.002 * Math.sin(i * 1.3);
    spread.push(s);
    la.push(la[i - 1] + sharedReturn);
    lb.push(lb[i - 1] + sharedReturn - s + (i > 1 ? spread[i - 2] : 0));
  }
  return { a: la.map(Math.exp), b: lb.map(Math.exp), spread };
}

function buildIndependentSeries(n = 140): number[] {
  const series = [100];
  for (let i = 1; i < n; i += 1) {
    series.push(series.at(-1)! * (1 + 0.01 * Math.sin(i * 1.37 + 2)));
  }
  return series;
}

function scan(pool: ReadonlyMap<string, readonly RelativeValueBar[]>) {
  return scanPairOpportunities(pool, { observedAt: OBSERVED_AT });
}

describe("scanPairOpportunities", () => {
  it("emits a two-leg pair with evidence, falsifier and no execution authority", () => {
    const { a, b, spread } = buildTrackingPair();
    // b's last point drops relative to a: log(A/B) jumps up -> short A, long B.
    const divergedB = [...b];
    divergedB[divergedB.length - 1] = a.at(-1)! * Math.exp(-(spread.at(-1)! + 0.04));
    const pool = new Map<string, readonly RelativeValueBar[]>([
      ["AAA", toBars(a)],
      ["BBB", toBars(divergedB)],
    ]);
    const found = scan(pool);
    expect(found).toHaveLength(1);
    const p = found[0];
    expect(p.longLeg).toBe("BBB");
    expect(p.shortLeg).toBe("AAA");
    expect(p.zScore).toBeGreaterThan(2);
    expect(p.correlation).toBeGreaterThan(0.8);
    expect(p.adfT).toBeLessThan(-2.89);
    expect(p.confidence).toBe(0.4);
    expect(p.boundary).toBe(PAIR_OPPORTUNITY_BOUNDARY);
    expect(p.executionAuthority).toBe("none");
    expect(p.falsifier.length).toBeGreaterThan(20);
    expect(p.evidence.length).toBeGreaterThanOrEqual(3);
    expect(p.firstDate).toBe(dates(140).at(-60));
    expect(p.lastDate).toBe(dates(140).at(-1));
  });

  it("emits the mirror legs when the first instrument falls behind", () => {
    const { a, b, spread } = buildTrackingPair();
    const divergedA = [...a];
    divergedA[divergedA.length - 1] = b.at(-1)! * Math.exp(spread.at(-1)! - 0.04);
    const pool = new Map<string, readonly RelativeValueBar[]>([
      ["AAA", toBars(divergedA)],
      ["BBB", toBars(b)],
    ]);
    const found = scan(pool);
    expect(found).toHaveLength(1);
    expect(found[0].longLeg).toBe("AAA");
    expect(found[0].shortLeg).toBe("BBB");
    expect(found[0].zScore).toBeLessThan(-2);
  });

  it("is silent when the spread is inside the entry band", () => {
    const { a, b } = buildTrackingPair();
    const pool = new Map<string, readonly RelativeValueBar[]>([
      ["AAA", toBars(a)],
      ["BBB", toBars(b)],
    ]);
    expect(scan(pool)).toEqual([]);
  });

  it("is silent when no pair clears the correlation threshold", () => {
    const { a } = buildTrackingPair();
    const pool = new Map<string, readonly RelativeValueBar[]>([
      ["AAA", toBars(a)],
      ["BBB", toBars(buildIndependentSeries())],
    ]);
    expect(scan(pool)).toEqual([]);
  });

  it("is silent on an unadjusted split-sized jump in one leg", () => {
    const { a, b, spread } = buildTrackingPair();
    const splitB = [...b];
    splitB[splitB.length - 1] = a.at(-1)! * Math.exp(-(spread.at(-1)! + 0.75));
    const pool = new Map<string, readonly RelativeValueBar[]>([
      ["AAA", toBars(a)],
      ["BBB", toBars(splitB)],
    ]);
    expect(scan(pool)).toEqual([]);
  });

  it("is silent on a trending (non-stationary) spread even when z is large", () => {
    const { a } = buildTrackingPair();
    // Constant drift difference keeps returns correlated but makes the log-ratio drift linearly.
    const trendingB = a.map((price, i) => price * Math.exp(-0.004 * i));
    const pool = new Map<string, readonly RelativeValueBar[]>([
      ["AAA", toBars(a)],
      ["BBB", toBars(trendingB)],
    ]);
    expect(
      scanPairOpportunities(pool, {
        observedAt: OBSERVED_AT,
        correlationThreshold: 0.1,
        entryZ: 0.5,
      }),
    ).toEqual([]);
  });

  it("never reuses an instrument across emitted pairs and respects maxPairs", () => {
    const { a, b, spread } = buildTrackingPair();
    const divergedB = [...b];
    divergedB[divergedB.length - 1] = a.at(-1)! * Math.exp(-(spread.at(-1)! + 0.04));
    // A second, weaker copy of A paired with a third name; A must not appear twice.
    const c = buildIndependentSeries();
    const divergedC = [...c];
    divergedC[divergedC.length - 1] = a.at(-1)! * Math.exp(-(spread.at(-1)! + 0.035));
    const pool = new Map<string, readonly RelativeValueBar[]>([
      ["AAA", toBars(a)],
      ["BBB", toBars(divergedB)],
      ["CCC", toBars(divergedC)],
    ]);
    const found = scanPairOpportunities(pool, {
      observedAt: OBSERVED_AT,
      correlationThreshold: 0.1,
      maxPairs: 2,
    });
    const legs: PairOpportunity[] = [...found];
    const used = legs.flatMap((p) => [p.longLeg, p.shortLeg]);
    expect(new Set(used).size).toBe(used.length);
    expect(found.length).toBeLessThanOrEqual(2);
  });

  it("aligns by session date rather than array position", () => {
    const { a, b, spread } = buildTrackingPair();
    const divergedB = [...b];
    divergedB[divergedB.length - 1] = a.at(-1)! * Math.exp(-(spread.at(-1)! + 0.04));
    // One series has an extra just-closed session; common calendar must still stop on the
    // shared date so the dislocation lands on the last SHARED date.
    const calendar = dates(a.length + 1);
    const extraA = [...a, a.at(-1)! * 1.0001];
    const pool = new Map<string, readonly RelativeValueBar[]>([
      ["AAA", toBars(extraA, calendar)],
      ["BBB", toBars(divergedB, calendar)],
    ]);
    const found = scan(pool);
    expect(found).toHaveLength(1);
    expect(found[0].lastDate).toBe(calendar[a.length - 1]);
    expect(found[0].zScore).toBeGreaterThan(2);
  });

  it("is silent when the last shared session is stale relative to observedAt", () => {
    const { a, b, spread } = buildTrackingPair();
    const divergedB = [...b];
    divergedB[divergedB.length - 1] = a.at(-1)! * Math.exp(-(spread.at(-1)! + 0.04));
    const pool = new Map<string, readonly RelativeValueBar[]>([
      ["AAA", toBars(a)],
      ["BBB", toBars(divergedB)],
    ]);
    // The same dislocation is valid on 2026-10-19, but must be refused 60 days later: a frozen
    // spread cannot be reported as a current opportunity.
    expect(scan(pool)).toHaveLength(1);
    expect(scanPairOpportunities(pool, { observedAt: "2026-12-18T00:00:00.000Z" })).toEqual([]);
  });

  it("refuses incoherent configuration rather than clamping it", () => {
    const { a, b } = buildTrackingPair();
    const pool = new Map<string, readonly RelativeValueBar[]>([
      ["AAA", toBars(a)],
      ["BBB", toBars(b)],
    ]);
    expect(
      scanPairOpportunities(pool, { observedAt: OBSERVED_AT, correlationThreshold: 1.5 }),
    ).toEqual([]);
  });
});
