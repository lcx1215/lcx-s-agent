import { describe, expect, it } from "vitest";
import type { RelativeValueBar } from "./finance-relative-value-signal.js";
import {
  STATISTICAL_RELATION_BOUNDARY,
  scanStatisticalRelations,
} from "./finance-statistical-relation-scan.js";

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

/** Two series sharing a strong daily return pattern (statistically detectable regression). */
function buildRelatedPair(n = 140): { a: number[]; b: number[] } {
  const a = [100];
  const b = [100];
  for (let i = 1; i < n; i += 1) {
    const shared = 0.012 * Math.sin(i * 0.7) + 0.006 * Math.sin(i * 2.1);
    const idioA = 0.001 * Math.sin(i * 1.37 + 2);
    const idioB = 0.001 * Math.sin(i * 2.53 + 0.5);
    a.push(a.at(-1)! * (1 + shared + idioA));
    b.push(b.at(-1)! * (1 + shared + idioB));
  }
  return { a, b };
}

/** Independent return pattern, uncorrelated with the related pair. */
function buildIndependentSeries(n = 140): number[] {
  const out = [100];
  for (let i = 1; i < n; i += 1) {
    out.push(out.at(-1)! * (1 + 0.01 * Math.sin(i * 1.93 + 0.4)));
  }
  return out;
}

function scan(pool: ReadonlyMap<string, readonly RelativeValueBar[]>) {
  return scanStatisticalRelations(pool, { observedAt: OBSERVED_AT });
}

describe("scanStatisticalRelations", () => {
  it("finds a FDR-significant return regression with evidence and no execution authority", () => {
    const { a, b } = buildRelatedPair();
    const pool = new Map<string, readonly RelativeValueBar[]>([
      ["AAA", toBars(a)],
      ["BBB", toBars(b)],
    ]);
    const found = scan(pool);
    const relation = found.find((f) => f.kind === "concurrent_relation");
    expect(relation).toBeDefined();
    expect(relation!.instruments).toEqual(["AAA", "BBB"]);
    expect(relation!.label).toContain("FDR");
    expect(relation!.evidence.some((e) => e.includes("FDR q="))).toBe(true);
    expect(relation!.evidence.some((e) => e.includes("levels-vs-differences"))).toBe(true);
    expect(relation!.falsifier.length).toBeGreaterThan(20);
    expect(relation!.nextCheck.length).toBeGreaterThan(20);
    expect(relation!.boundary).toBe(STATISTICAL_RELATION_BOUNDARY);
    expect(relation!.executionAuthority).toBe("none");
  });

  it("is silent on independent series with no relation", () => {
    const { a } = buildRelatedPair();
    const pool = new Map<string, readonly RelativeValueBar[]>([
      ["AAA", toBars(a)],
      ["BBB", toBars(buildIndependentSeries())],
    ]);
    expect(scan(pool).some((f) => f.kind === "concurrent_relation")).toBe(false);
  });

  it("profiles fat-tailed return distributions as open questions", () => {
    const a = [100];
    for (let i = 1; i < 140; i += 1) {
      const jump = i === 130 ? 0.14 : 0.002 * Math.sin(i * 0.9);
      a.push(a.at(-1)! * (1 + jump));
    }
    const pool = new Map<string, readonly RelativeValueBar[]>([["AAA", toBars(a)]]);
    const found = scan(pool);
    expect(found.some((f) => f.kind === "data_profile" && f.label.includes("fat tails"))).toBe(
      true,
    );
  });

  it("profiles significant lag-1 autocorrelation in returns", () => {
    const a = [100];
    for (let i = 1; i < 140; i += 1) {
      a.push(a.at(-1)! * (1 + 0.008 * Math.sin(i * 1.9)));
    }
    const pool = new Map<string, readonly RelativeValueBar[]>([["AAA", toBars(a)]]);
    const found = scan(pool);
    expect(
      found.some((f) => f.kind === "data_profile" && f.label.includes("lag-1 autocorrelation")),
    ).toBe(true);
  });

  it("refuses stale last sessions so frozen tape is not reported as a live relation", () => {
    const { a, b } = buildRelatedPair();
    const pool = new Map<string, readonly RelativeValueBar[]>([
      ["AAA", toBars(a)],
      ["BBB", toBars(b)],
    ]);
    expect(scan(pool).some((f) => f.kind === "concurrent_relation")).toBe(true);
    expect(scanStatisticalRelations(pool, { observedAt: "2026-12-20T00:00:00.000Z" })).toEqual([]);
  });

  it("never reuses an instrument across emitted findings", () => {
    const { a, b } = buildRelatedPair();
    const c = buildRelatedPair().b.map((price, i) => price * (1 + 0.0005 * i));
    const pool = new Map<string, readonly RelativeValueBar[]>([
      ["AAA", toBars(a)],
      ["BBB", toBars(b)],
      ["CCC", toBars(c)],
    ]);
    const found = scanStatisticalRelations(pool, {
      observedAt: OBSERVED_AT,
      maxItems: 10,
    });
    const instruments = found.flatMap((f) => f.instruments);
    expect(new Set(instruments).size).toBe(instruments.length);
  });

  it("refuses incoherent configuration rather than clamping it", () => {
    const { a, b } = buildRelatedPair();
    const pool = new Map<string, readonly RelativeValueBar[]>([
      ["AAA", toBars(a)],
      ["BBB", toBars(b)],
    ]);
    expect(scanStatisticalRelations(pool, { observedAt: OBSERVED_AT, alpha: 0 })).toEqual([]);
    expect(scanStatisticalRelations(pool, { observedAt: OBSERVED_AT, maxLag: 0 })).toEqual([]);
  });

  it("names the Granger driver and lag-consistent direction as the leader", () => {
    const lcg = (seed: number) => {
      let s = seed >>> 0;
      return () => {
        s = (s * 1664525 + 1013904223) >>> 0;
        return s / 2 ** 32 - 0.5;
      };
    };
    const n = 200;
    const lag = 3;
    const u = lcg(42);
    const v = lcg(777);
    const retsA = Array.from({ length: n }, () => u() * 0.02);
    const retsB = Array.from({ length: n }, (_, i) =>
      i >= lag ? 1.1 * retsA[i - lag] + v() * 0.008 : v() * 0.008,
    );
    const toCloses = (rets: readonly number[]) => {
      const out = [100];
      for (const r of rets) {
        out.push(out.at(-1)! * (1 + r));
      }
      return out;
    };
    const calendar = dates(n, "2026-06-01");
    const observedAt = new Date(Date.parse("2026-06-01T00:00:00Z") + n * 86_400_000).toISOString();
    const a = toCloses(retsA);
    const b = toCloses(retsB);
    const forward = scanStatisticalRelations(
      new Map([
        ["AAA", toBars(a, calendar)],
        ["BBB", toBars(b, calendar)],
      ]),
      { observedAt, screenCorrelation: 0.0001 },
    ).filter((f) => f.kind === "lead_lag_relation");
    expect(forward.map((f) => f.label)).toEqual([
      expect.stringContaining(
        "AAA shows statistical predictive precedence over BBB (leader leads by 3 session(s)",
      ),
    ]);

    const swapped = scanStatisticalRelations(
      new Map([
        ["AAA", toBars(b, calendar)],
        ["BBB", toBars(a, calendar)],
      ]),
      { observedAt, screenCorrelation: 0.0001 },
    ).filter((f) => f.kind === "lead_lag_relation");
    expect(swapped.map((f) => f.label)).toEqual([
      expect.stringContaining(
        "BBB shows statistical predictive precedence over AAA (leader leads by 3 session(s)",
      ),
    ]);
  });

  it("keeps correlation FDR q-values independent of the top-K shortlist cut", () => {
    const rng = (seed: number) => {
      let s = seed >>> 0;
      return () => {
        s = (s * 1664525 + 1013904223) >>> 0;
        return s / 2 ** 32 - 0.5;
      };
    };
    const makePair = (rho: number, seedA: number, seedB: number, n = 60) => {
      const rA = rng(seedA);
      const rB = rng(seedB);
      const a = [100];
      const b = [100];
      for (let i = 0; i < n; i += 1) {
        const ra = rA();
        const rb = rho * ra + Math.sqrt(1 - rho * rho) * rB();
        a.push(a.at(-1)! * (1 + ra * 0.03));
        b.push(b.at(-1)! * (1 + rb * 0.03));
      }
      return { a: toBars(a), b: toBars(b) };
    };
    // Two non-overlapping pairs (disjoint instruments avoid cross-finding dedup); both clear
    // screenCorrelation and belong to the same full screened BH family.
    const p1 = makePair(0.42, 101, 202);
    const p2 = makePair(0.34, 303, 404);
    const p3 = makePair(0.12, 505, 606);
    const pool = new Map<string, readonly RelativeValueBar[]>([
      ["AAA", p1.a],
      ["BBB", p1.b],
      ["CCC", p2.a],
      ["DDD", p2.b],
    ]);
    const poolWithWeakPair = new Map([...pool, ["EEE", p3.a], ["FFF", p3.b]]);
    const readTopFinding = (input: typeof pool) =>
      scanStatisticalRelations(input, {
        observedAt: OBSERVED_AT,
        screenCorrelation: 0.05,
        // maxItems=2 keeps profileBudget=0 so profile findings cannot consume instruments.
        maxItems: 2,
        maxStalenessDays: 150,
        alpha: 0.5,
      }).find((f) => f.kind === "concurrent_relation");
    const readQ = (evidence: readonly string[]) => {
      const match = evidence[1].match(/raw p=([0-9.]+), FDR q=([0-9.]+)/u);
      expect(match).not.toBeNull();
      return { rawP: Number(match![1]), qCorr: Number(match![2]) };
    };
    const base = readTopFinding(pool);
    const expanded = readTopFinding(poolWithWeakPair);
    expect(base).toBeDefined();
    expect(expanded?.id).toBe(base!.id);
    const one = readQ(base!.evidence);
    const all = readQ(expanded!.evidence);
    // Every screened pair contributes to the BH family, including weak pairs that would
    // have been cut by a top-K shortlist.
    expect(one.qCorr).toBeGreaterThan(one.rawP);
    expect(all.qCorr).toBeGreaterThanOrEqual(one.qCorr);
  });

  it("counts below-screen pairs in the BH family instead of screening before correction", () => {
    const rng = (seed: number) => {
      let s = seed >>> 0;
      return () => {
        s = (s * 1664525 + 1013904223) >>> 0;
        return s / 2 ** 32 - 0.5;
      };
    };
    const makePair = (rho: number, seedA: number, seedB: number, n = 60) => {
      const rA = rng(seedA);
      const rB = rng(seedB);
      const a = [100];
      const b = [100];
      for (let i = 0; i < n; i += 1) {
        const ra = rA();
        const rb = rho * ra + Math.sqrt(1 - rho * rho) * rB();
        a.push(a.at(-1)! * (1 + ra * 0.03));
        b.push(b.at(-1)! * (1 + rb * 0.03));
      }
      return { a: toBars(a), b: toBars(b) };
    };
    const p1 = makePair(0.55, 101, 202);
    const p2 = makePair(0.05, 303, 404);
    const base = new Map<string, readonly RelativeValueBar[]>([
      ["AAA", p1.a],
      ["BBB", p1.b],
    ]);
    const withWeakPair = new Map([...base, ["EEE", p2.a], ["FFF", p2.b]]);
    const readQ = (input: typeof base) => {
      const finding = scanStatisticalRelations(input, {
        observedAt: OBSERVED_AT,
        maxItems: 2,
        maxStalenessDays: 150,
        alpha: 0.5,
      }).find((f) => f.kind === "concurrent_relation");
      expect(finding).toBeDefined();
      const match = finding!.evidence[1].match(/raw p=([0-9.]+), FDR q=([0-9.]+)/u);
      expect(match).not.toBeNull();
      return { rawP: Number(match![1]), qCorr: Number(match![2]) };
    };
    const one = readQ(base);
    const all = readQ(withWeakPair);
    expect(all.qCorr).toBeGreaterThan(one.qCorr);
  });
});
