/**
 * Gaussian hidden Markov model for market-regime identification.
 *
 * Why this exists: every other statistic in `quant-math-*` describes the sample as one
 * population. A 60-day mean is the average of bull, chop and selloff, and describes none
 * of them. A regime model answers a different question — "which state is the market in
 * right now, and how confident are we?" — which is what a strategy switch actually needs.
 *
 * Deliberately dependency-free and deterministic: same input, same output, no RNG.
 * Numerical work is done in log space so long series do not underflow.
 *
 * Conventions shared with the rest of the module:
 * - `values` are already in the unit the caller cares about (returns, spreads, z-scores).
 *   No scaling or unit conversion happens here.
 * - Emission is univariate Gaussian per state. Multivariate would need covariance
 *   conditioning, which lives in `quant-math-advanced.ts`.
 * - `states` is a caller choice, not a guess: 2 = trend/range, 3 = bull/chop/bear.
 */

export type GaussianHmmParams = Readonly<{
  states: number;
  /** Per-state mean of the emission distribution. */
  means: number[];
  /** Per-state variance (> 0). */
  variances: number[];
  /** `transition[i][j]` = P(state j at t+1 | state i at t). Rows sum to 1. */
  transition: number[][];
  /** P(state i at t=0). Sums to 1. */
  initial: number[];
}>;

export type HmmFit = Readonly<{
  params: GaussianHmmParams;
  logLikelihood: number;
  iterations: number;
  converged: boolean;
  /** State occupancy over the whole sample, in order of state index. */
  occupancy: number[];
}>;

export type HmmPath = Readonly<{
  /** Most likely state index per observation. */
  states: number[];
  /** Posterior probability of the chosen state at each step. */
  confidence: number[];
  logLikelihood: number;
  /** Fraction of steps in each state. */
  occupancy: number[];
}>;

const LOG_2PI = Math.log(2 * Math.PI);

function logSumExp(values: number[]): number {
  let max = -Infinity;
  for (const value of values) {
    if (value > max) {
      max = value;
    }
  }
  if (!Number.isFinite(max)) {
    return -Infinity;
  }
  let sum = 0;
  for (const value of values) {
    sum += Math.exp(value - max);
  }
  return max + Math.log(sum);
}

function logGaussian(value: number, mean: number, variance: number): number {
  const safeVariance = Math.max(variance, 1e-12);
  const delta = value - mean;
  return -0.5 * (LOG_2PI + Math.log(safeVariance) + (delta * delta) / safeVariance);
}

/** Deterministic initialisation: split the sample into equal quantile buckets. */
function initialiseParams(values: number[], states: number): GaussianHmmParams {
  const sorted = values.toSorted((a, b) => a - b);
  const overallVariance = varianceOf(values);
  const means: number[] = [];
  const variances: number[] = [];
  for (let state = 0; state < states; state += 1) {
    const from = Math.floor((state * sorted.length) / states);
    const to = Math.max(from + 1, Math.floor(((state + 1) * sorted.length) / states));
    const bucket = sorted.slice(from, to);
    means.push(bucket.reduce((sum, value) => sum + value, 0) / bucket.length);
    variances.push(Math.max(varianceOf(bucket), overallVariance * 0.1, 1e-8));
  }
  // Start with mild persistence: staying is likely, switching is possible.
  const stay = 0.8;
  const leave = (1 - stay) / (states - 1);
  const transition = Array.from({ length: states }, (_, i) =>
    Array.from({ length: states }, (_, j) => (i === j ? stay : leave)),
  );
  const initial = Array.from({ length: states }, () => 1 / states);
  return { states, means, variances, transition, initial };
}

function varianceOf(values: number[]): number {
  if (values.length < 2) {
    return 0;
  }
  const mean = values.reduce((sum, value) => sum + value, 0) / values.length;
  return (
    values.reduce((sum, value) => sum + (value - mean) * (value - mean), 0) / (values.length - 1)
  );
}

/** Forward pass in log space. Returns log alpha[t][i] and the log likelihood. */
function forward(params: GaussianHmmParams, values: number[]) {
  const { states, means, variances, transition, initial } = params;
  const alpha: number[][] = [];
  let first: number[] = [];
  for (let state = 0; state < states; state += 1) {
    first.push(
      Math.log(Math.max(initial[state], 1e-12)) +
        logGaussian(values[0], means[state], variances[state]),
    );
  }
  alpha.push(first);
  for (let t = 1; t < values.length; t += 1) {
    const previous = alpha[t - 1];
    const current: number[] = [];
    for (let state = 0; state < states; state += 1) {
      const terms = previous.map(
        (value, from) => value + Math.log(Math.max(transition[from][state], 1e-12)),
      );
      current.push(logSumExp(terms) + logGaussian(values[t], means[state], variances[state]));
    }
    alpha.push(current);
  }
  const logLikelihood = logSumExp(alpha[alpha.length - 1]);
  return { alpha, logLikelihood };
}

/** Backward pass in log space. */
function backward(params: GaussianHmmParams, values: number[]) {
  const { states, means, variances, transition } = params;
  const beta: number[][] = Array.from({ length: values.length }, () => []);
  beta[values.length - 1] = Array.from({ length: states }, () => 0);
  for (let t = values.length - 2; t >= 0; t -= 1) {
    const next = beta[t + 1];
    const current: number[] = [];
    for (let state = 0; state < states; state += 1) {
      const terms = next.map(
        (value, to) =>
          Math.log(Math.max(transition[state][to], 1e-12)) +
          logGaussian(values[t + 1], means[to], variances[to]) +
          value,
      );
      current.push(logSumExp(terms));
    }
    beta[t] = current;
  }
  return beta;
}

function normaliseRow(row: number[]): number[] {
  const total = row.reduce((sum, value) => sum + value, 0);
  if (!Number.isFinite(total) || total <= 0) {
    return row.map(() => 1 / row.length);
  }
  return row.map((value) => value / total);
}

/**
 * Baum-Welch (EM) for a Gaussian HMM. Deterministic initialisation, fixed iteration cap,
 * and a convergence check on the log likelihood so repeated calls on the same series are
 * reproducible and cheap to reason about.
 */
export function fitGaussianHmm(
  values: number[],
  options: { states?: number; iterations?: number; tolerance?: number } = {},
): HmmFit {
  if (values.length < 8) {
    throw new Error("gaussian HMM requires at least 8 observations");
  }
  if (!values.every((value) => Number.isFinite(value))) {
    throw new Error("gaussian HMM requires finite observations");
  }
  const states = options.states ?? 3;
  if (!Number.isSafeInteger(states) || states < 2 || states > 6) {
    throw new Error("gaussian HMM states must be an integer in 2..6");
  }
  const maxIterations = options.iterations ?? 60;
  const tolerance = options.tolerance ?? 1e-6;

  let params = initialiseParams(values, states);
  let previousLogLikelihood = -Infinity;
  let logLikelihood = -Infinity;
  let converged = false;
  let iterations = 0;

  for (; iterations < maxIterations; iterations += 1) {
    const { alpha, logLikelihood: ll } = forward(params, values);
    const beta = backward(params, values);
    logLikelihood = ll;
    if (!Number.isFinite(logLikelihood)) {
      throw new Error("gaussian HMM diverged (non-finite likelihood)");
    }
    if (Math.abs(logLikelihood - previousLogLikelihood) < tolerance) {
      converged = true;
      break;
    }
    previousLogLikelihood = logLikelihood;

    // E-step: posterior state probabilities.
    const gamma: number[][] = alpha.map((row, t) =>
      normaliseRow(row.map((value, state) => value + beta[t][state])),
    );
    // Expected transitions.
    const xi: number[][][] = [];
    for (let t = 0; t < values.length - 1; t += 1) {
      const rows: number[][] = [];
      for (let from = 0; from < states; from += 1) {
        const row: number[] = [];
        for (let to = 0; to < states; to += 1) {
          row.push(
            Math.exp(
              alpha[t][from] +
                Math.log(Math.max(params.transition[from][to], 1e-12)) +
                logGaussian(values[t + 1], params.means[to], params.variances[to]) +
                beta[t + 1][to] -
                logLikelihood,
            ),
          );
        }
        rows.push(normaliseRow(row));
      }
      xi.push(rows);
    }

    // M-step.
    const means: number[] = [];
    const variances: number[] = [];
    for (let state = 0; state < states; state += 1) {
      let weight = 0;
      let weighted = 0;
      for (let t = 0; t < values.length; t += 1) {
        const w = gamma[t][state];
        weight += w;
        weighted += w * values[t];
      }
      const mean = weight > 0 ? weighted / weight : params.means[state];
      let squared = 0;
      for (let t = 0; t < values.length; t += 1) {
        const delta = values[t] - mean;
        squared += gamma[t][state] * delta * delta;
      }
      means.push(mean);
      variances.push(Math.max(weight > 0 ? squared / weight : params.variances[state], 1e-10));
    }
    const transition: number[][] = [];
    for (let from = 0; from < states; from += 1) {
      const row: number[] = [];
      for (let to = 0; to < states; to += 1) {
        let numerator = 0;
        for (let t = 0; t < xi.length; t += 1) {
          numerator += xi[t][from][to];
        }
        let denominator = 0;
        for (let to2 = 0; to2 < states; to2 += 1) {
          for (let t = 0; t < xi.length; t += 1) {
            denominator += xi[t][from][to2];
          }
        }
        row.push(denominator > 0 ? numerator / denominator : 1 / states);
      }
      transition.push(normaliseRow(row));
    }
    const initial = normaliseRow(gamma[0].map((value) => Math.max(value, 1e-12)));
    params = { states, means, variances, transition, initial };
  }

  // Final posterior for occupancy reporting.
  const { alpha, logLikelihood: finalLl } = forward(params, values);
  const beta = backward(params, values);
  const gamma = alpha.map((row, t) =>
    normaliseRow(row.map((value, state) => value + beta[t][state])),
  );
  const occupancy = Array.from({ length: states }, (_, state) => {
    let total = 0;
    for (let t = 0; t < gamma.length; t += 1) {
      total += gamma[t][state];
    }
    return total / gamma.length;
  });

  return Object.freeze({
    params,
    logLikelihood: finalLl,
    iterations,
    converged,
    occupancy,
  });
}

/** Viterbi decode: the single most likely state sequence. */
export function viterbiPath(params: GaussianHmmParams, values: number[]): HmmPath {
  if (values.length === 0) {
    throw new Error("viterbi requires at least one observation");
  }
  const { states, means, variances, transition, initial } = params;
  const score: number[][] = [];
  const backpointer: number[][] = [];
  score.push(
    Array.from(
      { length: states },
      (_, state) =>
        Math.log(Math.max(initial[state], 1e-12)) +
        logGaussian(values[0], means[state], variances[state]),
    ),
  );
  backpointer.push(Array.from({ length: states }, () => 0));
  for (let t = 1; t < values.length; t += 1) {
    const previous = score[t - 1];
    const current: number[] = [];
    const pointers: number[] = [];
    for (let state = 0; state < states; state += 1) {
      let best = -Infinity;
      let bestFrom = 0;
      for (let from = 0; from < states; from += 1) {
        const candidate = previous[from] + Math.log(Math.max(transition[from][state], 1e-12));
        if (candidate > best) {
          best = candidate;
          bestFrom = from;
        }
      }
      current.push(best + logGaussian(values[t], means[state], variances[state]));
      pointers.push(bestFrom);
    }
    score.push(current);
    backpointer.push(pointers);
  }
  const path: number[] = Array.from({ length: values.length }, () => 0);
  let last = 0;
  let bestLast = -Infinity;
  for (let state = 0; state < states; state += 1) {
    if (score[values.length - 1][state] > bestLast) {
      bestLast = score[values.length - 1][state]!;
      last = state;
    }
  }
  path[values.length - 1] = last;
  for (let t = values.length - 2; t >= 0; t -= 1) {
    path[t] = backpointer[t + 1][path[t + 1]]!;
  }

  // Posterior confidence alongside the hard path.
  const { alpha, logLikelihood } = forward(params, values);
  const beta = backward(params, values);
  const gamma = alpha.map((row, t) =>
    normaliseRow(row.map((value, state) => value + beta[t][state])),
  );
  const confidence = path.map((state, t) => gamma[t][state]);
  const counts = Array.from({ length: states }, () => 0);
  for (const state of path) {
    counts[state] += 1;
  }
  const occupancy = counts.map((count) => count / path.length);
  return Object.freeze({ states: path, confidence, logLikelihood, occupancy });
}

/**
 * Forward-only filtering for the current state. This is the online question: given
 * everything observed up to now, what is the probability of each state right now?
 */
export function currentStatePosterior(
  params: GaussianHmmParams,
  values: number[],
): { posterior: number[]; logLikelihood: number } {
  const { alpha, logLikelihood } = forward(params, values);
  const last = alpha[alpha.length - 1];
  const normalised = last.map((value) => Math.exp(value - logLikelihood));
  return { posterior: normaliseRow(normalised), logLikelihood };
}
