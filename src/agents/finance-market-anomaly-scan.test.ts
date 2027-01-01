import { describe, expect, it } from "vitest";
import { MARKET_ANOMALY_BOUNDARY, scanMarketAnomalies } from "./finance-market-anomaly-scan.js";
import type { RelativeValueBar } from "./finance-relative-value-signal.js";

const OBSERVED_AT = "2026-10-19T00:00:00.000Z";

function dates(n: number, start = "2026-06-01"): string[] {
  const base = Date.parse(start + "T00:00:00.000Z");
  return Array.from({ length: n }, (_, i) =>
    new Date(base + i * 86_400_000).toISOString().slice(0, 10),
  );
}

function toBars(closes: readonly number[], calendar = dates(closes.length)): RelativeValueBar[] {
  return closes.map((close, index) => ({ date: calendar[index], close }));
}

/** Quiet but non-degenerate series: small deterministic oscillation, no anomaly. */
function quietSeries(n = 140, amp = 0.004): number[] {
  const out = [100];
  for (let i = 1; i < n; i += 1) {
    out.push(out.at(-1)! * (1 + amp * Math.sin(i * 0.9)));
  }
  return out;
}

/** Two series sharing returns for the first 120 sessions, then decoupling. */
function buildBreakdownPair(): { a: number[]; b: number[] } {
  const a = [100];
  const b = [100];
  for (let i = 1; i < 140; i += 1) {
    const shared = 0.01 * Math.sin(i * 0.7) + 0.003 * Math.sin(i * 2.1);
    const own = i >= 130 ? 0.03 * Math.sin(i * 3.7 + 1) : 0;
    a.push(a.at(-1)! * (1 + shared));
    b.push(b.at(-1)! * (1 + shared + own));
  }
  return { a, b };
}

/** Two highly correlated series with non-degenerate spread noise, plus a recent drift on one leg. */
function buildDivergencePair(): { a: number[]; b: number[] } {
  const a = [100];
  const b = [100];
  for (let i = 1; i < 140; i += 1) {
    const shared = 0.01 * Math.sin(i * 0.7) + 0.003 * Math.sin(i * 2.1);
    const na = 0.001 * Math.sin(i * 1.37 + 2);
    const nb = 0.001 * Math.sin(i * 2.53 + 0.5);
    const drift = i >= 130 ? 0.006 : 0;
    a.push(a.at(-1)! * (1 + shared + drift + na));
    b.push(b.at(-1)! * (1 + shared + nb));
  }
  return { a, b };
}

function scan(pool: ReadonlyMap<string, readonly RelativeValueBar[]>) {
  return scanMarketAnomalies(pool, { observedAt: OBSERVED_AT });
}

describe("scanMarketAnomalies", () => {
  it("stays silent on a quiet universe with no dislocations", () => {
    const pool = new Map<string, readonly RelativeValueBar[]>([
      ["AAA", toBars(quietSeries())],
      ["BBB", toBars(quietSeries(140, 0.003))],
    ]);
    expect(scan(pool)).toEqual([]);
  });

  it("notices a single-name return shock without any preset sector or theme", () => {
    const a = quietSeries();
    a[a.length - 1] = a[a.length - 2] * 1.09;
    const pool = new Map<string, readonly RelativeValueBar[]>([["AAA", toBars(a)]]);
    const found = scan(pool);
    expect(found).toHaveLength(1);
    expect(found[0].kind).toBe("return_shock");
    expect(found[0].instruments).toEqual(["AAA"]);
    expect(found[0].label).toContain("9.0%");
    expect(found[0].boundary).toBe(MARKET_ANOMALY_BOUNDARY);
    expect(found[0].executionAuthority).toBe("none");
    expect(found[0].falsifier.length).toBeGreaterThan(20);
    expect(found[0].nextCheck.length).toBeGreaterThan(20);
  });

  it("notices a volatility regime shift", () => {
    const a = quietSeries(140, 0.004);
    for (let i = 130; i < 140; i += 1) {
      a[i] = a[i - 1] * (1 + 0.03 * Math.sin(i * 2.3));
    }
    // Damp the final session so the single-day shock gate does not consume the instrument first.
    a[a.length - 1] = a[a.length - 2] * (1 + 0.004 * Math.sin(139 * 0.9));
    const pool = new Map<string, readonly RelativeValueBar[]>([["AAA", toBars(a)]]);
    const found = scan(pool);
    expect(found.some((f) => f.kind === "volatility_shift")).toBe(true);
  });

  it("discovers a correlation breakdown across an unpreset pair", () => {
    const { a, b } = buildBreakdownPair();
    const pool = new Map<string, readonly RelativeValueBar[]>([
      ["AAA", toBars(a)],
      ["BBB", toBars(b)],
    ]);
    const found = scan(pool);
    expect(found.some((f) => f.kind === "correlation_breakdown")).toBe(true);
    const breakdown = found.find((f) => f.kind === "correlation_breakdown")!;
    expect(breakdown.instruments).toEqual(["AAA", "BBB"]);
    expect(breakdown.label).toContain("correlation fell");
  });

  it("discovers a relative divergence when one leg outpaces a still-correlated peer", () => {
    const { a, b } = buildDivergencePair();
    const pool = new Map<string, readonly RelativeValueBar[]>([
      ["AAA", toBars(a)],
      ["BBB", toBars(b)],
    ]);
    const found = scanMarketAnomalies(pool, { observedAt: OBSERVED_AT, maxItems: 10 });
    expect(found.some((f) => f.kind === "relative_divergence")).toBe(true);
  });

  it("names the outpaced leg from the recent cumulative gap, not the improvement over the prior gap", () => {
    const a = [100];
    const b = [100];
    for (let i = 1; i < 140; i += 1) {
      const shared = 0.01 * Math.sin(i * 0.7) + 0.003 * Math.sin(i * 2.1);
      const na = 0.001 * Math.sin(i * 1.37 + 2);
      const nb = 0.001 * Math.sin(i * 2.53 + 0.5);
      // A lags B strongly in the prior window, then the gap narrows but stays negative:
      // recentMean > priorMean (improvement) must not relabel A as the outpaced leg.
      const drift =
        i >= 130 ? -0.002 - 0.001 * Math.cos(i * 3.1) : -0.008 - 0.001 * Math.cos(i * 3.1);
      a.push(a.at(-1)! * (1 + shared + drift + na));
      b.push(b.at(-1)! * (1 + shared + nb));
    }
    const found = scanMarketAnomalies(
      new Map([
        ["AAA", toBars(a)],
        ["BBB", toBars(b)],
      ]),
      { observedAt: OBSERVED_AT, maxItems: 10 },
    );
    const divergence = found.find((f) => f.kind === "relative_divergence");
    expect(divergence).toBeDefined();
    expect(divergence!.label).toContain("BBB outpaced AAA");
  });

  it("never reuses an instrument across emitted questions", () => {
    const a = quietSeries();
    a[a.length - 1] = a[a.length - 2] * 1.09;
    const b = quietSeries();
    b[b.length - 1] = b[b.length - 2] * 1.08;
    const pool = new Map<string, readonly RelativeValueBar[]>([
      ["AAA", toBars(a)],
      ["BBB", toBars(b)],
    ]);
    const found = scan(pool);
    const instruments = found.flatMap((f) => f.instruments);
    expect(new Set(instruments).size).toBe(instruments.length);
  });

  it("refuses stale last sessions so frozen tape is not reported as a live anomaly", () => {
    const a = quietSeries();
    a[a.length - 1] = a[a.length - 2] * 1.09;
    const pool = new Map<string, readonly RelativeValueBar[]>([["AAA", toBars(a)]]);
    expect(scan(pool)).toHaveLength(1);
    expect(scanMarketAnomalies(pool, { observedAt: "2026-12-20T00:00:00.000Z" })).toEqual([]);
  });

  it("refuses incoherent configuration rather than clamping it", () => {
    expect(scanMarketAnomalies(new Map(), { observedAt: OBSERVED_AT, shockZ: -1 })).toEqual([]);
  });
});
