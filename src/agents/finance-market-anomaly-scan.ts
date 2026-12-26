/**
 * Bottom-up market anomaly discovery: ask "what changed in the tape that nobody pre-listed?"
 *
 * `finance-world-opportunity.ts` is deliberately top-down: it watches a fixed list of macro
 * topics (`WORLD_RESEARCH_TOPICS`) and a fixed list of spread pairs (`WORLD_SPREAD_PAIRS`), and
 * asks whether price and news disagree about those named things. That is a good lens for the
 * macro narrative, but it is blind to anything happening in the actual tradeable universe that
 * is not on one of those lists. A human analyst does not only check a watchlist: they notice a
 * name moving 3σ on no news, two normally inseparable names suddenly decoupling, or a quiet
 * instrument's volatility doubling, and then ask WHY.
 *
 * This is a PURE compute kernel. It owns no artifacts, switches, or injection paths --
 * `finance-opportunity-discovery.ts` is the single orchestration entry. Output is OPEN QUESTIONS
 * with evidence and a falsifier, never a buy/sell vote. A correlation breakdown might be an
 * earnings surprise, a merger, an index rebalance, or a data error, and this layer cannot tell
 * which; emitting a trade direction here would be the exact rigidity this module exists to avoid.
 */

import { financeCorrelation } from "./finance-position-roles.js";
import { alignByDate, meanAndStd, type RelativeValueBar } from "./finance-relative-value-signal.js";

export const MARKET_ANOMALY_BOUNDARY = "opportunity_candidates_not_orders" as const;

export type MarketAnomalyKind =
  | "return_shock"
  | "correlation_breakdown"
  | "volatility_shift"
  | "relative_divergence";

export type MarketAnomaly = Readonly<{
  id: string;
  kind: MarketAnomalyKind;
  instruments: readonly string[];
  label: string;
  evidence: readonly string[];
  falsifier: string;
  nextCheck: string;
  boundary: typeof MARKET_ANOMALY_BOUNDARY;
  executionAuthority: "none";
}>;

export type MarketAnomalyScanOptions = Readonly<{
  observedAt: string;
  /** Trailing history window in shared sessions. Default 90. */
  historyWindow?: number;
  /** Recent window used for the "what changed" comparison. Default 10. */
  recentWindow?: number;
  /** |single-day return| / prior return std at or above this is a shock. Default 3. */
  shockZ?: number;
  /** Prior correlation must be at least this for a breakdown to be meaningful. Default 0.8. */
  priorCorrelation?: number;
  /** Recent correlation at or below this indicates a broken relationship. Default 0.3. */
  brokenCorrelation?: number;
  /** Recent vol / prior vol at or above this is a volatility shift. Default 2. */
  volatilityRatio?: number;
  /** Maximum age in days of the last shared session relative to observedAt. Default 5. */
  maxStalenessDays?: number;
  /** Maximum questions to emit. Default 6. */
  maxItems?: number;
}>;

function isFresh(observedAt: string, lastDate: string, maxStalenessDays: number): boolean {
  const observedMs = Date.parse(observedAt);
  const lastMs = Date.parse(lastDate + "T00:00:00.000Z");
  if (!Number.isFinite(observedMs) || !Number.isFinite(lastMs)) {
    return false;
  }
  const ageDays = (observedMs - lastMs) / 86_400_000;
  return ageDays >= -1 && ageDays <= maxStalenessDays;
}

function returns(closes: readonly number[]): number[] {
  const out: number[] = [];
  for (let i = 1; i < closes.length; i += 1) {
    if (closes[i - 1] > 0 && closes[i] > 0) {
      out.push(closes[i] / closes[i - 1] - 1);
    }
  }
  return out;
}

function fmt(value: number): string {
  return Number.isFinite(value) ? value.toFixed(4) : "n/a";
}

/**
 * Short-window Pearson correlation on daily returns. `financeCorrelation` deliberately requires
 * >= 40 observations (it is a trust gate for risk clustering), which makes it unusable for the
 * 10-session "did this relationship just break?" comparison. This is a strictly local statistical
 * primitive with no default window and no trust policy attached.
 */
function shortWindowCorrelation(
  aCloses: readonly number[],
  bCloses: readonly number[],
  window: number,
): number | null {
  const a = returns(aCloses).slice(-window);
  const b = returns(bCloses).slice(-window);
  const n = Math.min(a.length, b.length);
  if (n < 3) {
    return null;
  }
  const x = a.slice(-n);
  const y = b.slice(-n);
  const mx = x.reduce((s, v) => s + v, 0) / n;
  const my = y.reduce((s, v) => s + v, 0) / n;
  let cov = 0;
  let varX = 0;
  let varY = 0;
  for (let i = 0; i < n; i += 1) {
    cov += (x[i] - mx) * (y[i] - my);
    varX += (x[i] - mx) ** 2;
    varY += (y[i] - my) ** 2;
  }
  return varX > 0 && varY > 0 ? cov / Math.sqrt(varX * varY) : null;
}

/**
 * Scan a caller-supplied pool of dated closes for open questions. Pure, deterministic, no I/O.
 */
export function scanMarketAnomalies(
  pool: ReadonlyMap<string, readonly RelativeValueBar[]>,
  options: MarketAnomalyScanOptions,
): readonly MarketAnomaly[] {
  const cfg = {
    observedAt: options.observedAt,
    historyWindow: options.historyWindow ?? 90,
    recentWindow: options.recentWindow ?? 10,
    shockZ: options.shockZ ?? 3,
    priorCorrelation: options.priorCorrelation ?? 0.8,
    brokenCorrelation: options.brokenCorrelation ?? 0.3,
    volatilityRatio: options.volatilityRatio ?? 2,
    maxStalenessDays: options.maxStalenessDays ?? 5,
    maxItems: options.maxItems ?? 6,
  };
  const coherent =
    Number.isInteger(cfg.historyWindow) &&
    cfg.historyWindow > cfg.recentWindow + 10 &&
    Number.isInteger(cfg.recentWindow) &&
    cfg.recentWindow >= 3 &&
    Number.isFinite(cfg.shockZ) &&
    cfg.shockZ > 0 &&
    Number.isFinite(cfg.priorCorrelation) &&
    cfg.priorCorrelation > 0 &&
    cfg.priorCorrelation <= 1 &&
    Number.isFinite(cfg.brokenCorrelation) &&
    cfg.brokenCorrelation < cfg.priorCorrelation &&
    Number.isFinite(cfg.volatilityRatio) &&
    cfg.volatilityRatio > 1 &&
    Number.isFinite(cfg.maxStalenessDays) &&
    cfg.maxStalenessDays >= 0 &&
    Number.isInteger(cfg.maxItems) &&
    cfg.maxItems >= 0;
  if (!coherent) {
    return [];
  }

  const series = new Map<string, { dates: string[]; closes: number[]; rets: number[] }>();
  for (const [instrument, bars] of pool) {
    const sorted = [...bars]
      .filter((bar) => typeof bar.date === "string" && Number(bar.close) > 0)
      .toSorted((a, b) => a.date.localeCompare(b.date))
      .slice(-cfg.historyWindow);
    if (sorted.length < cfg.recentWindow + 20) {
      continue;
    }
    const lastDate = sorted.at(-1)!.date;
    if (!isFresh(cfg.observedAt, lastDate, cfg.maxStalenessDays)) {
      continue;
    }
    const closes = sorted.map((bar) => bar.close);
    series.set(instrument, {
      dates: sorted.map((bar) => bar.date),
      closes,
      rets: returns(closes),
    });
  }
  const names = [...series.keys()].toSorted();
  const found: { anomaly: MarketAnomaly; score: number }[] = [];

  for (const name of names) {
    const s = series.get(name)!;
    const prior = s.rets.slice(0, -cfg.recentWindow);
    if (prior.length < 15) {
      continue;
    }
    const { mean, std } = meanAndStd(prior);
    const latestRet = s.rets.at(-1)!;
    const latestDate = s.dates.at(-1)!;
    if (std > 1e-9 && Math.abs(latestRet - mean) / std >= cfg.shockZ) {
      const z = (latestRet - mean) / std;
      found.push({
        score: Math.abs(z),
        anomaly: {
          id: `shock:${name}:${latestDate}`,
          kind: "return_shock",
          instruments: [name],
          label: `${name} moved ${(latestRet * 100).toFixed(1)}% on ${latestDate} (${z.toFixed(1)}σ vs its own prior ${prior.length}-session daily moves)`,
          evidence: [
            `${name} close ${fmt(s.closes.at(-1)!)} on ${latestDate}, prior daily return mean=${fmt(mean)} std=${fmt(std)}`,
            `no preset sector or theme membership was required to notice this`,
          ],
          falsifier:
            "an unadjusted split, a bad print, or a data feed revision explains the move without any market event",
          nextCheck:
            "verify the print against a second source and look for a dated catalyst before treating it as information",
          boundary: MARKET_ANOMALY_BOUNDARY,
          executionAuthority: "none",
        },
      });
    }
    const recentVol = meanAndStd(s.rets.slice(-cfg.recentWindow)).std;
    if (std > 1e-9 && recentVol / std >= cfg.volatilityRatio) {
      const ratio = recentVol / std;
      found.push({
        score: ratio,
        anomaly: {
          id: `vol:${name}:${latestDate}`,
          kind: "volatility_shift",
          instruments: [name],
          label: `${name} recent ${cfg.recentWindow}-session volatility is ${ratio.toFixed(1)}x its prior ${prior.length}-session baseline`,
          evidence: [
            `${name} recent return std=${fmt(recentVol)} vs prior std=${fmt(std)} through ${latestDate}`,
          ],
          falsifier:
            "a single outlier print, a holiday-thin session, or a stale bar can inflate the recent std without a regime change",
          nextCheck: "check whether the volatility expansion is broad or driven by one session",
          boundary: MARKET_ANOMALY_BOUNDARY,
          executionAuthority: "none",
        },
      });
    }
  }

  for (let i = 0; i < names.length; i += 1) {
    for (let j = i + 1; j < names.length; j += 1) {
      const a = names[i];
      const b = names[j];
      const aligned = alignByDate(pool.get(a)!, pool.get(b)!, cfg.historyWindow);
      if (!aligned || aligned.a.length < cfg.recentWindow + 25) {
        continue;
      }
      const alignedLastDate = aligned.dates.at(-1)!;
      if (!isFresh(cfg.observedAt, alignedLastDate, cfg.maxStalenessDays)) {
        continue;
      }
      const retsA = returns(aligned.a);
      const retsB = returns(aligned.b);
      const priorCount = retsA.length - cfg.recentWindow;
      if (priorCount < 20) {
        continue;
      }
      const priorClosesA = aligned.a.slice(0, -(cfg.recentWindow + 1));
      const priorClosesB = aligned.b.slice(0, -(cfg.recentWindow + 1));
      const priorCorr = financeCorrelation(
        priorClosesA,
        priorClosesB,
        Math.min(priorCount, priorClosesA.length - 1),
      );
      if (priorCorr === null || priorCorr < cfg.priorCorrelation) {
        continue;
      }
      const recentCorr = shortWindowCorrelation(
        aligned.a.slice(-(cfg.recentWindow + 1)),
        aligned.b.slice(-(cfg.recentWindow + 1)),
        cfg.recentWindow,
      );
      if (recentCorr === null) {
        continue;
      }
      if (recentCorr <= cfg.brokenCorrelation) {
        found.push({
          score: (priorCorr - recentCorr) * 5,
          anomaly: {
            id: `break:${a}:${b}:${alignedLastDate}`,
            kind: "correlation_breakdown",
            instruments: [a, b],
            label: `${a}/${b} correlation fell from ${priorCorr.toFixed(2)} to ${recentCorr.toFixed(2)} over the last ${cfg.recentWindow} sessions`,
            evidence: [
              `${a}/${b} return correlation ${priorCorr.toFixed(3)} over the prior ${priorCount} sessions vs ${recentCorr.toFixed(3)} over the last ${cfg.recentWindow} (${alignedLastDate})`,
              `no preset sector or pair list was required to notice this relationship change`,
            ],
            falsifier:
              "one of the two had a corporate action, a data gap, or a thin-holiday session; the historical relationship may simply have been a shared market beta that stopped applying",
            nextCheck:
              "identify the date the co-movement broke and check for a company-specific or sector-specific catalyst",
            boundary: MARKET_ANOMALY_BOUNDARY,
            executionAuthority: "none",
          },
        });
      } else {
        const gapSeries = retsA.map((v, k) => v - retsB[k]);
        const priorGaps = gapSeries.slice(0, -cfg.recentWindow);
        const recentGaps = gapSeries.slice(-cfg.recentWindow);
        const { mean: priorMean, std: priorStd } = meanAndStd(priorGaps);
        const recentMean = meanAndStd(recentGaps).mean;
        // `gapSeries = retsA - retsB`: the sign of the recent cumulative gap (not the
        // change versus the prior mean) identifies which leg actually outpaced over the
        // recent window. A nonzero historical mean can make a narrowing negative gap
        // look like an improvement while A still lags B.
        const recentGap = recentGaps.reduce((x, y) => x + y, 0);
        if (priorStd > 1e-9 && Math.abs(recentGap) > 1e-9) {
          const z = (recentMean - priorMean) / priorStd;
          if (Math.abs(z) >= cfg.shockZ) {
            const leader = recentGap > 0 ? a : b;
            const lagger = leader === a ? b : a;
            const cumulativeGap = Math.abs(recentGap);
            found.push({
              score: Math.abs(z),
              anomaly: {
                id: `div:${leader}:${lagger}:${alignedLastDate}`,
                kind: "relative_divergence",
                instruments: [a, b],
                label: `${leader} outpaced ${lagger} by ${(cumulativeGap * 100).toFixed(1)}% over ${cfg.recentWindow} sessions (${z.toFixed(1)}σ vs their prior daily gap)`,
                evidence: [
                  `${a}/${b} recent mean daily return gap=${fmt(recentMean)} vs prior mean=${fmt(priorMean)} std=${fmt(priorStd)} (${alignedLastDate})`,
                  `recent correlation still ${recentCorr.toFixed(3)}`,
                ],
                falsifier:
                  "a structural re-rating or corporate action on one leg means the historical coupling is no longer valid",
                nextCheck:
                  "ask whether this is a temporary dislocation or new information about one of the two names",
                boundary: MARKET_ANOMALY_BOUNDARY,
                executionAuthority: "none",
              },
            });
          }
        }
      }
    }
  }

  found.sort((x, y) => y.score - x.score || x.anomaly.id.localeCompare(y.anomaly.id));
  const used = new Set<string>();
  const emitted: MarketAnomaly[] = [];
  for (const entry of found) {
    if (emitted.length >= cfg.maxItems) {
      break;
    }
    if (entry.anomaly.instruments.some((name) => used.has(name))) {
      continue;
    }
    for (const name of entry.anomaly.instruments) {
      used.add(name);
    }
    emitted.push(entry.anomaly);
  }
  return emitted;
}
