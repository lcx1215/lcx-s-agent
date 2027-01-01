/**
 * Run-outcome classifier for a finance cycle.
 *
 * What this is NOT: an order gate. Per-order admission is owned by
 * `withFinanceExecutionSafety`, which decides from facts about that order (fresh account
 * and quote, owned quantity, funding, budget, reconciliation scope). This module only
 * classifies the messages a run already produced, so the run can be reported as
 * successful, degraded or unsuccessful instead of being collapsed into a single failure.
 *
 * The distinction matters because the two used to share a name: a field called
 * `blocksAllOrders` suggested a second safety layer that never existed, and a reader could
 * believe orders were stopped by it. Nothing here stops an order. If an order must be
 * refused, the refusal belongs in the gate, next to the fact that causes it.
 *
 * A money/position mismatch is the one class that makes the whole run unsuccessful: the
 * system cannot prove what it owns or owes, so the day should not be recorded as traded.
 */
export type FinanceFailureKind =
  | "money_mismatch"
  | "quote_unavailable"
  | "mark_bar_inconsistent"
  | "provider_payment_required"
  | "research_unavailable"
  | "source_unavailable"
  | "model_unavailable"
  | "tool_unavailable"
  | "auxiliary_unavailable"
  | "unknown";

export type FinanceFailureClassification = Readonly<{
  kind: FinanceFailureKind;
  /** The run outcome: a money mismatch means the cycle is not a successful trading day. */
  runBlocking: boolean;
  /** Recorded and carried forward; the run may still complete. */
  degraded: boolean;
}>;

const MONEY_PATTERNS: readonly RegExp[] = [
  /cash[_ ]?difference/i,
  /broker[_ ]?reconciliation/i,
  /account[_ ]?snapshot/i,
  /account.*mismatch/i,
  /position ledger unreadable/i,
  /unknown holdings/i,
  /positions? (?:left |are )?unreconciled/i,
  /(?:open-)?position ledger (?:unavailable|unreadable)/i,
  /history.*unreconciled/i,
  /funding/i,
  /buying power/i,
  /insufficient (?:cash|funds|buying power)/i,
  /drawdown/i,
  /authorized_drawdown_halt/i,
  /execution_recovery_incomplete/i,
  /protection.*(?:incomplete|gap|missing)/i,
  /reserved.*inventory/i,
  /short.*position/i,
];

const QUOTE_PATTERNS: readonly RegExp[] = [
  /quote.*(?:stale|future|missing|unavailable|no usable)/i,
  /stale quote/i,
  /reference price/i,
  /quote_binding_missing/i,
];

/**
 * A position mark and the newest EOD bar describe different observations. Execution must
 * wait for a same-source refresh, so this degrades the run -- but it is not a money
 * mismatch or a failed read, and classifying it as `unknown` hid the real reason every
 * cycle carried a stale-mark book (2026-12-27: 7 symbols in the deployed dry run).
 */
const MARK_BAR_PATTERNS: readonly RegExp[] = [
  /latest position mark .* does not match latest EOD bar close/i,
];

/**
 * A provider payment refusal (HTTP 402 or the local 15-minute payment cooldown derived from
 * it) is an external funding blocker, not a transient model failure and not a broker money
 * mismatch. Both `model adapter provider_payment_required` and
 * `model routing failed: provider_payment_required` used to land in different classes
 * (`unknown` vs `model_unavailable`), hiding the one action that unblocks the run.
 * Deliberately narrow: a quoted `402` in market content is not payment evidence.
 */
const PAYMENT_PATTERNS: readonly RegExp[] = [
  /provider_payment_required/i,
  /payment[ _-]?required/i,
  /insufficient[ _-](?:balance|credits)/i,
  /provider payment cooldown/i,
];

const RESEARCH_PATTERNS: readonly RegExp[] = [
  /research_plan_not_accepted/i,
  /research.*(?:gate|quality|committee|abstention|unavailable)/i,
  /needs_review/i,
];

const SOURCE_PATTERNS: readonly RegExp[] = [
  /source.*(?:unavailable|degraded|heartbeat|failed)/i,
  /data gateway/i,
  /bars? (?:missing|unavailable)/i,
];

const MODEL_PATTERNS: readonly RegExp[] = [
  /model.*(?:timeout|unavailable|failed|truncated)/i,
  /provider.*(?:timeout|unavailable|failed)/i,
  /completion.*failed/i,
];

const TOOL_PATTERNS: readonly RegExp[] = [
  /tool.*(?:failed|unavailable|error)/i,
  /module.*execution.*failed/i,
];

const AUXILIARY_PATTERNS: readonly RegExp[] = [
  /calendar.*(?:unavailable|unverified)/i,
  /source heartbeat/i,
  /mark.*(?:unavailable|failed)/i,
  /reflection.*(?:unavailable|failed)/i,
  /tuning.*(?:unavailable|failed)/i,
];

/**
 * Facts about the price series, not failed reads. A split adjustment is recorded in the
 * cycle's `dataIssues` so the signal is honest about which series it used, but it is not a
 * degradation: treating it as one made every cycle holding a split-adjusted instrument
 * report `degraded`, which removed the signal from that flag (2026-12-04: all ten
 * dataIssues were split notes and the day still reported degraded=true).
 */
const DATA_NOTE_PATTERNS: readonly RegExp[] = [/split-adjusted for signal/i];

/**
 * Continuous exposure scaling is an operating fact, not an unresolved money state.
 *
 * The cycle records `drawdown 1.16% of peak: order ceilings scaled to 94%` in `dataIssues`
 * so the size of every order is traceable. `/drawdown/i` classified that note as a money
 * mismatch, so on 2026-12-08 a run that placed four fills also reported `ok:false`,
 * `blocked:true`, `kind:"money_mismatch"` — the productive run was recorded as an
 * unsuccessful trading day. The class that must block is the halt itself
 * (`authorized_drawdown_halt`, its own pattern below); a scaling note is the opposite,
 * it is what keeps the book trading small instead of stopping.
 */
const SCALING_NOTE_PATTERNS: readonly RegExp[] = [/order ceilings scaled to \d+%/i];

function messageOf(value: unknown): string {
  if (typeof value === "string") {
    return value;
  }
  if (value instanceof Error) {
    return `${value.name}: ${value.message}`;
  }
  if (value && typeof value === "object" && "message" in value) {
    return String(((value as { message?: unknown }).message as string | number | undefined) ?? "");
  }
  return String(value);
}

export function classifyFinanceFailure(value: unknown): FinanceFailureClassification {
  const message = messageOf(value).trim();
  if (SCALING_NOTE_PATTERNS.some((pattern) => pattern.test(message))) {
    // Carried in dataIssues so the order size is traceable; the ceiling moved, nothing
    // about ownership or funding is unresolved.
    return Object.freeze({ kind: "unknown", runBlocking: false, degraded: false });
  }
  if (MONEY_PATTERNS.some((pattern) => pattern.test(message))) {
    return Object.freeze({ kind: "money_mismatch", runBlocking: true, degraded: false });
  }
  if (QUOTE_PATTERNS.some((pattern) => pattern.test(message))) {
    // A stale quote is a fact about one order; the cycle skips that instrument and
    // continues. It does not make the day an unsuccessful trading day.
    return Object.freeze({ kind: "quote_unavailable", runBlocking: false, degraded: true });
  }
  if (MARK_BAR_PATTERNS.some((pattern) => pattern.test(message))) {
    return Object.freeze({ kind: "mark_bar_inconsistent", runBlocking: false, degraded: true });
  }
  if (PAYMENT_PATTERNS.some((pattern) => pattern.test(message))) {
    return Object.freeze({ kind: "provider_payment_required", runBlocking: false, degraded: true });
  }
  if (RESEARCH_PATTERNS.some((pattern) => pattern.test(message))) {
    return Object.freeze({ kind: "research_unavailable", runBlocking: false, degraded: true });
  }
  if (SOURCE_PATTERNS.some((pattern) => pattern.test(message))) {
    return Object.freeze({ kind: "source_unavailable", runBlocking: false, degraded: true });
  }
  if (MODEL_PATTERNS.some((pattern) => pattern.test(message))) {
    return Object.freeze({ kind: "model_unavailable", runBlocking: false, degraded: true });
  }
  if (TOOL_PATTERNS.some((pattern) => pattern.test(message))) {
    return Object.freeze({ kind: "tool_unavailable", runBlocking: false, degraded: true });
  }
  if (AUXILIARY_PATTERNS.some((pattern) => pattern.test(message))) {
    return Object.freeze({ kind: "auxiliary_unavailable", runBlocking: false, degraded: true });
  }
  if (DATA_NOTE_PATTERNS.some((pattern) => pattern.test(message))) {
    // Recorded in `dataIssues` for honesty about the series, but not a degradation.
    return Object.freeze({ kind: "unknown", runBlocking: false, degraded: false });
  }
  return Object.freeze({ kind: "unknown", runBlocking: false, degraded: true });
}

export function isFinanceMoneyMismatch(value: unknown): boolean {
  return classifyFinanceFailure(value).kind === "money_mismatch";
}

export function summarizeFinanceFailures(values: readonly unknown[]): Readonly<{
  kind: FinanceFailureKind;
  runBlocking: boolean;
  degraded: boolean;
  /** The messages that made the run unsuccessful; empty when it was not. */
  blocking: readonly string[];
  degradedKinds: readonly FinanceFailureKind[];
}> {
  const classifications = values.map(classifyFinanceFailure);
  const blocking = values
    .map((value, index) => ({ value, classification: classifications[index] }))
    .filter(({ classification }) => classification.runBlocking)
    .map(({ value }) => messageOf(value));
  const degradedKinds = [
    ...new Set(
      classifications
        .filter((classification) => classification.degraded)
        .map((classification) => classification.kind),
    ),
  ];
  const runBlocking = classifications.some((classification) => classification.runBlocking);
  return Object.freeze({
    kind: runBlocking ? "money_mismatch" : (degradedKinds[0] ?? "unknown"),
    runBlocking,
    degraded: degradedKinds.length > 0,
    blocking: Object.freeze(blocking),
    degradedKinds: Object.freeze(degradedKinds),
  });
}
