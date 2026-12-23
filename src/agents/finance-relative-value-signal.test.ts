import { describe, expect, it } from "vitest";
import {
  RELATIVE_VALUE_SOURCE_ID,
  relativeValueSpreadSignal,
  type RelativeValuePeer,
} from "./finance-relative-value-signal.js";

const OBSERVED_AT = "2026-12-24T00:00:00.000Z";

/**
 * Two series built from the same underlying return pattern (b's return is a's return scaled by
 * 0.95), so their RETURNS correlate perfectly by construction -- Pearson correlation is invariant
 * to linear scaling. Numerically verified before writing this test (independently, in Python):
 * correlation 1.0, spread z-score 1.31 over the default 60-day window -- inside the default
 * entryZ=2 band, so this pair alone must stay silent.
 */
function buildTrackingPair(n = 140): { a: number[]; b: number[] } {
  const a = [100];
  const b = [100];
  for (let i = 1; i < n; i += 1) {
    const aReturn = 0.01 * Math.sin(i * 0.7) + 0.003 * Math.sin(i * 2.1);
    const bReturn = 0.95 * aReturn;
    a.push(a.at(-1)! * (1 + aReturn));
    b.push(b.at(-1)! * (1 + bReturn));
  }
  return { a, b };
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
    const signal = relativeValueSpreadSignal("AAA", a, [], { observedAt: OBSERVED_AT });
    expect(signal.direction).toBe("hold");
    expect(signal.strength).toBe(0);
    expect(signal.confidence).toBe(0);
    expect(signal.sourceId).toBe(RELATIVE_VALUE_SOURCE_ID);
  });

  it("stays silent when a peer is positively correlated but below the trust threshold", () => {
    const { a } = buildTrackingPair();
    const weak = buildWeaklyCorrelatedSeries();
    const peers: RelativeValuePeer[] = [{ instrument: "BBB", closes: weak }];
    const signal = relativeValueSpreadSignal("AAA", a, peers, { observedAt: OBSERVED_AT });
    expect(signal.direction).toBe("hold");
    expect(signal.ref).toContain("below threshold");
  });

  it("ignores a negatively correlated peer even if its magnitude would clear the threshold", () => {
    const { a } = buildTrackingPair();
    // Mirror image: identical magnitude of co-movement, opposite sign.
    const inverse = a.map((close, index) => (index === 0 ? close : 200 - close));
    const peers: RelativeValuePeer[] = [{ instrument: "INV", closes: inverse }];
    const signal = relativeValueSpreadSignal("AAA", a, peers, { observedAt: OBSERVED_AT });
    expect(signal.direction).toBe("hold");
  });

  it("stays silent when a correlated pair's spread is inside the entry band", () => {
    const { a, b } = buildTrackingPair();
    const peers: RelativeValuePeer[] = [{ instrument: "BBB", closes: b }];
    const signal = relativeValueSpreadSignal("AAA", a, peers, { observedAt: OBSERVED_AT });
    expect(signal.direction).toBe("hold");
    expect(signal.ref).toContain("entry band");
  });

  it("votes sell when this instrument has run ahead of a correlated peer", () => {
    const { a, b } = buildTrackingPair();
    // b's last point drops 5% relative to a: a is now relatively expensive vs its peer.
    // Verified numerically: correlation stays at 0.84 (above the 0.8 default threshold) and the
    // spread z-score is +7.66, far past the default entryZ=2.
    const divergedB = [...b];
    divergedB[divergedB.length - 1] = a.at(-1)! * (1 - 0.05);
    const peers: RelativeValuePeer[] = [{ instrument: "BBB", closes: divergedB }];
    const signal = relativeValueSpreadSignal("AAA", a, peers, { observedAt: OBSERVED_AT });
    expect(signal.direction).toBe("sell");
    expect(signal.strength).toBeGreaterThan(0);
    expect(signal.strength).toBeLessThanOrEqual(1);
    expect(signal.confidence).toBeGreaterThan(0);
    expect(signal.confidence).toBeLessThanOrEqual(0.4);
    expect(signal.ref).toContain("BBB");
  });

  it("votes buy when this instrument has fallen behind a correlated peer", () => {
    const { a, b } = buildTrackingPair();
    // The mirror of the sell case: a's last point drops 5% relative to b.
    // Verified numerically: correlation 0.84, spread z-score -7.66.
    const divergedA = [...a];
    divergedA[divergedA.length - 1] = b.at(-1)! * (1 - 0.05);
    const peers: RelativeValuePeer[] = [{ instrument: "BBB", closes: b }];
    const signal = relativeValueSpreadSignal("AAA", divergedA, peers, { observedAt: OBSERVED_AT });
    expect(signal.direction).toBe("buy");
  });

  it("picks the single best-correlated peer rather than averaging across several", () => {
    const { a, b } = buildTrackingPair();
    const divergedB = [...b];
    divergedB[divergedB.length - 1] = a.at(-1)! * (1 - 0.05);
    const weak = buildIndependentSeries();
    const peers: RelativeValuePeer[] = [
      { instrument: "WEAK", closes: weak },
      { instrument: "BBB", closes: divergedB },
    ];
    const signal = relativeValueSpreadSignal("AAA", a, peers, { observedAt: OBSERVED_AT });
    expect(signal.ref).toContain("BBB");
    expect(signal.ref).not.toContain("WEAK");
  });

  it("never treats the instrument itself as its own peer", () => {
    const { a } = buildTrackingPair();
    const peers: RelativeValuePeer[] = [{ instrument: "AAA", closes: a }];
    const signal = relativeValueSpreadSignal("AAA", a, peers, { observedAt: OBSERVED_AT });
    expect(signal.direction).toBe("hold");
    expect(signal.ref).toContain("no peer");
  });

  it("stays silent on a degenerate (zero-variance) spread", () => {
    const { a } = buildTrackingPair();
    const scaledCopy = a.map((close) => close * 2);
    const peers: RelativeValuePeer[] = [{ instrument: "BBB", closes: scaledCopy }];
    const signal = relativeValueSpreadSignal("AAA", a, peers, { observedAt: OBSERVED_AT });
    expect(signal.direction).toBe("hold");
    expect(signal.ref).toContain("degenerate");
  });

  it("stays silent with too little overlapping spread history for the configured minimum", () => {
    const { a, b } = buildTrackingPair();
    const peers: RelativeValuePeer[] = [{ instrument: "BBB", closes: b }];
    // Correlation still computes normally over the full 140-point history (window=120, well
    // past financeCorrelation's own 40-point floor). The default spreadWindow (60) caps the
    // aligned tail at 60 points; raising minSpreadPoints past that triggers the "insufficient"
    // branch without needing to starve the correlation check itself.
    const signal = relativeValueSpreadSignal("AAA", a, peers, {
      observedAt: OBSERVED_AT,
      minSpreadPoints: 100,
    });
    expect(signal.direction).toBe("hold");
    expect(signal.ref).toContain("insufficient overlapping");
  });

  it("stays silent on empty or non-positive close history", () => {
    const peers: RelativeValuePeer[] = [{ instrument: "BBB", closes: [1, 2, 3] }];
    expect(relativeValueSpreadSignal("AAA", [], peers, { observedAt: OBSERVED_AT }).direction).toBe(
      "hold",
    );
    expect(
      relativeValueSpreadSignal("AAA", [10, 0, 5], peers, { observedAt: OBSERVED_AT }).direction,
    ).toBe("hold");
  });

  it("refuses incoherent configuration rather than clamping it", () => {
    const { a, b } = buildTrackingPair();
    const peers: RelativeValuePeer[] = [{ instrument: "BBB", closes: b }];
    const signal = relativeValueSpreadSignal("AAA", a, peers, {
      observedAt: OBSERVED_AT,
      entryZ: -1,
    });
    expect(signal.direction).toBe("hold");
    expect(signal.ref).toBe("incoherent configuration");
  });

  it("honours a custom sourceId", () => {
    const { a, b } = buildTrackingPair();
    const peers: RelativeValuePeer[] = [{ instrument: "BBB", closes: b }];
    const signal = relativeValueSpreadSignal("AAA", a, peers, {
      observedAt: OBSERVED_AT,
      sourceId: "custom-relative-value",
    });
    expect(signal.sourceId).toBe("custom-relative-value");
  });
});
