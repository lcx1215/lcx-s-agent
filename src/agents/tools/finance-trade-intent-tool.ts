/**
 * Generic agent trade-intent tool.
 *
 * The agent proposes an instrument, side, size, stop and thesis. The tool compiles
 * the intent with the same `compileExecutionIntent` owner as the daily cycle and
 * reports what the compiler would accept, refuse or resize. It never places.
 *
 * Why proposal-only: `placeFinanceOrder` is reachable only from a cycle that owns a
 * venue controller, because the shared gate demands a prepared quote bound to the exact
 * intent (`facts.quote.price === intent.referencePrice`) and a one-shot safety context.
 * A tool living outside that cycle cannot mint either, so an earlier `place` mode could
 * only ever answer "authorization unavailable" — a capability that looked present and
 * never ran. Rather than keep that branch, the tool states the boundary and points at
 * the one mechanism that does reach execution: a durable scheduler wake.
 *
 * Realized-outcome feedback is applied to buys: a losing record reduces the risk
 * fraction. An exit is never shrunk by the feedback.
 */
import { randomUUID } from "node:crypto";
import { Type } from "@sinclair/typebox";
import { FINANCE_DECISION_REFERENCE_SOURCES } from "../finance-execution-adapter.js";
import { compileExecutionIntent } from "../finance-intent-compiler.js";
import type { FinanceOutcomeFeedbackPolicy } from "../finance-outcome-feedback.js";
import { resolveFinanceStateDir } from "../finance-state-dir.js";
import { readFinanceTradeFeedback } from "../finance-trade-feedback.js";
import { appendFinanceTradeJournal } from "../finance-trade-journal.js";
import type { AnyAgentTool } from "./common.js";
import { jsonResult, readStringParam } from "./common.js";

export const FINANCE_TRADE_INTENT_SCHEMA_VERSION = "lcx_finance_agent_trade_intent_v2" as const;

const FinanceTradeIntentSchema = Type.Object({
  instrument: Type.String({
    pattern: "^[A-Za-z][A-Za-z0-9.-]{0,20}$",
    description: "US equity ticker, e.g. AAPL.",
  }),
  side: Type.Union([Type.Literal("buy"), Type.Literal("sell")]),
  orderType: Type.Optional(
    Type.Union([Type.Literal("market"), Type.Literal("limit")], {
      description: "Order class. Default market.",
    }),
  ),
  quantity: Type.Optional(
    Type.Number({ minimum: 0, description: "Exact share quantity. Conflicts with notional." }),
  ),
  notional: Type.Optional(
    Type.Number({
      minimum: 0,
      description: "Approximate dollar amount; converted to whole shares at the reference price.",
    }),
  ),
  limitPrice: Type.Optional(Type.Number({ minimum: 0 })),
  stopPrice: Type.Optional(
    Type.Number({
      minimum: 0,
      description:
        "Structural invalidation price. The compiler sizes from it when the resolved strategy class stops on a price and refuses that class when it is missing; a class that stops on a stated condition ignores it and says so in notes.",
    }),
  ),
  referencePrice: Type.Optional(
    Type.Number({
      minimum: 0,
      description: "Observed price. Required together with referencePriceAt.",
    }),
  ),
  referencePriceAt: Type.Optional(
    Type.String({
      description: "ISO observation time for referencePrice, never a collection time.",
    }),
  ),
  conviction: Type.Optional(Type.Number({ minimum: 0, maximum: 1 })),
  targetPrice: Type.Optional(
    Type.Number({
      minimum: 0,
      description:
        "Optional forward price target for later scoring. It is a hypothesis, never a guaranteed return.",
    }),
  ),
  targetProbability: Type.Optional(
    Type.Number({
      minimum: 0,
      maximum: 1,
      description: "Optional model-stated probability of the target; not calibrated by the store.",
    }),
  ),
  benchmark: Type.Optional(
    Type.String({
      description: "Optional benchmark symbol used later to judge relative performance.",
    }),
  ),
  /** Sizing basis. Nothing executes here, so the caller owns this number's provenance. */
  equity: Type.Optional(
    Type.Number({
      minimum: 0,
      description:
        "Sizing equity. Required: a size computed from an unknown account is not a plan.",
    }),
  ),
  thesis: Type.String({ minLength: 1, maxLength: 2000 }),
  invalidationCondition: Type.Optional(Type.String({ maxLength: 1000 })),
  assetClass: Type.Optional(Type.String({ description: "Defaults to us_equity." })),
  horizonDays: Type.Optional(Type.Number({ minimum: 1 })),
  decisionRefSource: Type.Optional(
    Type.Union(
      FINANCE_DECISION_REFERENCE_SOURCES.map((source) => Type.Literal(source)),
      { description: "Optional lineage back to the decision evidence." },
    ),
  ),
  decisionRefId: Type.Optional(Type.String({ minLength: 1 })),
  directory: Type.Optional(Type.String({ description: "Finance state directory." })),
});

export type FinanceTradeIntentQuoteProvider = (
  request: {
    instrument: string;
    side: "buy" | "sell";
    assetClass: string;
  },
  signal: AbortSignal,
) => Promise<{
  referencePrice: number;
  referencePriceAt: string;
  bidPrice?: number;
  askPrice?: number;
}>;

/** Host injection for a quote only. It carries no execution authority. */
export type FinanceTradeIntentControl = Readonly<{
  accountId: string;
  venue: string;
  /** Sizing equity the host already verified; wins over a caller-supplied number. */
  equity: number;
  quoteProvider?: FinanceTradeIntentQuoteProvider;
  outcomeFeedbackPolicy?: FinanceOutcomeFeedbackPolicy;
}>;

function positive(value: unknown): number | undefined {
  return typeof value === "number" && Number.isFinite(value) && value > 0 ? value : undefined;
}

function text(value: unknown): string | undefined {
  return typeof value === "string" && value.trim() ? value.trim() : undefined;
}

export function createFinanceTradeIntentTool(control?: FinanceTradeIntentControl): AnyAgentTool {
  return {
    name: "finance_trade_intent",
    label: "Finance trade intent",
    description:
      "Compile one agent trade intent (instrument, side, size/notional, stop, thesis) with the same owner the daily cycle uses, and report the size it would take plus every refusal. Proposal only: it never places an order and holds no execution authority, because the shared gate needs a controller-prepared quote bound to this exact intent. To get a decision acted on, schedule a follow-up with finance_wake; the resident scheduler runs the cycle that owns execution. Never changes policy, credentials, budget or provider config; never invents a fill.",
    parameters: FinanceTradeIntentSchema,
    execute: async (_toolCallId: string, args: unknown) => {
      const params = args as Record<string, unknown>;
      const instrument = readStringParam(params, "instrument", { required: true }).toUpperCase();
      const side = readStringParam(params, "side", { required: true });
      const thesis = readStringParam(params, "thesis", { required: true });
      const directory = readStringParam(params, "directory") ?? resolveFinanceStateDir().directory;
      const orderType = (readStringParam(params, "orderType") ?? "market") as "market" | "limit";
      const quantity = positive(params.quantity);
      const notional = positive(params.notional);
      const stopPrice = positive(params.stopPrice);
      const limitPrice = positive(params.limitPrice);
      const conviction = positive(params.conviction);
      const assetClass = text(params.assetClass) ?? "us_equity";
      const horizonDays = positive(params.horizonDays);
      const targetPrice = positive(params.targetPrice);
      const targetProbability =
        typeof params.targetProbability === "number" &&
        Number.isFinite(params.targetProbability) &&
        params.targetProbability >= 0 &&
        params.targetProbability <= 1
          ? params.targetProbability
          : undefined;
      const benchmark = text(params.benchmark);
      const decisionRefSource = text(params.decisionRefSource);
      const decisionRefId = text(params.decisionRefId);

      if (side !== "buy" && side !== "sell") {
        return jsonResult({ ok: false, stage: "input", reason: "side must be buy or sell" });
      }
      if (quantity !== undefined && notional !== undefined) {
        return jsonResult({
          ok: false,
          stage: "input",
          reason: "quantity and notional are mutually exclusive",
        });
      }
      if (side === "sell" && quantity === undefined && notional === undefined) {
        return jsonResult({
          ok: false,
          stage: "input",
          reason:
            "an exit needs an explicit quantity or notional; the tool never guesses an exit size",
        });
      }
      if (orderType === "limit" && limitPrice === undefined) {
        return jsonResult({
          ok: false,
          stage: "input",
          reason: "a limit order requires limitPrice",
        });
      }
      if (
        decisionRefSource !== undefined &&
        !FINANCE_DECISION_REFERENCE_SOURCES.includes(
          decisionRefSource as (typeof FINANCE_DECISION_REFERENCE_SOURCES)[number],
        )
      ) {
        return jsonResult({
          ok: false,
          stage: "input",
          reason: `decisionRefSource must be one of ${FINANCE_DECISION_REFERENCE_SOURCES.join(", ")}`,
        });
      }
      if (decisionRefSource !== undefined && decisionRefId === undefined) {
        return jsonResult({
          ok: false,
          stage: "input",
          reason: "decisionRefId is required when decisionRefSource is supplied",
        });
      }

      let referencePrice = positive(params.referencePrice);
      let referencePriceAt = text(params.referencePriceAt);
      if (
        (referencePrice === undefined || referencePriceAt === undefined) &&
        control?.quoteProvider
      ) {
        const quote = await control.quoteProvider(
          { instrument, side, assetClass },
          AbortSignal.timeout(120_000),
        );
        referencePrice = positive(quote.referencePrice);
        referencePriceAt = quote.referencePriceAt;
      }
      if (referencePrice === undefined || referencePriceAt === undefined) {
        return jsonResult({
          ok: false,
          stage: "input",
          reason:
            "referencePrice and referencePriceAt are required (or inject a trusted quoteProvider)",
        });
      }

      const sizingEquity = control?.equity ?? positive(params.equity);
      if (sizingEquity === undefined) {
        return jsonResult({
          ok: false,
          stage: "input",
          reason: "equity is required for sizing (or inject a trusted host control)",
        });
      }

      let tradeFeedback;
      if (control) {
        tradeFeedback = await readFinanceTradeFeedback({
          directory,
          asOf: referencePriceAt,
          venue: control.venue,
          accountId: control.accountId,
          instrument,
          ...(control.outcomeFeedbackPolicy === undefined
            ? {}
            : { policy: control.outcomeFeedbackPolicy }),
        });
      }
      const outcomeFeedback = tradeFeedback?.outcome;
      const riskFractionMultiplier = side === "buy" ? (outcomeFeedback?.riskMultiplier ?? 1) : 1;
      const quantityOverride =
        quantity ?? (notional === undefined ? undefined : Math.floor(notional / referencePrice));
      if (quantityOverride !== undefined && quantityOverride <= 0) {
        return jsonResult({
          ok: false,
          stage: "input",
          reason: "notional is too small for one whole share at the reference price",
        });
      }

      const predictionClause =
        targetPrice === undefined && targetProbability === undefined && benchmark === undefined
          ? ""
          : ` Prediction: target=${targetPrice ?? "unknown"} probability=${targetProbability ?? "unknown"} benchmark=${benchmark ?? "unknown"}.`;
      const feedbackClause =
        tradeFeedback === undefined ? "" : ` Prior feedback: ${tradeFeedback.text}.`;
      const suffix = `${predictionClause}${feedbackClause}`;
      const thesisWithFeedback = `${thesis.slice(0, Math.max(0, 2000 - suffix.length))}${suffix}`;

      const compiled = compileExecutionIntent({
        conclusion: {
          conclusionId: `agent_trade:${randomUUID()}`,
          ...(decisionRefSource === undefined || decisionRefId === undefined
            ? {}
            : {
                decisionRef: {
                  source: decisionRefSource as (typeof FINANCE_DECISION_REFERENCE_SOURCES)[number],
                  id: decisionRefId,
                },
              }),
          instrument,
          direction: side,
          ...(conviction === undefined ? {} : { conviction }),
          thesis: thesisWithFeedback,
          assetClass,
          ...(horizonDays === undefined ? {} : { horizonDays }),
          ...(stopPrice === undefined ? {} : { invalidationPrice: stopPrice }),
          ...(text(params.invalidationCondition) === undefined
            ? {}
            : { invalidationCondition: text(params.invalidationCondition)! }),
        },
        market: { referencePrice, referencePriceAt },
        equity: sizingEquity,
        runAuthorizationId: `agent-proposal:${randomUUID()}`,
        riskFractionMultiplier,
        ...(quantityOverride === undefined ? {} : { quantityOverride }),
      });

      if (!compiled.ok) {
        return jsonResult({
          ok: false,
          stage: "compile",
          schemaVersion: FINANCE_TRADE_INTENT_SCHEMA_VERSION,
          boundary: "agent_trade_intent_proposal_only_no_execution_authority",
          executionAuthority: "none",
          refusals: compiled.refusals,
          outcomeFeedback,
        });
      }

      const journalEntry = control
        ? await appendFinanceTradeJournal(directory, {
            accountId: control.accountId,
            venue: control.venue,
            instrument,
            side,
            status: "proposed",
            thesis,
            intentId: compiled.intent.intentId,
            ...(text(params.invalidationCondition) === undefined
              ? {}
              : { invalidation: text(params.invalidationCondition)! }),
            // Store the compiled decision, not the raw request: a later cycle must execute the
            // same size and protective stop the proposal was admitted with.
            quantity: compiled.intent.quantity,
            notional: compiled.intent.quantity * compiled.intent.referencePrice,
            ...(compiled.intent.stopPrice === undefined
              ? {}
              : { stopPrice: compiled.intent.stopPrice }),
            riskMultiplier: riskFractionMultiplier,
            ...(targetPrice === undefined ? {} : { targetPrice }),
            ...(targetProbability === undefined ? {} : { targetProbability }),
            ...(benchmark === undefined ? {} : { benchmark }),
          })
        : undefined;

      return jsonResult({
        ok: true,
        stage: "proposed",
        schemaVersion: FINANCE_TRADE_INTENT_SCHEMA_VERSION,
        boundary: "agent_trade_intent_proposal_only_no_execution_authority",
        executionAuthority: "none",
        intent: compiled.intent,
        notes: compiled.notes,
        tradeFeedback,
        outcomeFeedback,
        ...(journalEntry === undefined ? {} : { journalEntry }),
        nextStep:
          "no order was placed. Execution belongs to the resident scheduler's cycle; use finance_wake to have that cycle run, and keep the thesis so the decision stays auditable.",
      });
    },
  };
}
