/**
 * Bounded finance context pack for the trading agent.
 *
 * Frontier harnesses keep the main context small: structured state first, raw history
 * behind a reader. This module compresses the account, positions, protection, open
 * orders, unresolved claims, realized outcomes, active rules and recent runs into one
 * bounded object plus a prompt-ready text. Raw ledgers stay in SQLite.
 *
 * Read-only by design: no order, policy, credential or protected-memory change. A
 * failed section is reported as unavailable and never aborts the pack; only a money
 * reconciliation mismatch is marked blocking.
 */
import fs from "node:fs/promises";
import path from "node:path";
import type { FinanceExecutionReceipt } from "./finance-execution-adapter.js";
import {
  readFinanceExecutionSafetyClaims,
  type FinanceExecutionSafetyClaim,
} from "./finance-execution-safety.js";
import {
  readFinanceMarketRegimeBriefLatest,
  type FinanceMarketRegimeBrief,
} from "./finance-market-regime-brief.js";
import { MOOMOO_SUPPORTS_PROTECTIVE_STOPS } from "./finance-moomoo-bridge.js";
import {
  readFinanceOutcomeFeedback,
  type FinanceOutcomeFeedback,
} from "./finance-outcome-feedback.js";
import {
  projectFinancePositions,
  readFinanceLatestBrokerReconciliations,
  readFinancePositionLedger,
  type FinancePosition,
} from "./finance-position-ledger.js";
import { readFinanceSchedulerState } from "./finance-scheduler-state.js";
import {
  readFinanceStrategyRuleLedger,
  type FinanceStrategyRule,
} from "./finance-strategy-rule-ledger.js";
import {
  buildFinanceStrategyRulePerformance,
  type FinanceRulePerformanceAction,
  type FinanceRulePerformanceEvidenceStrength,
} from "./finance-strategy-rule-performance.js";
import { buildFinanceThesisDecisionContext } from "./finance-thesis-decision-context.js";
import { readFinanceTradeJournal } from "./finance-trade-journal.js";
import { financeCycleVenueScope } from "./finance-venue.js";

export const FINANCE_CONTEXT_PACK_SCHEMA = "lcx_finance_context_pack_v1" as const;

export type FinanceContextPackPosition = Readonly<{
  instrument: string;
  quantity: number;
  averageCost: number;
  markPrice?: number;
  markPriceAt?: string;
}>;

export type FinanceContextPack = Readonly<{
  schemaVersion: typeof FINANCE_CONTEXT_PACK_SCHEMA;
  asOf: string;
  accountId: string | null;
  venue: string | null;
  boundary: "compressed_state_not_execution_authority";
  executionAuthority: "none";
  account:
    | Readonly<{
        status: "observed";
        equity: number;
        cash: number;
        grossExposure: number;
        buyingPower?: number;
      }>
    | Readonly<{ status: "unavailable"; reason: string }>;
  positions: readonly FinanceContextPackPosition[];
  protection:
    | Readonly<{
        status: "observed";
        coveredQuantity: number;
        uncoveredQuantity: number;
        orderIds: readonly string[];
      }>
    | Readonly<{ status: "unavailable"; reason: string }>;
  /**
   * The last few things this book actually did, and where each one stands now.
   *
   * Bounded on purpose (five entries, one line each). The point is a short memory of
   * "I acted here, and this is what became of it" — not a transcript. A longer history
   * costs prompt budget on every call and buys nothing: the market is not predictable
   * enough for a bigger sample to change the next decision more than a small one does.
   */
  lastActions: readonly Readonly<{
    at: string;
    instrument: string;
    side: string;
    quantity: number;
    price: number;
    /** Quantity still held for that instrument; 0 means the book is flat in it. */
    nowQuantity: number;
    /** Move since the fill for a position still held; absent when flat or unmarked. */
    sinceFraction?: number;
  }>[];
  priorThought: Readonly<{
    at: string;
    instrument: string;
    side: string;
    status: string;
    thesis: string;
  }> | null;
  /** Active forward theses, bounded. These are hypotheses, not forecasts or orders. */
  expectations: readonly Readonly<{
    instrument: string;
    claim: string;
    variantView?: string;
    invalidation?: string;
    horizon?: string;
    validUntil?: string;
  }>[];
  openOrders: readonly Readonly<{
    id: string;
    instrument: string;
    side: string;
    quantity: number;
    orderType?: string;
    stopPrice?: number;
  }>[];
  unresolvedClaims: readonly Readonly<{
    id: string;
    instrument: string;
    status: string;
    at: string;
  }>[];
  outcome: FinanceOutcomeFeedback;
  activeRules: readonly Readonly<{
    ruleId: string;
    instruments: readonly string[];
    /** The declared strategy shape, so the agent sees what the rule does, not only its id. */
    form?: string;
    emits?: string;
    scheduleKind?: string;
    /** `verified_finance_research` means the rule came from a reviewed research proposal. */
    origin?: string;
    invalidationConditionCount?: number;
    /** Actual outcomes attributed to this rule; absent when neither ledger was readable. */
    performance?: Readonly<{
      sampleSize: number;
      realizedPnl: number;
      evidenceStrength: FinanceRulePerformanceEvidenceStrength;
      suggestedAction: FinanceRulePerformanceAction;
      suggestedWeightMultiplier: number;
    }>;
  }>[];
  /** Draft -> active -> retired. Only active rules may emit intents. */
  strategyRuleCounts: Readonly<{
    declared: number;
    active: number;
    retired: number;
  }>;
  /**
   * Forms whose every declared rule is retired, so nothing in that family can emit an intent.
   * Retirement is terminal and a successor must be a new declaration under a new id, so without
   * this signal the research layer never learns that a form it could re-enter is now vacant and
   * the strategy set can only shrink.
   */
  vacantStrategyForms: readonly Readonly<{
    form: string;
    retiredRuleIds: readonly string[];
    lastRetirementReason: string | null;
  }>[];
  /** Attribution gap for rule-level P&L, when the join was readable. */
  rulePerformance?: Readonly<{
    unattributedRealizedPnl: number;
    note: string;
  }> | null;
  /** Latest deterministic close-only market read; absent when no brief has been written. */
  marketRegimeBrief?: Readonly<{
    asOf: string;
    text: string;
    breadth: FinanceMarketRegimeBrief["breadth"];
    dataQuality: FinanceMarketRegimeBrief["dataQuality"];
  }> | null;
  recentRuns: readonly Readonly<{
    mode: string;
    status: string;
    firedAt: string;
    outcome?: string;
    blockReason?: string;
  }>[];
  lesson: string | null;
  /**
   * `blocking` is deliberately tri-state. A missing observation is not the same fact as
   * a healthy book, and collapsing both to `false` lets a caller read "no reconciliation
   * on record" as "money is fine".
   */
  moneyReconciliation:
    | Readonly<{
        status: "reconciled";
        blocking: false;
        cashBasis?: string;
        cashDifference?: number;
      }>
    | Readonly<{
        /** A named, understood gap (e.g. a fresh account's funding anchor), not a mismatch. */
        status: "explained";
        blocking: false;
        reason: string;
        cashDifference?: number;
      }>
    | Readonly<{
        status: "unresolved";
        blocking: true;
        reason: string;
        cashDifference?: number;
        differences?: readonly string[];
      }>
    | Readonly<{ status: "unavailable"; blocking: "unknown"; reason: string }>;
  nextActions: readonly string[];
  omitted: readonly string[];
  text: string;
}>;

export type FinanceContextPackInput = Omit<
  FinanceContextPack,
  "text" | "omitted" | "lastActions" | "priorThought" | "expectations"
> & {
  /** Sections the caller could not read; retained in `omitted` and the text. */
  unavailable?: readonly string[];
  /** Optional so a hand-built fixture need not invent history it does not have. */
  lastActions?: FinanceContextPack["lastActions"];
  /** Optional so older fixtures remain valid; the live builder always supplies it. */
  priorThought?: FinanceContextPack["priorThought"];
  /** Optional so older fixtures remain valid; the live builder always supplies it. */
  expectations?: FinanceContextPack["expectations"];
};

function finite(value: unknown): number | undefined {
  return typeof value === "number" && Number.isFinite(value) ? value : undefined;
}

function text(value: unknown): string | undefined {
  return typeof value === "string" && value.trim() ? value.trim() : undefined;
}

function truncate(value: string, max: number): string {
  return value.length <= max ? value : `${value.slice(0, Math.max(0, max - 1))}…`;
}

function render(
  pack: FinanceContextPackInput,
  maxChars: number,
): {
  text: string;
  omitted: readonly string[];
} {
  const omitted: string[] = [...(pack.unavailable ?? [])];
  const section = (lines: string[]): string => lines.join("\n");
  const account =
    pack.account.status === "observed"
      ? `equity=${pack.account.equity} cash=${pack.account.cash} gross=${pack.account.grossExposure}` +
        (pack.account.buyingPower === undefined ? "" : ` buyingPower=${pack.account.buyingPower}`)
      : `unavailable (${pack.account.reason})`;
  const protection =
    pack.protection.status === "observed"
      ? `covered=${pack.protection.coveredQuantity} uncovered=${pack.protection.uncoveredQuantity}` +
        (pack.venue === "moomoo:paper"
          ? " (moomoo:paper refuses native stop orders; risk boundary is recorded in intent, not placed as a stop)"
          : "")
      : `unavailable (${pack.protection.reason})`;
  const positions = pack.positions.length
    ? pack.positions
        .slice(0, 20)
        .map(
          (position) =>
            `- ${position.instrument} qty=${position.quantity} avg=${position.averageCost}` +
            (position.markPrice === undefined ? " mark=unknown" : ` mark=${position.markPrice}`),
        )
    : ["- (none)"];
  const orders = pack.openOrders.length
    ? pack.openOrders
        .slice(0, 20)
        .map(
          (order) =>
            `- ${order.id} ${order.instrument} ${order.side} qty=${order.quantity}` +
            (order.orderType === undefined ? "" : ` type=${order.orderType}`) +
            (order.stopPrice === undefined ? "" : ` stop=${order.stopPrice}`),
        )
    : ["- (none)"];
  const claims = pack.unresolvedClaims.length
    ? pack.unresolvedClaims
        .slice(0, 20)
        .map((claim) => `- ${claim.id} ${claim.instrument} ${claim.status} at=${claim.at}`)
    : ["- (none)"];
  const rules = pack.activeRules.length
    ? pack.activeRules
        .slice(0, 10)
        .map(
          (rule) =>
            `- ${rule.ruleId}: ${rule.instruments.slice(0, 20).join(",") || "*"}` +
            (rule.form === undefined ? "" : ` form=${rule.form}`) +
            (rule.scheduleKind === undefined ? "" : ` schedule=${rule.scheduleKind}`) +
            (rule.origin === undefined ? "" : ` origin=${rule.origin}`) +
            (rule.invalidationConditionCount === undefined
              ? ""
              : ` invalidations=${rule.invalidationConditionCount}`) +
            (rule.performance === undefined
              ? ""
              : ` sample=${rule.performance.sampleSize} pnl=${rule.performance.realizedPnl}` +
                ` action=${rule.performance.suggestedAction}` +
                ` weight=${rule.performance.suggestedWeightMultiplier}`),
        )
    : ["- (none)"];
  const runs = pack.recentRuns.length
    ? pack.recentRuns
        .slice(0, 5)
        .map(
          (run) =>
            `- ${run.firedAt} ${run.mode} ${run.status}` +
            (run.outcome === undefined ? "" : ` outcome=${run.outcome}`) +
            (run.blockReason === undefined ? "" : ` block=${run.blockReason}`),
        )
    : ["- (none)"];
  const money =
    pack.moneyReconciliation.status === "reconciled"
      ? "reconciled" +
        (pack.moneyReconciliation.cashDifference === undefined
          ? ""
          : ` cashDifference=${pack.moneyReconciliation.cashDifference}`)
      : pack.moneyReconciliation.status === "explained"
        ? `explained, not blocking: ${pack.moneyReconciliation.reason}` +
          (pack.moneyReconciliation.cashDifference === undefined
            ? ""
            : ` cashDifference=${pack.moneyReconciliation.cashDifference}`)
        : pack.moneyReconciliation.status === "unresolved"
          ? `UNRESOLVED blocking: ${pack.moneyReconciliation.reason}` +
            (pack.moneyReconciliation.cashDifference === undefined
              ? ""
              : ` cashDifference=${pack.moneyReconciliation.cashDifference}`)
          : `unavailable, blocking=unknown (${pack.moneyReconciliation.reason})`;
  const next = pack.nextActions.length
    ? pack.nextActions.slice(0, 8).map((item) => `- ${item}`)
    : ["- (none)"];
  const actions = pack.lastActions ?? [];
  const lastActions = actions.length
    ? actions.slice(0, 5).map((action) => {
        const standing =
          action.nowQuantity === 0
            ? "now flat"
            : `now ${action.nowQuantity} held` +
              (action.sinceFraction === undefined
                ? ""
                : ` ${(action.sinceFraction * 100).toFixed(1)}% vs fill`);
        return `- ${action.at.slice(0, 10)} ${action.instrument} ${action.side} ${action.quantity}@${action.price} → ${standing}`;
      })
    : ["- (none)"];
  const priorThought = pack.priorThought
    ? `- ${pack.priorThought.at.slice(0, 10)} ${pack.priorThought.instrument} ${pack.priorThought.side} ${pack.priorThought.status}: ${truncate(pack.priorThought.thesis, 180)}`
    : "- (none)";
  const expectations = pack.expectations?.length
    ? pack.expectations
        .slice(0, 5)
        .map(
          (expectation) =>
            `- ${expectation.instrument} ${expectation.horizon ?? "unclassified"}` +
            (expectation.validUntil === undefined
              ? ""
              : ` until ${expectation.validUntil.slice(0, 10)}`) +
            `: ${truncate(expectation.claim, 180)}` +
            (expectation.variantView === undefined
              ? ""
              : `; variant=${truncate(expectation.variantView, 120)}`) +
            (expectation.invalidation === undefined
              ? ""
              : `; invalidates=${truncate(expectation.invalidation, 120)}`),
        )
    : ["- (none)"];

  let text = [
    `FINANCE CONTEXT PACK ${pack.asOf}`,
    `scope account=${pack.accountId ?? "unknown"} venue=${pack.venue ?? "unknown"}`,
    `account: ${account}`,
    `protection: ${protection}`,
    `money: ${money}`,
    `outcome: netPricePnl=${pack.outcome.netRealizedPnl} consecutiveLosses=${pack.outcome.consecutiveLosses} riskMultiplier=${pack.outcome.riskMultiplier} (${pack.outcome.reason})`,
    "prior thought:",
    priorThought,
    "",
    "open expectations (hypotheses, not forecasts):",
    ...expectations,
    "",
    "last actions (what was done, and where it stands):",
    ...lastActions,
    "",
    "positions:",
    ...positions,
    "",
    "open orders:",
    ...orders,
    "",
    "unresolved claims:",
    ...claims,
    "",
    ...(pack.marketRegimeBrief
      ? [
          "market regime brief (deterministic close-only; not a trade signal):",
          ...truncate(pack.marketRegimeBrief.text, 1_600)
            .split("\n")
            .map((line) => `  ${line}`),
        ]
      : []),
    `strategy rules: declared=${pack.strategyRuleCounts.declared} active=${pack.strategyRuleCounts.active} retired=${pack.strategyRuleCounts.retired} (only active rules may emit intents)`,
    ...(pack.vacantStrategyForms.length === 0
      ? []
      : [
          "vacant strategy forms (every rule retired; a successor must be a new declaration with a different body):",
          ...pack.vacantStrategyForms.map(
            (vacant) =>
              `  ${vacant.form}: retired=${vacant.retiredRuleIds.join(",")}${
                vacant.lastRetirementReason === null
                  ? ""
                  : ` — ${truncate(vacant.lastRetirementReason, 160)}`
              }`,
          ),
        ]),
    "active rules:",
    ...rules,
    ...(pack.rulePerformance
      ? [
          `rule outcome attribution: unattributedPnl=${pack.rulePerformance.unattributedRealizedPnl} (${truncate(pack.rulePerformance.note, 200)})`,
        ]
      : []),
    "",
    "recent runs:",
    ...runs,
    "",
    "lesson:",
    pack.lesson === null ? "- (none)" : `- ${truncate(pack.lesson, 600)}`,
    "",
    "next actions:",
    ...next,
    "",
    `boundary: ${pack.boundary}`,
  ].join("\n");

  if (text.length > maxChars) {
    // Low-priority sections go first; the money/positions/protection state stays.
    text = section([
      `FINANCE CONTEXT PACK ${pack.asOf}`,
      `scope account=${pack.accountId ?? "unknown"} venue=${pack.venue ?? "unknown"}`,
      `account: ${account}`,
      `protection: ${protection}`,
      `money: ${money}`,
      `outcome: netPricePnl=${pack.outcome.netRealizedPnl} consecutiveLosses=${pack.outcome.consecutiveLosses} riskMultiplier=${pack.outcome.riskMultiplier} (${pack.outcome.reason})`,
      "prior thought:",
      priorThought,
      "",
      "open expectations (hypotheses, not forecasts):",
      ...expectations.slice(0, 3),
      "",
      "last actions (what was done, and where it stands):",
      ...lastActions,
      "",
      "positions:",
      ...positions,
      "",
      "open orders:",
      ...orders,
      "",
      "unresolved claims:",
      ...claims,
      "",
      "next actions:",
      ...next,
      "",
      `omitted to fit ${maxChars} chars: recent runs, lessons, active rules`,
      `boundary: ${pack.boundary}`,
    ]);
    omitted.push("recent_runs", "lesson", "active_rules");
  }
  if (text.length > maxChars) {
    text = `${text.slice(0, Math.max(0, maxChars - 1))}…`;
    omitted.push("text_truncated");
  }
  return { text, omitted };
}

/** Pure, bounded compaction. This is the prompt-facing part; tests exercise it directly. */
export function compactFinanceContextPack(
  pack: FinanceContextPackInput,
  maxChars = 8_000,
): FinanceContextPack {
  if (!Number.isSafeInteger(maxChars) || maxChars < 1_000) {
    throw new Error("context pack maxChars must be an integer >= 1000");
  }
  const { text, omitted } = render(pack, maxChars);
  return Object.freeze({
    ...pack,
    lastActions: Object.freeze([...(pack.lastActions ?? [])]),
    priorThought: pack.priorThought ?? null,
    expectations: Object.freeze([...(pack.expectations ?? [])]),
    text: `${text}\n`,
    omitted: Object.freeze([...new Set(omitted)]),
  });
}

async function readLesson(directory: string): Promise<string | null> {
  try {
    const raw = await fs.readFile(
      path.join(directory, "agent-self-reflection-latest.json"),
      "utf8",
    );
    const value = JSON.parse(raw) as Record<string, unknown>;
    // Wiring 2026-11-07: `lcx-agent-reflect.ts` persists
    // `{ schemaVersion, etDate, assessment: { reflection, ... } }`, so reading only the
    // top-level lesson/summary/reflection always returned null. Accept both shapes; keep
    // the legacy fields first so an older artifact still wins over a newer nested one.
    const assessment =
      value.assessment !== null && typeof value.assessment === "object"
        ? (value.assessment as Record<string, unknown>)
        : {};
    return (
      text(value.lesson) ??
      text(value.summary) ??
      text(value.reflection) ??
      text(assessment.reflection) ??
      text(assessment.summary) ??
      null
    );
  } catch {
    return null;
  }
}

async function readRecentRuns(directory: string): Promise<FinanceContextPack["recentRuns"]> {
  try {
    const raw = await fs.readFile(path.join(directory, "daily-cycle-runs.jsonl"), "utf8");
    const rows = raw.split("\n").filter(Boolean).slice(-5);
    return rows.flatMap((line) => {
      try {
        const row = JSON.parse(line) as Record<string, unknown>;
        const execution = row.execution as Record<string, unknown> | undefined;
        return [
          {
            mode: text(row.mode) ?? "unknown",
            status: text(row.status) ?? "unknown",
            firedAt: text(row.firedAt) ?? "unknown",
            ...(text(execution?.outcome) === undefined
              ? {}
              : { outcome: text(execution?.outcome)! }),
            ...(text(execution?.blockReason) === undefined
              ? {}
              : { blockReason: text(execution?.blockReason)! }),
          },
        ];
      } catch {
        return [];
      }
    });
  } catch {
    return [];
  }
}

/**
 * Forms whose every declared rule is retired. Retirement is terminal and the ledger refuses to
 * reactivate a retired identity, so the only way back into a form is a *new* declaration with a
 * different body. Nothing else in the system computes that vacancy, which is why a retired form
 * used to disappear without the research layer ever being told it could re-enter.
 */
export function deriveVacantStrategyForms(
  rules: readonly FinanceStrategyRule[],
): readonly Readonly<{
  form: string;
  retiredRuleIds: readonly string[];
  lastRetirementReason: string | null;
}>[] {
  const formStates = new Map<
    string,
    { active: number; retired: { ruleId: string; reason: string | null }[] }
  >();
  for (const rule of rules) {
    const form = typeof rule.form === "string" ? rule.form : "";
    if (!form) {
      continue;
    }
    const bucket = formStates.get(form) ?? { active: 0, retired: [] };
    if (rule.state === "active") {
      bucket.active += 1;
    } else if (rule.state === "retired") {
      const retirement = rule.transitions
        .toReversed()
        .find((record) => record.body.kind === "retired");
      bucket.retired.push({
        ruleId: rule.ruleId,
        reason: retirement?.body.kind === "retired" ? (retirement.body.reason ?? null) : null,
      });
    }
    formStates.set(form, bucket);
  }
  return [...formStates]
    .filter(([, bucket]) => bucket.active === 0 && bucket.retired.length > 0)
    .map(([form, bucket]) =>
      Object.freeze({
        form,
        retiredRuleIds: Object.freeze(bucket.retired.map((item) => item.ruleId)),
        lastRetirementReason: bucket.retired.at(-1)?.reason ?? null,
      }),
    )
    .toSorted((left, right) => left.form.localeCompare(right.form));
}

export async function buildFinanceContextPack(params: {
  directory: string;
  asOf?: string;
  accountId?: string;
  /** Cycle-level venue (`alpaca`, `moomoo`, `paper`) or a canonical venue. */
  venue?: string;
  moomooMode?: "paper" | "live";
  maxChars?: number;
}): Promise<FinanceContextPack> {
  const asOf = params.asOf ?? new Date().toISOString();
  const venue =
    params.venue === undefined
      ? undefined
      : financeCycleVenueScope(params.venue, params.moomooMode);
  const unavailable: string[] = [];

  const [
    ledger,
    claims,
    outcome,
    rules,
    reconciliations,
    scheduler,
    lesson,
    recentRuns,
    journal,
    thesisContext,
    marketRegimeBrief,
  ] = await Promise.all([
    readFinancePositionLedger(params.directory, { asOf }).catch((error) => {
      unavailable.push(`ledger: ${error instanceof Error ? error.message : String(error)}`);
      return undefined;
    }),
    params.accountId && venue
      ? readFinanceExecutionSafetyClaims({
          stateDir: params.directory,
          accountId: params.accountId,
          venue,
        }).catch((error) => {
          unavailable.push(`claims: ${error instanceof Error ? error.message : String(error)}`);
          return [];
        })
      : Promise.resolve([]),
    readFinanceOutcomeFeedback({
      directory: params.directory,
      asOf,
      venue: venue ?? "paper",
      ...(params.accountId === undefined ? {} : { accountId: params.accountId }),
    }),
    readFinanceStrategyRuleLedger(params.directory, { asOf }).catch((error) => {
      unavailable.push(`strategy_rules: ${error instanceof Error ? error.message : String(error)}`);
      return undefined;
    }),
    readFinanceLatestBrokerReconciliations(params.directory, {
      asOf,
      ...(params.accountId && venue ? { scope: { accountId: params.accountId, venue } } : {}),
    }).catch((error) => {
      unavailable.push(
        `broker_reconciliation: ${error instanceof Error ? error.message : String(error)}`,
      );
      return undefined;
    }),
    Promise.resolve()
      .then(() => readFinanceSchedulerState(params.directory))
      .catch(() => undefined),
    readLesson(params.directory),
    readRecentRuns(params.directory),
    params.accountId && venue
      ? readFinanceTradeJournal(params.directory, {
          asOf,
          limit: 1,
          accountId: params.accountId,
          venue,
        }).catch(() => [])
      : Promise.resolve([]),
    buildFinanceThesisDecisionContext({
      directory: params.directory,
      asOf,
      instruments: [],
    }).catch(() => undefined),
    readFinanceMarketRegimeBriefLatest(params.directory).catch(() => null),
  ]);

  const receipts =
    ledger === undefined
      ? []
      : ledger.receipts.filter(
          (receipt: FinanceExecutionReceipt) =>
            (params.accountId === undefined || receipt.accountId === params.accountId) &&
            (venue === undefined || receipt.venue === venue),
        );
  const projected =
    ledger === undefined
      ? undefined
      : receipts.length === ledger.receipts.length
        ? ledger.ledger
        : projectFinancePositions({ receipts, marks: ledger.marks });
  // Context budget caps the displayed list at 20, but every aggregate below must use
  // the full book: summing the capped list understated gross exposure by 44% on a
  // 46-position account (560,995 reported vs 994,984 actually held).
  const heldPositions = (projected?.positions ?? []).filter(
    (position: FinancePosition) => position.quantity !== 0,
  );
  const positions = heldPositions.slice(0, 20).map((position: FinancePosition) => ({
    instrument: position.instrument,
    quantity: position.quantity,
    averageCost: position.averageCost,
    ...(finite(position.markPrice) === undefined ? {} : { markPrice: position.markPrice }),
    ...(text(position.markPriceAt) === undefined ? {} : { markPriceAt: position.markPriceAt }),
  }));

  const heldByInstrument = new Map(
    (projected?.positions ?? []).map((position: FinancePosition) => [
      position.instrument,
      position,
    ]),
  );
  const lastActions = receipts
    .toSorted((left, right) => Date.parse(right.recordedAt) - Date.parse(left.recordedAt))
    .slice(0, 5)
    .map((receipt) => {
      const held = heldByInstrument.get(receipt.instrument);
      const nowQuantity = held?.quantity ?? 0;
      const mark = finite(held?.markPrice);
      const sinceFraction =
        nowQuantity !== 0 && mark !== undefined && receipt.fill.fillPrice > 0
          ? (mark - receipt.fill.fillPrice) / receipt.fill.fillPrice
          : undefined;
      return {
        at: receipt.recordedAt,
        instrument: receipt.instrument,
        side: receipt.side,
        quantity: receipt.quantity,
        price: receipt.fill.fillPrice,
        nowQuantity,
        ...(sinceFraction === undefined ? {} : { sinceFraction }),
      };
    });

  const reconciliation = reconciliations?.records[0]?.snapshot;
  const protectionRaw = reconciliation?.protection as Record<string, unknown> | undefined;
  const openOrdersRaw = reconciliation?.openOrders;
  const coverage = Array.isArray(protectionRaw?.coverage) ? protectionRaw.coverage : undefined;
  const protection =
    reconciliation === undefined ||
    !Array.isArray(coverage) ||
    text(protectionRaw?.status) === "unavailable"
      ? { status: "unavailable" as const, reason: "no scoped broker protection observation" }
      : {
          status: "observed" as const,
          coveredQuantity: coverage.reduce(
            (sum, item) =>
              sum +
              (typeof item === "object" &&
              item !== null &&
              finite((item as Record<string, unknown>).recognizedStopQuantity) !== undefined
                ? (item as Record<string, number>).recognizedStopQuantity
                : 0),
            0,
          ),
          uncoveredQuantity: coverage.reduce(
            (sum, item) =>
              sum +
              (typeof item === "object" &&
              item !== null &&
              finite((item as Record<string, unknown>).uncoveredQuantity) !== undefined
                ? (item as Record<string, number>).uncoveredQuantity
                : 0),
            0,
          ),
          orderIds: Array.isArray(protectionRaw?.protective)
            ? protectionRaw.protective.flatMap((order) => {
                if (!order || typeof order !== "object") {
                  return [];
                }
                const id = text((order as Record<string, unknown>).id);
                return id === undefined ? [] : [id];
              })
            : [],
        };

  const cashBasis = text(reconciliation?.cashBasis);
  const cashDifference = finite(reconciliation?.cashDifference);
  const reconciliationStatus = text(reconciliation?.status);
  const issues = Array.isArray(reconciliation?.issues) ? reconciliation.issues.map(String) : [];
  const differences = Array.isArray(reconciliation?.differences)
    ? reconciliation.differences.map(String)
    : [];
  const positionDifferences = Array.isArray(reconciliation?.positionDifferences)
    ? reconciliation.positionDifferences
    : [];
  const toleranceRaw = reconciliation?.tolerance;
  const tolerance =
    toleranceRaw !== null && typeof toleranceRaw === "object"
      ? (toleranceRaw as Record<string, unknown>)
      : undefined;
  // A cash-only difference with zero position breaks, no quantity breaks, below the
  // materiality line does not block new exposure: live cash is read from the broker at
  // order time by the execution safety gate. Positions differing or a material break
  // still fall through to `unresolved` / blocking.
  const cashOnlyNonMaterialGap =
    cashBasis === "unresolved" &&
    differences.length === 0 &&
    positionDifferences.length === 0 &&
    reconciliation?.positionsReconciled === true &&
    tolerance !== undefined &&
    tolerance.quantityBreaks === 0 &&
    tolerance.material === false;
  const moneyReconciliation =
    reconciliation === undefined
      ? {
          status: "unavailable" as const,
          blocking: "unknown" as const,
          reason: "no scoped broker reconciliation",
        }
      : reconciliationStatus === "reconciled" && differences.length === 0
        ? {
            status: "reconciled" as const,
            blocking: false as const,
            ...(cashBasis === undefined ? {} : { cashBasis }),
            ...(cashDifference === undefined ? {} : { cashDifference }),
          }
        : cashBasis === "initial_funding_anchor" && differences.length === 0
          ? {
              status: "explained" as const,
              blocking: false as const,
              reason:
                "cash gap is the account's initial funding anchor, not an unexplained mismatch",
              ...(cashDifference === undefined ? {} : { cashDifference }),
            }
          : cashOnlyNonMaterialGap
            ? {
                status: "explained" as const,
                blocking: false as const,
                reason:
                  "positions reconcile exactly; cash-only non-material difference (non-trade cash such as dividends/interest is not in the deal-only bridge; live cash is checked by the safety gate at execution)",
                ...(cashDifference === undefined ? {} : { cashDifference }),
              }
            : {
                status: "unresolved" as const,
                blocking: true as const,
                reason: issues.join(",") || "broker reconciliation unresolved",
                ...(cashDifference === undefined ? {} : { cashDifference }),
                ...(differences.length === 0 ? {} : { differences }),
              };

  const openOrders = Array.isArray(openOrdersRaw)
    ? openOrdersRaw.slice(0, 20).flatMap((order) => {
        if (!order || typeof order !== "object") {
          return [];
        }
        const row = order as Record<string, unknown>;
        const id = text(row.id);
        const instrument = text(row.symbol) ?? text(row.instrument);
        if (id === undefined || instrument === undefined) {
          return [];
        }
        const quantity = finite(row.qty) ?? finite(row.quantity) ?? 0;
        const orderType = text(row.type) ?? text(row.orderType);
        const stopPrice = finite(row.stop_price) ?? finite(row.stopPrice);
        return [
          {
            id,
            instrument,
            side: text(row.side) ?? "unknown",
            quantity,
            ...(orderType === undefined ? {} : { orderType }),
            ...(stopPrice === undefined ? {} : { stopPrice }),
          },
        ];
      })
    : [];

  const unresolvedClaims = claims
    .filter(
      (claim: FinanceExecutionSafetyClaim) =>
        claim.status === "reserved" || claim.status === "unknown",
    )
    .slice(0, 20)
    .map((claim: FinanceExecutionSafetyClaim) => ({
      id: claim.id,
      instrument: claim.instrument,
      status: claim.status,
      at: claim.at,
    }));

  const ruleList = rules?.ledger.rules ?? [];
  let rulePerformance: ReturnType<typeof buildFinanceStrategyRulePerformance> | undefined;
  if (ledger && rules) {
    try {
      // Scope the review to the active account/venue. The allocator consumes the
      // scheduler's digest for the same account; including a retired legacy paper
      // book here would let its old P&L downweight a rule that the active venue
      // never traded. Positions without a matching active-venue receipt are not
      // rule-attributable evidence; they remain visible in the book itself.
      const performancePositions = ledger.ledger.positions.filter((position) =>
        ledger.receipts.some(
          (receipt) =>
            receipt.instrument.trim().toUpperCase() === position.instrument.trim().toUpperCase() &&
            (params.accountId === undefined || receipt.accountId === params.accountId) &&
            (venue === undefined || receipt.venue === venue),
        ),
      );
      rulePerformance = buildFinanceStrategyRulePerformance({
        asOf,
        rules: ruleList,
        receipts: ledger.receipts,
        positions: performancePositions,
        ...(params.accountId === undefined ? {} : { accountId: params.accountId }),
        ...(venue === undefined ? {} : { venue }),
      });
    } catch (error) {
      unavailable.push(
        `rule_performance: ${error instanceof Error ? error.message : String(error)}`,
      );
    }
  }
  const performanceByRule = new Map(
    (rulePerformance?.rules ?? []).map((rule) => [rule.ruleId, rule]),
  );
  const strategyRuleCounts = {
    declared: ruleList.filter((rule: { state?: string }) => rule.state === "declared").length,
    active: ruleList.filter((rule: { state?: string }) => rule.state === "active").length,
    retired: ruleList.filter((rule: { state?: string }) => rule.state === "retired").length,
  };
  // Vacancy is derived from the ledger, not from a separate request file: a form is vacant when
  // every rule declared under it is retired. Retirement is terminal, so the only way back in is a
  // new declaration (different body, new content-derived id), and that proposal has to come from
  // the research layer. Surfacing it here is the whole signal.
  const vacantStrategyForms = deriveVacantStrategyForms(ruleList);
  const activeRules = ruleList
    .filter((rule: { state?: string }) => rule.state === "active")
    .slice(0, 10)
    .map(
      (rule: {
        ruleId: string;
        instruments: readonly string[];
        form?: string;
        emits?: string;
        schedule?: { kind?: string };
        provenance?: Record<string, unknown> | null;
      }) => {
        const invalidationConditions = rule.provenance?.invalidationConditions;
        const performance = performanceByRule.get(rule.ruleId);
        return {
          ruleId: rule.ruleId,
          instruments: rule.instruments,
          ...(rule.form === undefined ? {} : { form: rule.form }),
          ...(rule.emits === undefined ? {} : { emits: rule.emits }),
          ...(rule.schedule?.kind === undefined ? {} : { scheduleKind: rule.schedule.kind }),
          ...(typeof rule.provenance?.origin === "string"
            ? { origin: rule.provenance.origin }
            : {}),
          ...(Array.isArray(invalidationConditions)
            ? { invalidationConditionCount: invalidationConditions.length }
            : {}),
          ...(performance === undefined
            ? {}
            : {
                performance: {
                  sampleSize: performance.sampleSize,
                  realizedPnl: performance.realizedPnl,
                  evidenceStrength: performance.evidenceStrength,
                  suggestedAction: performance.suggestedAction,
                  suggestedWeightMultiplier: performance.suggestedWeightMultiplier,
                },
              }),
        };
      },
    );

  const recent = recentRuns;
  const lastRun = (scheduler as Record<string, unknown> | undefined)?.lastRun as
    | Record<string, unknown>
    | undefined;
  const lastStatus = (scheduler as Record<string, unknown> | undefined)?.lastStatus as
    | Record<string, unknown>
    | undefined;
  const recentRunsWithLast =
    lastRun && typeof lastRun.firedAt === "string"
      ? [
          ...recent,
          {
            mode: text(lastRun.mode) ?? "unknown",
            status: text(lastRun.status) ?? "unknown",
            firedAt: lastRun.firedAt,
            ...(text((lastRun.execution as Record<string, unknown> | undefined)?.outcome) ===
            undefined
              ? {}
              : { outcome: text((lastRun.execution as Record<string, unknown>).outcome)! }),
            ...(text((lastRun.execution as Record<string, unknown> | undefined)?.blockReason) ===
            undefined
              ? {}
              : { blockReason: text((lastRun.execution as Record<string, unknown>).blockReason)! }),
          },
        ].slice(-5)
      : recent;

  const nextActions: string[] = [];
  if (moneyReconciliation.status === "unresolved") {
    nextActions.push(`reconcile money before increasing exposure: ${moneyReconciliation.reason}`);
  }
  // Moomoo paper rejects every native stop order; `requireProtectiveStop: false` is the
  // declared policy there. Reporting "restore protective stop" on that venue would emit a
  // permanently unactionable nextAction on every status read while hiding the real risk
  // boundaries recorded in the intents.
  const protectiveStopsSupported =
    venue === "moomoo:paper"
      ? MOOMOO_SUPPORTS_PROTECTIVE_STOPS.paper
      : venue === "moomoo:live"
        ? MOOMOO_SUPPORTS_PROTECTIVE_STOPS.live
        : true;
  if (
    protectiveStopsSupported &&
    protection.status === "observed" &&
    protection.uncoveredQuantity > 0
  ) {
    nextActions.push(
      `restore protective stop for ${protection.uncoveredQuantity} uncovered shares`,
    );
  }
  if (unresolvedClaims.length > 0) {
    nextActions.push(`resolve ${unresolvedClaims.length} uncertain execution claim(s)`);
  }
  if (outcome.riskMultiplier < 1) {
    nextActions.push(
      `hold risk multiplier ${outcome.riskMultiplier} until a winning close resets it`,
    );
  }
  if (activeRules.length === 0) {
    nextActions.push("no active strategy rule; add an authorized rule before proposing exposure");
  }
  if (lastStatus && Object.values(lastStatus).some((value) => value === "failed")) {
    nextActions.push("last scheduled run failed; inspect the run receipt before the next cycle");
  }

  const equity = finite(reconciliation?.accountEquity) ?? finite(reconciliation?.equity);
  const cash = finite(reconciliation?.accountCash) ?? finite(reconciliation?.cash);
  const account =
    equity !== undefined && cash !== undefined
      ? {
          status: "observed" as const,
          equity,
          cash,
          grossExposure: heldPositions.reduce(
            (sum: number, position: FinancePosition) =>
              sum + Math.abs(position.quantity * (position.markPrice ?? position.averageCost)),
            0,
          ),
          ...(finite(reconciliation?.buyingPower) === undefined
            ? {}
            : { buyingPower: finite(reconciliation?.buyingPower)! }),
        }
      : {
          status: "unavailable" as const,
          reason: "no scoped broker account snapshot",
        };

  return compactFinanceContextPack(
    {
      schemaVersion: FINANCE_CONTEXT_PACK_SCHEMA,
      asOf,
      accountId: params.accountId ?? null,
      venue: venue ?? null,
      boundary: "compressed_state_not_execution_authority" as const,
      executionAuthority: "none" as const,
      account,
      positions,
      lastActions,
      priorThought:
        journal[0] === undefined
          ? null
          : {
              at: journal[0].at,
              instrument: journal[0].instrument,
              side: journal[0].side,
              status: journal[0].status,
              thesis: journal[0].thesis,
            },
      expectations: (thesisContext?.theses ?? []).slice(0, 5).map((thesis) => ({
        instrument: thesis.instrument,
        claim: thesis.claim,
        ...(thesis.expectationGap?.variantView === null ||
        thesis.expectationGap?.variantView === undefined
          ? {}
          : { variantView: thesis.expectationGap.variantView }),
        ...(thesis.expectationGap?.invalidation === null ||
        thesis.expectationGap?.invalidation === undefined
          ? {}
          : { invalidation: thesis.expectationGap.invalidation }),
        ...(thesis.applicability === undefined
          ? {}
          : {
              horizon: thesis.applicability.horizon,
              validUntil: thesis.applicability.validUntil,
            }),
      })),
      protection,
      openOrders,
      unresolvedClaims,
      outcome,
      activeRules,
      strategyRuleCounts,
      vacantStrategyForms,
      ...(rulePerformance === undefined
        ? {}
        : {
            rulePerformance: {
              unattributedRealizedPnl: rulePerformance.unattributedRealizedPnl,
              note: rulePerformance.note,
            },
          }),
      ...(marketRegimeBrief === null
        ? {}
        : {
            marketRegimeBrief: {
              asOf: marketRegimeBrief.asOf,
              text: truncate(marketRegimeBrief.text, 1_600),
              breadth: marketRegimeBrief.breadth,
              dataQuality: marketRegimeBrief.dataQuality,
            },
          }),
      recentRuns: recentRunsWithLast,
      lesson,
      moneyReconciliation,
      nextActions,
      unavailable,
    },
    params.maxChars ?? 8_000,
  );
}
