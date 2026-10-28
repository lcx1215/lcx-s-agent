/**
 * Market-regime detection built on the Gaussian HMM in `quant-math-regime`.
 *
 * This module is deliberately *strategy-agnostic*. It never maps a state to a
 * trading stance (no "bull"/"bear"/"volatile" semantics) and never favours one
 * intraday form over another. States are labelled purely by the rank of their
 * fitted mean — `lowest` … `highest` — so any consumer (ORB long, ORB short,
 * a future mean-reversion form, the research chain) can read the same readout
 * and assign its own meaning. The point is to *activate* the dormant regime
 * maths in the live loop without locking the system into a single direction.
 */
import { currentStatePosterior, fitGaussianHmm, viterbiPath } from "./quant-math-regime.js";

export type FinanceMarketRegimeStatus = "ok" | "unknown";

export interface FinanceMarketRegimeReadout {
  status: FinanceMarketRegimeStatus;
  /** Populated only when `status` is `unknown`. */
  reason?: string;
  /** Number of latent states the HMM fitted. */
  stateCount?: number;
  /** Index of the most likely current state into `labels` / `occupancy`. */
  currentState?: number;
  /** Stable identifier for the current state, e.g. `state_2`. */
  currentStateId?: string;
  /** Generic rank label for the current state (distribution order, not a stance). */
  currentLabel?: string;
  /** Posterior probability of the current state, 0..1. */
  currentPosterior?: number;
  /** Viterbi confidence of the current state at the final observation. */
  lastPathConfidence?: number;
  /** Per-state occupancy across the whole series, parallel to `labels`. */
  occupancy?: number[];
  /** Per-state generic rank labels, parallel to `occupancy` / HMM state index. */
  labels?: string[];
  /** Number of finite observations actually used. */
  observations?: number;
  /** Final Baum-Welch log likelihood (higher = better fit to this series). */
  fitLogLikelihood?: number;
  converged?: boolean;
}

/** RANK_LABELS[stateCount-2] gives the ascending label set for that state count. */
const RANK_LABELS: readonly (readonly string[])[] = [
  ["lowest", "highest"],
  ["lowest", "mid", "highest"],
  ["lowest", "lower", "higher", "highest"],
  ["lowest", "lower", "mid", "higher", "highest"],
];

function rankLabelsFor(stateCount: number): string[] {
  if (stateCount >= 2 && stateCount <= RANK_LABELS.length + 1) {
    return [...RANK_LABELS[stateCount - 2]];
  }
  // Beyond the tuned table: stable ordinal labels, still rank-only, never a stance.
  return Array.from({ length: stateCount }, (_, index) =>
    index === 0 ? "lowest" : index === stateCount - 1 ? "highest" : `state_${index}`,
  );
}

export interface DetectFinanceMarketRegimeOptions {
  /** Latent state count for the HMM. Defaults to 3; clamped to 2..6 by the maths. */
  states?: number;
  /** Minimum finite observations required. The HMM itself needs at least 8. */
  minObservations?: number;
}

/**
 * Fit a Gaussian HMM to a numeric series (typically period returns) and report the
 * current regime. Pure and side-effect free; safe to call from any loop. Returns
 * `status: "unknown"` (never throws) when the series is too short, non-finite, or the
 * fit diverges, so callers can fold it into a larger packet without special-casing.
 */
export function detectFinanceMarketRegime(
  series: readonly number[],
  options: DetectFinanceMarketRegimeOptions = {},
): FinanceMarketRegimeReadout {
  const minObservations = options.minObservations ?? 8;
  const finite = series.filter((value) => Number.isFinite(value));
  if (finite.length < minObservations) {
    return { status: "unknown", reason: "insufficient_observations" };
  }
  let fit: ReturnType<typeof fitGaussianHmm>;
  try {
    fit = fitGaussianHmm(finite, { states: options.states });
  } catch {
    return { status: "unknown", reason: "hmm_did_not_converge" };
  }
  const path = viterbiPath(fit.params, finite);
  const { posterior } = currentStatePosterior(fit.params, finite);
  const labels = rankLabelsFor(fit.params.states);
  const currentState = path.states[path.states.length - 1] ?? 0;
  return {
    status: "ok",
    stateCount: fit.params.states,
    currentState,
    currentStateId: `state_${currentState}`,
    currentLabel: labels[currentState],
    currentPosterior: posterior[currentState],
    lastPathConfidence: path.confidence[path.confidence.length - 1],
    occupancy: path.occupancy,
    labels,
    observations: finite.length,
    fitLogLikelihood: fit.logLikelihood,
    converged: fit.converged,
  };
}
