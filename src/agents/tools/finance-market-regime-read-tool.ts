import { Type } from "@sinclair/typebox";
import { detectFinanceMarketRegime } from "../finance-regime-detection.js";
import type { AnyAgentTool } from "./common.js";
import { jsonResult } from "./common.js";

export const FINANCE_MARKET_REGIME_READ_SCHEMA_VERSION =
  "lcx_finance_market_regime_read_v1" as const;

const NOT_TOUCHED = [
  "no order is placed",
  "no venue is contacted",
  "no credential is read",
  "no strategy rule is declared, activated or retired",
] as const;

const FinanceMarketRegimeReadSchema = Type.Object({
  /**
   * Any numeric series works: a single instrument's period returns, a portfolio's
   * close-to-close returns, a volatility proxy, etc. The tool is strategy-agnostic on
   * purpose — the same readout serves ORB long, ORB short, or a future form, and the
   * caller decides what a regime means. Nothing here is tied to one direction.
   */
  series: Type.Array(Type.Number(), {
    description:
      "A numeric time series to classify into regimes, e.g. period returns. Order is oldest→newest. " +
      "Finite numbers only; non-finite values are rejected so the caller owns the cleaning.",
  }),
  states: Type.Optional(
    Type.Integer({
      minimum: 2,
      maximum: 6,
      description: "Latent regime count for the HMM. Defaults to 3.",
    }),
  ),
  minObservations: Type.Optional(
    Type.Integer({
      minimum: 8,
      description: "Minimum finite observations required; below this the readout is `unknown`.",
    }),
  ),
});

/**
 * Expose the dormant Gaussian-HMM regime maths as a general read tool. It answers
 * "which state is the series in, by distribution order" — never "should I buy". The
 * label is rank-only (`lowest`…`highest`) so no trading stance is baked in. This is
 * the "activate without locking" move: every strategy and instrument can call it, and
 * none is privileged by the wiring.
 */
export function createFinanceMarketRegimeReadTool(): AnyAgentTool {
  return {
    label: "Market regime (HMM)",
    name: "finance_market_regime_read",
    description:
      "Classify a numeric series into latent market regimes using a Gaussian hidden Markov model. " +
      "Returns the current regime (rank label only — `lowest`…`highest`, no bull/bear/volatile semantics), " +
      "its posterior probability, per-state occupancy, and fit quality. Read-only and strategy-agnostic: " +
      "pass any return series you want characterised, from any instrument or portfolio. Use it as evidence " +
      "for review, not as an execution trigger.",
    parameters: FinanceMarketRegimeReadSchema,
    execute: async (_toolCallId: string, args: unknown) => {
      const params = args as Record<string, unknown>;
      const seriesRaw = params.series;
      if (!Array.isArray(seriesRaw)) {
        return jsonResult({
          ok: false,
          schemaVersion: FINANCE_MARKET_REGIME_READ_SCHEMA_VERSION,
          boundary: "regime_is_distribution_order_not_a_trading_stance",
          status: "rejected",
          reason: "series_required",
          notTouched: NOT_TOUCHED,
        });
      }
      const series = seriesRaw.map((value) => Number(value));
      if (!series.every((value) => Number.isFinite(value))) {
        return jsonResult({
          ok: false,
          schemaVersion: FINANCE_MARKET_REGIME_READ_SCHEMA_VERSION,
          boundary: "regime_is_distribution_order_not_a_trading_stance",
          status: "rejected",
          reason: "series_must_be_numeric",
          inputObservations: seriesRaw.length,
          notTouched: NOT_TOUCHED,
        });
      }
      const states = typeof params.states === "number" ? params.states : undefined;
      const minObservations =
        typeof params.minObservations === "number" ? params.minObservations : undefined;
      const readout = detectFinanceMarketRegime(series, { states, minObservations });
      return jsonResult({
        ok: true,
        schemaVersion: FINANCE_MARKET_REGIME_READ_SCHEMA_VERSION,
        boundary: "regime_is_distribution_order_not_a_trading_stance",
        inputObservations: series.length,
        notTouched: NOT_TOUCHED,
        ...readout,
      });
    },
  } as unknown as AnyAgentTool;
}
