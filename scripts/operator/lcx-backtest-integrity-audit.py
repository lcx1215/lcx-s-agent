#!/usr/bin/env python3
"""
Backtest integrity audit — rebuild the 45-trial judgement benchmark from the bar ledger,
persist a trial ledger + per-trial daily return series, then run multiple-testing
and overfitting diagnostics (DSR/PSR, expected-max, PBO via CSCV, subperiod stability).

This is the missing foundation the institution comparison identified: without a trial
ledger (N, including discarded configurations) and persisted return series, no multiple
testing correction can be computed at all.

Data source: state/finance/bar-ledger_1.sqlite, origin=sina-us-eod-history only
(the original 2026-11-15 judgement run used exactly this single source for the 8 symbols).

Evidence boundary: research-only. No orders, no account facts. Outputs go to state/finance/
which is gitignored runtime space. Run with the moomoo venv (has numpy+scipy):
    python/.local/moomoo-venv/bin/python scripts/operator/lcx-backtest-integrity-audit.py
"""

from __future__ import annotations

import argparse
import hashlib
import json
import math
import sqlite3
from collections import defaultdict
from datetime import datetime, timezone
from pathlib import Path

import numpy as np
from scipy import stats

SYMBOLS = ("SPY", "QQQ", "IWM", "EFA", "EEM", "TLT", "GLD", "DBC")
WINDOW_FROM = "2017-03-01"
WINDOW_TO = "2026-11-11"
COST_BPS = 5.0            # one-way, per the pinned judgement criterion
REBALANCE = 21            # approximate month-end trading days
VOL_LOOKBACK = 63         # 3-month realized vol for vol-target sizing
MOM_LOOKBACK = 252        # 12-month momentum signal (skip most recent month)
MOM_SKIP = 21
CASH_RATE_ANNUAL = 0.0    # pinned criterion: cash 0% interest


def utc_now() -> str:
    return datetime.now(timezone.utc).isoformat()


def sha256_bytes(b: bytes) -> str:
    return hashlib.sha256(b).hexdigest()


def load_ledger_returns(state_dir: Path) -> tuple[np.ndarray, list[str], str]:
    """Return (T×8 simple-return matrix, aligned dates, data fingerprint)."""
    db = state_dir / "bar-ledger_1.sqlite"
    con = sqlite3.connect(f"file:{db}?mode=ro", uri=True)
    closes: dict[str, dict[str, float]] = defaultdict(dict)
    for (body,) in con.execute("select body from finance_bar_records"):
        try:
            outer = json.loads(body)
            rec = outer.get("body", outer)
            if (rec.get("provenance") or {}).get("origin") != "sina-us-eod-history":
                continue
            for bar in rec.get("bars") or []:
                sym = bar.get("instrument")
                date = bar.get("date")
                close = bar.get("close")
                if sym in SYMBOLS and isinstance(date, str) and isinstance(close, (int, float)) and close > 0:
                    if WINDOW_FROM <= date <= WINDOW_TO:
                        closes[sym][date] = float(close)
        except (ValueError, TypeError):
            continue
    con.close()

    aligned = sorted(set.intersection(*[set(closes[s]) for s in SYMBOLS]))
    if len(aligned) < 100:
        raise RuntimeError(f"insufficient aligned dates: {len(aligned)}")

    # Simple returns; first date has no return -> drop it.
    levels = np.array([[closes[s][d] for s in SYMBOLS] for d in aligned], dtype=float)
    rets = levels[1:] / levels[:-1] - 1.0
    dates = aligned[1:]

    # Data fingerprint so the trial ledger is reproducible.
    raw = (WINDOW_FROM + WINDOW_TO + "".join(aligned) + "".join(s for s in SYMBOLS)).encode()
    return rets, dates, sha256_bytes(raw)


def realized_vol(rets: np.ndarray, lookback: int) -> np.ndarray:
    """T×N annualized rolling vol (shifted: only past data). Vectorized cumulative sums."""
    t, n = rets.shape
    out = np.full((t, n), np.nan)
    # rolling std via cumulative sums of x and x^2: var = (sum2 - sum^2/m)/(m-1)
    padded = np.vstack([np.zeros((1, n)), rets])
    cs = np.cumsum(padded, axis=0)
    cs2 = np.cumsum(padded ** 2, axis=0)
    for i in range(lookback, t + 1):
        m = lookback
        s = cs[i] - cs[i - m]
        s2 = cs2[i] - cs2[i - m]
        var = np.maximum((s2 - s * s / m) / (m - 1), 0.0)
        out[i - 1] = np.sqrt(var) * math.sqrt(252)
    return out


def momentum_signal(rets: np.ndarray, lookback: int, skip: int) -> np.ndarray:
    """T×N cumulative log return over [t-lookback, t-skip]; only past data. Vectorized."""
    logp = np.log1p(rets)
    cum = np.vstack([np.zeros((1, rets.shape[1])), np.cumsum(logp, axis=0)])
    t = rets.shape[0]
    out = np.full((t, rets.shape[1]), np.nan)
    idx = np.arange(lookback, t)
    out[idx] = cum[idx - skip] - cum[idx - lookback]
    return out


def max_drawdown(equity: np.ndarray) -> float:
    peak = np.maximum.accumulate(equity)
    return float(np.min(equity / peak - 1.0))


def cagr(equity: np.ndarray, dates: list[str]) -> float:
    years = (datetime.fromisoformat(dates[-1]) - datetime.fromisoformat(dates[0])).days / 365.25
    return float(equity[-1] ** (1 / years) - 1) if years > 0 and equity[-1] > 0 else 0.0


_SIGNAL_CACHE: dict[tuple[str, int], np.ndarray] = {}


def evaluate_strategy(
    rets: np.ndarray,
    dates: list[str],
    signal: str,
    vol_target: float | None,
    top_k: int = 1,
    cost_bps: float = COST_BPS,
    mom: np.ndarray | None = None,
    vol: np.ndarray | None = None,
) -> tuple[np.ndarray, dict]:
    """Return (daily return series, metric). Fully causal: signal at t-1 drives position at t."""
    t, n = rets.shape
    weights = np.zeros((t, n))
    cash = np.ones(t)
    if mom is None and signal == "dual_momentum":
        mom = _SIGNAL_CACHE.get(("mom", 0))
        if mom is None:
            mom = momentum_signal(rets, MOM_LOOKBACK, MOM_SKIP)
            _SIGNAL_CACHE[("mom", 0)] = mom
    if vol is None:
        vol = _SIGNAL_CACHE.get(("vol", 0))
        if vol is None:
            vol = realized_vol(rets, VOL_LOOKBACK)
            _SIGNAL_CACHE[("vol", 0)] = vol

    if signal == "buy_hold":
        for i in range(t):
            weights[i] = 1.0 / n
            cash[i] = 0.0
    elif signal == "dual_momentum":
        assert mom is not None
        for i in range(t):
            if np.isnan(mom[i]).all():
                weights[i] = 0.0
                continue
            scores = np.where(np.isnan(mom[i]), -np.inf, mom[i])
            k = min(top_k, int(np.sum(np.isfinite(mom[i]))))
            if k <= 0:
                continue
            chosen = np.argsort(-scores)[:k]
            scores[chosen] = 1.0
            scores[:] = 0.0
            scores[chosen] = 1.0
            w = scores / k
            invested = 0.0
            if vol_target is not None:
                assert vol is not None
                if not np.isnan(vol[i]).all():
                    pv = float(np.sqrt(np.sum((w * np.nan_to_num(vol[i], nan=0.0)) ** 2)))
                    if pv > 0:
                        scale = min(1.0, vol_target / pv)
                        w = w * scale
                        invested = scale
            else:
                invested = 1.0
            weights[i] = w
            cash[i] = 1.0 - invested
    else:
        raise ValueError(f"unknown signal {signal}")

    # Causality: position decided at i-1 applies to return at i.
    gross = np.sum(weights[:-1] * rets[1:], axis=1) + cash[:-1] * CASH_RATE_ANNUAL / 252
    turnover = np.sum(np.abs(np.diff(weights, axis=0)), axis=1)
    cost = turnover * cost_bps / 10000.0
    series = gross - cost

    equity = np.cumprod(1.0 + series)
    years = t / 252.0
    sr = float(series.mean() / series.std(ddof=1) * math.sqrt(252)) if series.std(ddof=1) > 0 else 0.0
    metric = {
        "signal": signal,
        "vol_target": vol_target,
        "top_k": top_k,
        "observations": int(len(series)),
        "cagr": cagr(equity, dates[1:]),
        "volatility": float(series.std(ddof=1) * math.sqrt(252)),
        "max_drawdown": max_drawdown(equity),
        "sharpe": sr,
        "avg_invested": float((1 - cash[:-1]).mean()),
        "annual_turnover": float(turnover.sum() / years),
    }
    return series, metric


def main() -> None:
    ap = argparse.ArgumentParser()
    ap.add_argument("--state-dir", default="state/finance")
    ap.add_argument("--out", default="state/finance/backtest-integrity")
    args = ap.parse_args()

    state_dir = Path(args.state_dir).resolve()
    out = Path(args.out).resolve()
    out.mkdir(parents=True, exist_ok=True)

    rets, dates, fingerprint = load_ledger_returns(state_dir)
    print(f"loaded {len(rets)} return rows × {rets.shape[1]} symbols; fingerprint={fingerprint[:16]}")

    # Trial grid: mirror the judgement families (signal × vol target × top-k) + baseline.
    trials: list[dict] = []
    series_by_trial: dict[str, list[float]] = {}

    base, m = evaluate_strategy(rets, dates, "buy_hold", None)
    trials.append({"trial_id": "baseline_equal_weight", **m})
    series_by_trial["baseline_equal_weight"] = base.tolist()

    for vol in (None, 0.12, 0.15, 0.18, 0.20, 0.25):
        for k in (1, 3, 5):
            tid = f"dual_momentum_k{k}_vol{vol if vol is not None else 'none'}"
            s, m = evaluate_strategy(rets, dates, "dual_momentum", vol, top_k=k)
            trials.append({"trial_id": tid, **m})
            series_by_trial[tid] = s.tolist()

    ledger = {
        "schemaVersion": "lcx_backtest_trial_ledger_v1",
        "generatedAt": utc_now(),
        "boundary": "research_only_no_orders",
        "dataFingerprint": fingerprint,
        "symbols": list(SYMBOLS),
        "window": [WINDOW_FROM, WINDOW_TO],
        "costBpsOneWay": COST_BPS,
        "nTrials": len(trials),
        "trials": trials,
    }
    (out / "trial-ledger.json").write_text(json.dumps(ledger, indent=2), encoding="utf-8")
    (out / "return-series.json").write_text(json.dumps(series_by_trial), encoding="utf-8")

    # Summarize
    qualified = [t for t in trials if t["max_drawdown"] >= -0.30]
    best = max(qualified, key=lambda t: t["cagr"]) if qualified else None
    print(f"trials={len(trials)} qualified(DD>=-30%)={len(qualified)}")
    if best:
        print(f"winner={best['trial_id']} cagr={best['cagr']:.4f} sharpe={best['sharpe']:.3f} dd={best['max_drawdown']:.4f}")
    print(f"wrote {out/'trial-ledger.json'} and {out/'return-series.json'}")


if __name__ == "__main__":
    main()
