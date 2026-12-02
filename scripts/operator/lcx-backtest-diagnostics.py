#!/usr/bin/env python3
"""
Multiple-testing / overfitting diagnostics over a persisted trial ledger + return series.

Implements the diagnostics the institution comparison identified as the missing gate:
- PSR (Probabilistic Sharpe Ratio, Bailey & Lopez de Prado 2012)
- DSR (Deflated Sharpe Ratio, Bailey & Lopez de Prado 2014): PSR with the threshold set
  to the expected max Sharpe under N zero-edge trials
- Expected-max Sharpe under N trials (independent approx + correlation-aware effective N)
- PBO via CSCV (Bailey, Borwein, Lopez de Prado, Zhu 2016): combinatorially symmetric
  cross-validation with purging + embargo
- Subperiod stability (first-half vs second-half Sharpe, HAC-ish t-stat)

Reads: state/finance/backtest-integrity/trial-ledger.json + return-series.json
Writes: state/finance/backtest-integrity/diagnostics.json
Research-only. No orders.
"""

from __future__ import annotations

import argparse
import itertools
import json
import math
from datetime import datetime, timezone
from pathlib import Path

import numpy as np
from scipy import stats

EULER_GAMMA = 0.5772156649


def psr(returns: np.ndarray, threshold_sr: float) -> float:
    """Probabilistic Sharpe Ratio: P(true annualized SR > threshold)."""
    n = len(returns)
    if n < 3:
        return float("nan")
    sr = returns.mean() / returns.std(ddof=1) * math.sqrt(252)
    g3 = stats.skew(returns)
    g4 = stats.kurtosis(returns, fisher=False)  # non-centered kurtosis, normal=3
    denom = math.sqrt(1 - g3 * sr + (g4 - 1) / 4 * sr * sr)
    if denom <= 0:
        return float("nan")
    z = (sr - threshold_sr) * math.sqrt(n - 1) / denom
    return float(stats.norm.cdf(z))


def expected_max_sharpe(n_trials: int, sr_std: float) -> float:
    """Expected max of N zero-edge Sharpe estimates (independent approximation)."""
    p1 = 1 - 1 / n_trials
    p2 = 1 - 1 / (n_trials * math.e)
    z = (1 - EULER_GAMMA) * stats.norm.ppf(p1) + EULER_GAMMA * stats.norm.ppf(p2)
    return float(z * sr_std)


def effective_n(corr: np.ndarray) -> float:
    """Effective number of independent trials via eigenvalue participation ratio.

    For a correlation matrix the (often negative) eigenvalues must NOT be abs'd:
    sum of eigenvalues = trace = k, which would make k^2/k = k always (a bug).
    Correct participation ratio uses sum of squared eigenvalues: k^2 / sum(lam^2).
    Fully independent -> k; perfectly collinear -> 1.
    """
    k = corr.shape[0]
    eig = np.linalg.eigvalsh(corr)
    denom = float(np.sum(eig ** 2))
    return float(k * k / denom) if denom > 0 else float(k)


def purged_cscv_pbo(series_matrix: np.ndarray, s_groups: int = 6, embargo_bars: int = 5) -> dict:
    """
    Probability of Backtest Overfitting via combinatorially symmetric CV.
    series_matrix: T×N matrix of per-trial daily returns.
    For each train/test split (purged + embargoed), rank trials in train, pick best,
    measure its rank percentile in test. PBO = P(rank percentile < 0.5).
    """
    t, n_trials = series_matrix.shape
    group = np.array_split(np.arange(t), s_groups)
    # logits per split
    lambdas: list[float] = []
    best_train_idx: list[int] = []
    for test_group in range(s_groups):
        test_idx = group[test_group]
        train_idx = np.concatenate([group[g] for g in range(s_groups) if g != test_group])
        # purge: drop train bars within embargo of test window
        lo, hi = test_idx[0], test_idx[-1]
        train_idx = train_idx[(train_idx < lo - embargo_bars) | (train_idx > hi + embargo_bars)]
        if len(train_idx) < 30 or len(test_idx) < 30:
            continue
        train_sr = series_matrix[train_idx].mean(axis=0) / (series_matrix[train_idx].std(axis=0, ddof=1) + 1e-12)
        test_sr = series_matrix[test_idx].mean(axis=0) / (series_matrix[test_idx].std(axis=0, ddof=1) + 1e-12)
        best = int(np.argmax(train_sr))
        rank = float((test_sr <= test_sr[best]).mean())  # percentile of best-in-train within test
        rank = min(max(rank, 1 / n_trials), 1 - 1 / n_trials)
        lambda_ = math.log(rank / (1 - rank))
        lambdas.append(lambda_)
        best_train_idx.append(best)
    pbo = float(np.mean(np.array(lambdas) < 0)) if lambdas else float("nan")
    return {
        "pbo": pbo,
        "n_splits": len(lambdas),
        "mean_lambda": float(np.mean(lambdas)) if lambdas else float("nan"),
        "s_groups": s_groups,
        "embargo_bars": embargo_bars,
        "best_in_train_trial_indices": best_train_idx,
    }


def subperiod_stability(returns: np.ndarray) -> dict:
    half = len(returns) // 2
    a, b = returns[:half], returns[half:]
    def sr(x):
        return float(x.mean() / x.std(ddof=1) * math.sqrt(252)) if x.std(ddof=1) > 0 else 0.0
    sa, sb = sr(a), sr(b)
    # Welch t on mean difference (simple, robust enough for a stability flag)
    t_stat, p_val = stats.ttest_ind(a, b, equal_var=False)
    return {"first_half_sr": sa, "second_half_sr": sb, "sr_diff": sb - sa,
            "welch_t": float(t_stat), "welch_p": float(p_val)}


def main() -> None:
    ap = argparse.ArgumentParser(description="Audit any trial ledger for multiple-testing and overfitting bias.")
    ap.add_argument("--dir", default="state/finance/backtest-integrity")
    ap.add_argument("--ledger", default=None, help="explicit trial-ledger.json path (venue/strategy agnostic)")
    ap.add_argument("--series", default=None, help="explicit return-series.json path")
    ap.add_argument("--out", default=None, help="explicit diagnostics output path")
    args = ap.parse_args()
    d = Path(args.dir).resolve()
    ledger_path = Path(args.ledger).resolve() if args.ledger else d / "trial-ledger.json"
    series_path = Path(args.series).resolve() if args.series else d / "return-series.json"
    out_path = Path(args.out).resolve() if args.out else d / "diagnostics.json"

    ledger = json.loads(ledger_path.read_text())
    series = json.loads(series_path.read_text())
    trial_ids = [t["trial_id"] for t in ledger["trials"]]
    mat = np.array([series[tid] for tid in trial_ids], dtype=float).T  # T×N
    t_len, n_trials = mat.shape

    years = t_len / 252
    sr_std = 1 / math.sqrt(years)
    corr = np.corrcoef(mat.T)
    corr = np.nan_to_num(corr, nan=0.0)
    n_eff = effective_n(corr)
    em_ind = expected_max_sharpe(n_trials, sr_std)
    em_eff = expected_max_sharpe(max(2, int(round(n_eff))), sr_std)

    per_trial = {}
    for tid in trial_ids:
        r = np.array(series[tid])
        sr = r.mean() / r.std(ddof=1) * math.sqrt(252)
        per_trial[tid] = {
            "sharpe": float(sr),
            "psr_zero": psr(r, 0.0),
            "dsr_n_ind": psr(r, em_ind),
            "dsr_n_eff": psr(r, em_eff),
            "subperiod": subperiod_stability(r),
        }

    winner = max(per_trial, key=lambda k: per_trial[k]["sharpe"])
    pbo = purged_cscv_pbo(mat, s_groups=6, embargo_bars=5)

    # Two-dimensional read, not a single verdict. DSR and PBO answer different questions:
    #   DSR: does the FAMILY as a whole beat the luck line?
    #   PBO: can we RELIABLY pick the single best member of that family?
    # A highly correlated family can pass DSR (real family edge) yet fail PBO (picking the
    # winner is noise). Reporting one boolean would hide this — and this is precisely the
    # trap the operator asked us not to fall into (judging one strategy instead of the pipe).
    off_diag = corr[np.triu_indices_from(corr, 1)]
    mean_corr = float(off_diag.mean()) if off_diag.size else float("nan")

    out = {
        "schemaVersion": "lcx_backtest_diagnostics_v1",
        "generatedAt": datetime.now(timezone.utc).isoformat(),
        "boundary": "research_only_no_orders",
        "dataFingerprint": ledger["dataFingerprint"],
        "nTrials": n_trials,
        "effectiveN": n_eff,
        "years": years,
        "srStd": sr_std,
        "expectedMaxSharpe_independentN": em_ind,
        "expectedMaxSharpe_effectiveN": em_eff,
        "minTrackRecordYears": {
            "for_em_ind": (em_ind / max(per_trial[winner]["sharpe"], 1e-6)) ** 2,
        },
        "pbo_cscv": pbo,
        "familyStructure": {
            "meanPairCorrelation": mean_corr,
            "effectiveN": n_eff,
            "note": "high mean correlation => trials are one family with parameter variants, "
                    "not independent discoveries; the family edge and the pick-the-winner "
                    "question must be reported separately",
        },
        "winnerBySharpe": winner,
        "winnerDiagnostics": per_trial[winner],
        "allTrials": per_trial,
        "twoDimensionalRead": {
            "family_has_edge_dsr": {
                "independent_luck_line": em_ind,
                "effective_luck_line": em_eff,
                "winner_sharpe": per_trial[winner]["sharpe"],
                "beats_effective_luck_line": per_trial[winner]["sharpe"] > em_eff,
                "dsr_effective": per_trial[winner]["dsr_n_eff"],
            },
            "winner_selection_reliable_pbo": {
                "pbo": pbo["pbo"],
                "selection_is_noise": (not math.isnan(pbo["pbo"]) and pbo["pbo"] >= 0.5),
                "note": "PBO>=0.5 means the best-in-sample trial reliably underperforms "
                        "in held-out data: picking a single winner is overfitting even if "
                        "the family has edge. Prefer family/ensemble or a pre-registered rule.",
            },
            "subperiod_both_positive": per_trial[winner]["subperiod"]["first_half_sr"] > 0
                                       and per_trial[winner]["subperiod"]["second_half_sr"] > 0,
        },
    }
    out_path.parent.mkdir(parents=True, exist_ok=True)
    out_path.write_text(json.dumps(out, indent=2), encoding="utf-8")

    print(f"trials={n_trials} effectiveN={n_eff:.2f} years={years:.2f}")
    print(f"luck line: independent N={em_ind:.3f}, effective N={em_eff:.3f}")
    print(f"winner={winner} sharpe={per_trial[winner]['sharpe']:.3f}")
    print(f"  PSR(0)={per_trial[winner]['psr_zero']:.3f} DSR(N)={per_trial[winner]['dsr_n_ind']:.3f} DSR(Neff)={per_trial[winner]['dsr_n_eff']:.3f}")
    print(f"  PBO={pbo['pbo']:.3f} (splits={pbo['n_splits']})")
    sp = per_trial[winner]["subperiod"]
    print(f"  subperiod SR: {sp['first_half_sr']:.3f} / {sp['second_half_sr']:.3f}")
    print(f"two-dimensional read={json.dumps(out['twoDimensionalRead'], ensure_ascii=False)}")
    print(f"wrote {out_path}")


if __name__ == "__main__":
    main()
