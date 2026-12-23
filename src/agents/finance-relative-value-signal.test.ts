import { describe, expect, it } from "vitest";
import {
  RELATIVE_VALUE_SOURCE_ID,
  relativeValueSpreadSignal,
  type RelativeValueBar,
  type RelativeValuePeer,
} from "./finance-relative-value-signal.js";
import { fuseSignals } from "./finance-signal-fusion.js";

const OBSERVED_AT = "2026-12-24T00:00:00.000Z";

/** A fixed ascending calendar so two series can share session dates or deliberately diverge. */
function dates(n: number, start = "2026-06-01"): string[] {
  const out: string[] = [];
  const dayMs = 86_400_000;
  const base = Date.parse(start + "T00:00:00.000Z");
  for (let i = 0; i < n; i += 1) {
    out.push(new Date(base + i * dayMs).toISOString().slice(0, 10));
  }
  return out;
}

function toBars(closes: readonly number[], calendar = dates(closes.length)): RelativeValueBar[] {
  return closes.map((close, index) => ({ date: calendar[index], close }));
}

/**
 * Two series sharing the same return pattern, with a stationary AR(1) log-price spread between
 * them (the mean-reverting pairs-trading setup this signal is meant to detect). Numerically
 * verified before writing this test (independently, in Python): return correlation 0.945, spread
 * z-score -1.20 over the default 60-day window -- inside the default entryZ=2 band, so this pair
 * alone must stay silent. ADF t on the spread history is -5.69, well below the 5% DF cutoff of
 * -2.89, so the pair is genuinely stationary. Its latest-point perturbation is 0.04, so a sell
 * or buy scenario built on it stays under the 0.35 split-jump guard while clearing entryZ.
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

/**
 * 30% of `a`'s return shape blended with 70% independent noise. Verified numerically before
 * writing this test: correlation against `a` comes out to ~0.40 -- positive, but below the
 * default 0.8 threshold, so this exercises the "peer found but too weak" path specifically,
 * distinct from "no peer at all" (which a negative or ~0 correlation would hit instead, since
 * only positively correlated peers are ranked as a "best" candidate in the first place).
 */
function buildWeaklyCorrelatedSeries(n = 140): number[] {
  const series = [100];
  for (let i = 1; i < n; i += 1) {
    const aReturn = 0.01 * Math.sin(i * 0.7) + 0.003 * Math.sin(i * 2.1);
    const independent = 0.01 * Math.sin(i * 1.37 + 2);
    const blended = 0.3 * aReturn + 0.7 * independent;
    series.push(series.at(-1)! * (1 + blended));
  }
  return series;
}

/** Independent return pattern sharing no structure with `buildTrackingPair`'s `a`. */
function buildIndependentSeries(n = 140): number[] {
  const series = [100];
  for (let i = 1; i < n; i += 1) {
    series.push(series.at(-1)! * (1 + 0.01 * Math.sin(i * 1.37 + 2)));
  }
  return series;
}

describe("relativeValueSpreadSignal", () => {
  it("stays silent with no peers at all", () => {
    const { a } = buildTrackingPair();
    const signal = relativeValueSpreadSignal("AAA", toBars(a), [], { observedAt: OBSERVED_AT });
    expect(signal.direction).toBe("hold");
    expect(signal.strength).toBe(0);
    expect(signal.confidence).toBe(0);
    expect(signal.sourceId).toBe(RELATIVE_VALUE_SOURCE_ID);
  });

  it("stays silent when a peer is positively correlated but below the trust threshold", () => {
    const { a } = buildTrackingPair();
    const weak = buildWeaklyCorrelatedSeries();
    const peers: RelativeValuePeer[] = [{ instrument: "BBB", bars: toBars(weak) }];
    const signal = relativeValueSpreadSignal("AAA", toBars(a), peers, { observedAt: OBSERVED_AT });
    expect(signal.direction).toBe("hold");
    expect(signal.ref).toContain("below threshold");
  });

  it("ignores a negatively correlated peer even if its magnitude would clear the threshold", () => {
    const { a } = buildTrackingPair();
    // Mirror image: identical magnitude of co-movement, opposite sign.
    const inverse = a.map((close, index) => (index === 0 ? close : 200 - close));
    const peers: RelativeValuePeer[] = [{ instrument: "INV", bars: toBars(inverse) }];
    const signal = relativeValueSpreadSignal("AAA", toBars(a), peers, { observedAt: OBSERVED_AT });
    expect(signal.direction).toBe("hold");
  });

  it("stays silent when a correlated pair's spread is inside the entry band", () => {
    const { a, b } = buildTrackingPair();
    const peers: RelativeValuePeer[] = [{ instrument: "BBB", bars: toBars(b) }];
    const signal = relativeValueSpreadSignal("AAA", toBars(a), peers, { observedAt: OBSERVED_AT });
    expect(signal.direction).toBe("hold");
    expect(signal.ref).toContain("entry band");
  });

  it("votes sell when this instrument has run ahead of a correlated peer", () => {
    const { a, b, spread } = buildTrackingPair();
    // b's last point drops ~4% relative to a: a is now relatively expensive vs its peer.
    // Verified numerically: correlation 0.889 (above the 0.8 default), spread z-score +7.42,
    // ADF t -5.69 (below the 5% cutoff), max daily jump 0.038 (below the 0.35 split guard).
    const divergedB = [...b];
    divergedB[divergedB.length - 1] = a.at(-1)! * Math.exp(-(spread.at(-1)! + 0.04));
    const peers: RelativeValuePeer[] = [{ instrument: "BBB", bars: toBars(divergedB) }];
    const signal = relativeValueSpreadSignal("AAA", toBars(a), peers, { observedAt: OBSERVED_AT });
    expect(signal.direction).toBe("sell");
    expect(signal.strength).toBeGreaterThan(0);
    expect(signal.strength).toBeLessThanOrEqual(1);
    expect(signal.confidence).toBeGreaterThan(0);
    expect(signal.confidence).toBeLessThanOrEqual(0.4);
    expect(signal.ref).toContain("BBB");
    expect(signal.ref).toContain("adf=");
    expect(signal.ref).toContain("dates=");
  });

  it("votes buy when this instrument has fallen behind a correlated peer", () => {
    const { a, b, spread } = buildTrackingPair();
    // The mirror of the sell case: a's last point drops ~4% relative to b.
    // Verified numerically: correlation 0.889, spread z-score -7.42.
    const divergedA = [...a];
    divergedA[divergedA.length - 1] = b.at(-1)! * Math.exp(spread.at(-1)! - 0.04);
    const peers: RelativeValuePeer[] = [{ instrument: "BBB", bars: toBars(b) }];
    const signal = relativeValueSpreadSignal("AAA", toBars(divergedA), peers, {
      observedAt: OBSERVED_AT,
    });
    expect(signal.direction).toBe("buy");
  });

  it("picks the single best-correlated peer rather than averaging across several", () => {
    const { a, b, spread } = buildTrackingPair();
    const divergedB = [...b];
    divergedB[divergedB.length - 1] = a.at(-1)! * Math.exp(-(spread.at(-1)! + 0.04));
    const weak = buildIndependentSeries();
    const peers: RelativeValuePeer[] = [
      { instrument: "WEAK", bars: toBars(weak) },
      { instrument: "BBB", bars: toBars(divergedB) },
    ];
    const signal = relativeValueSpreadSignal("AAA", toBars(a), peers, { observedAt: OBSERVED_AT });
    expect(signal.ref).toContain("BBB");
    expect(signal.ref).not.toContain("WEAK");
  });

  it("never treats the instrument itself as its own peer", () => {
    const { a } = buildTrackingPair();
    const peers: RelativeValuePeer[] = [{ instrument: "AAA", bars: toBars(a) }];
    const signal = relativeValueSpreadSignal("AAA", toBars(a), peers, { observedAt: OBSERVED_AT });
    expect(signal.direction).toBe("hold");
    expect(signal.ref).toContain("no peer");
  });

  it("stays silent on a degenerate (zero-variance) spread", () => {
    const { a } = buildTrackingPair();
    const scaledCopy = a.map((close) => close * 2);
    const peers: RelativeValuePeer[] = [{ instrument: "BBB", bars: toBars(scaledCopy) }];
    const signal = relativeValueSpreadSignal("AAA", toBars(a), peers, { observedAt: OBSERVED_AT });
    expect(signal.direction).toBe("hold");
    expect(signal.ref).toContain("degenerate");
  });

  it("stays silent with too little overlapping spread history for the configured minimum", () => {
    const { a, b } = buildTrackingPair();
    const peers: RelativeValuePeer[] = [{ instrument: "BBB", bars: toBars(b) }];
    // Correlation still computes normally over the full 140-point history (window=120, well
    // past financeCorrelation's own 40-point floor). The default spreadWindow (60) caps the
    // aligned tail at 60 points; raising minSpreadPoints past that triggers the "insufficient"
    // branch without needing to starve the correlation check itself.
    const signal = relativeValueSpreadSignal("AAA", toBars(a), peers, {
      observedAt: OBSERVED_AT,
      minSpreadPoints: 100,
    });
    expect(signal.direction).toBe("hold");
    expect(signal.ref).toContain("insufficient overlapping");
  });

  it("stays silent on empty or non-positive close history", () => {
    const peers: RelativeValuePeer[] = [{ instrument: "BBB", bars: toBars([1, 2, 3]) }];
    expect(relativeValueSpreadSignal("AAA", [], peers, { observedAt: OBSERVED_AT }).direction).toBe(
      "hold",
    );
    expect(
      relativeValueSpreadSignal("AAA", toBars([10, 0, 5]), peers, { observedAt: OBSERVED_AT })
        .direction,
    ).toBe("hold");
  });

  it("refuses incoherent configuration rather than clamping it", () => {
    const { a, b } = buildTrackingPair();
    const peers: RelativeValuePeer[] = [{ instrument: "BBB", bars: toBars(b) }];
    expect(
      relativeValueSpreadSignal("AAA", toBars(a), peers, {
        observedAt: OBSERVED_AT,
        entryZ: -1,
      }).ref,
    ).toBe("incoherent configuration");
    expect(
      relativeValueSpreadSignal("AAA", toBars(a), peers, {
        observedAt: OBSERVED_AT,
        stationarityT: 1,
      }).ref,
    ).toBe("incoherent configuration");
  });

  it("honours a custom sourceId so callers bind the price leg's provenance", () => {
    const { a, b } = buildTrackingPair();
    const peers: RelativeValuePeer[] = [{ instrument: "BBB", bars: toBars(b) }];
    const signal = relativeValueSpreadSignal("AAA", toBars(a), peers, {
      observedAt: OBSERVED_AT,
      sourceId: "shared-eod-structure",
    });
    expect(signal.sourceId).toBe("shared-eod-structure");
  });

  it("does not let a relative-value vote and chart structure from the same feed satisfy the two-source gate", () => {
    const { a, b, spread } = buildTrackingPair();
    const divergedB = [...b];
    divergedB[divergedB.length - 1] = a.at(-1)! * Math.exp(-(spread.at(-1)! + 0.04));
    const peers: RelativeValuePeer[] = [{ instrument: "BBB", bars: toBars(divergedB) }];
    const rv = relativeValueSpreadSignal("AAA", toBars(a), peers, {
      observedAt: OBSERVED_AT,
      sourceId: "shared-eod-structure",
    });
    expect(rv.direction).toBe("sell");
    // Same sourceId as the price-derived chart-structure reading: fuseSignals counts ONE source.
    const chart = {
      sourceId: "shared-eod-structure",
      kind: "technical" as const,
      direction: "sell" as const,
      strength: 0.8,
      confidence: 0.6,
      observedAt: OBSERVED_AT,
    };
    expect(fuseSignals([chart, rv], { minSources: 2 }).ok).toBe(false);
  });

  it("aligns by session date instead of array position when one series has an extra live session", () => {
    const { a, b, spread } = buildTrackingPair();
    // Instrument's live EOD includes one extra just-closed session (day 141); the peer's ledger
    // ends at day 140. A positional tail would pair a[140] with b[139] and shift every date.
    // By date alignment, the common calendar stops at day 140, so the built-in divergence in the
    // sell case lands on the last SHARED date and still produces a clean sell vote.
    const calendar = dates(a.length + 1);
    const liveA = [...a, a.at(-1)! * 1.0001];
    const divergedB = [...b];
    divergedB[divergedB.length - 1] =
      a[a.length - 2] * Math.exp(-(spread[spread.length - 2] + 0.04));
    const peers: RelativeValuePeer[] = [
      { instrument: "BBB", bars: toBars(divergedB, calendar.slice(0, b.length)) },
    ];
    const signal = relativeValueSpreadSignal("AAA", toBars(liveA, calendar), peers, {
      observedAt: OBSERVED_AT,
    });
    expect(signal.direction).toBe("sell");
    // The ref must report the shared date window (ending on day 140, not the extra live day).
    expect(signal.ref).toContain(calendar[b.length - 1]);
    expect(signal.ref).not.toContain(calendar[b.length]);
  });

  it("stays silent when series share no session dates", () => {
    const { a, b } = buildTrackingPair(60);
    const peers: RelativeValuePeer[] = [
      { instrument: "BBB", bars: toBars(b, dates(60, "2025-01-01")) },
    ];
    const signal = relativeValueSpreadSignal("AAA", toBars(a, dates(60, "2026-06-01")), peers, {
      observedAt: OBSERVED_AT,
    });
    expect(signal.direction).toBe("hold");
    expect(signal.ref).toContain("no peer with enough overlapping history");
  });

  it("uses a 5% DF cutoff, refusing a unit root that the old 10% cutoff admitted", () => {
    // A deterministic pseudo-random near-unit-root spread whose 60-day ADF t is -2.67: passes the
    // old ~10% -2.58 cutoff but fails the proper 5% cutoff (~-2.89). Build a correlated pair with
    // this exact spread, then perturb the last point so z clears entryZ; the stationarity gate must
    // still refuse it at the default cutoff, and only an explicit relaxed cutoff admits it.
    let seed = 98765;
    const rnd = () => {
      seed = (1103515245 * seed + 12345) % 2147483648;
      return (seed / 2147483648) * 2 - 1;
    };
    const n = 140;
    const rawSpread = [0];
    for (let i = 1; i < n; i += 1) {
      rawSpread.push(0.85 * rawSpread[i - 1] + 0.002 * rnd());
    }
    const spread = [...rawSpread];
    spread[spread.length - 1] += 0.04;
    const la = [Math.log(100)];
    const lb = [Math.log(100)];
    for (let i = 1; i < n; i += 1) {
      const sharedReturn = 0.01 * Math.sin(i * 0.7) + 0.003 * Math.sin(i * 2.1);
      la.push(la[i - 1] + sharedReturn);
      lb.push(la[i] - spread[i]);
    }
    const a = la.map(Math.exp);
    const b = lb.map(Math.exp);
    const peers: RelativeValuePeer[] = [{ instrument: "BBB", bars: toBars(b) }];
    const strict = relativeValueSpreadSignal("AAA", toBars(a), peers, {
      observedAt: OBSERVED_AT,
      correlationThreshold: 0.1,
      entryZ: 0.5,
    });
    expect(strict.direction).toBe("hold");
    expect(strict.ref).toContain("non-stationary");
    const relaxed = relativeValueSpreadSignal("AAA", toBars(a), peers, {
      observedAt: OBSERVED_AT,
      correlationThreshold: 0.1,
      entryZ: 0.5,
      stationarityT: -2.5,
    });
    expect(relaxed.direction).toBe("sell");
  });

  it("stays silent on an unadjusted split-sized jump in one leg", () => {
    const { a, b } = buildTrackingPair();
    // A 2:1 split on b's latest session halves its close, jumping the log ratio by ~-0.693.
    // The pre-split history is stationary (ADF -5.69), so only the split-jump guard can refuse it.
    const splitB = [...b];
    splitB[splitB.length - 1] = b[splitB.length - 1] / 2;
    const peers: RelativeValuePeer[] = [{ instrument: "BBB", bars: toBars(splitB) }];
    const signal = relativeValueSpreadSignal("AAA", toBars(a), peers, {
      observedAt: OBSERVED_AT,
      correlationThreshold: 0.1,
    });
    expect(signal.direction).toBe("hold");
    expect(signal.ref).toContain("split-sized spread jump");
  });

  it("stays silent on a trending (non-stationary) spread even when returns correlate and z is large", () => {
    // Both series share the same oscillating return pattern (returns correlate ~1.0), but a has a
    // constant +0.3%/day and b a constant -0.3%/day added, so their log-ratio drifts monotonically
    // upward: z=1.70 over 60d and the ADF t-stat on spread history is ~0.05 (cannot reject a unit
    // root). Relax entryZ so the ONLY gate that can stop this pair is stationarity itself.
    const n = 140;
    const a = [100];
    const b = [100];
    for (let i = 1; i < n; i += 1) {
      const common = 0.01 * Math.sin(i * 0.7) + 0.003 * Math.sin(i * 2.1);
      a.push(a.at(-1)! * (1 + common + 0.003));
      b.push(b.at(-1)! * (1 + common - 0.003));
    }
    const peers: RelativeValuePeer[] = [{ instrument: "BBB", bars: toBars(b) }];
    const signal = relativeValueSpreadSignal("AAA", toBars(a), peers, {
      observedAt: OBSERVED_AT,
      entryZ: 0.5,
    });
    expect(signal.direction).toBe("hold");
    expect(signal.ref).toContain("non-stationary");
  });
});
