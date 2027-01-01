/**
 * COHERENCE GATE: see ops/architecture/SYSTEM-COHERENCE-CONTRACT.md. A missing bar
 * or a `no_closed_session_bar` can be an intentional session boundary or a dead data
 * source — verify with a live read before changing the gate. The bar source is
 * injected via `options.sync` (moomoo in production); the Alpaca default is legacy.
 */
import {
  AlpacaIntradayBarsUnavailableError,
  syncAlpacaIntradayBars,
} from "./finance-alpaca-intraday.js";
import {
  financeAlpacaMarketSessionIssue,
  type FinanceAlpacaMarketSession,
  type FinanceAlpacaMarketSessionResolver,
} from "./finance-alpaca-market-calendar.js";
import { caseflowFingerprint } from "./finance-caseflow.js";
import {
  financeEtClock,
  financeUsEquityLocalTimeInstant,
  FINANCE_TRADING_WEEKDAYS,
  type FinanceEtClock,
} from "./finance-cycle-schedule.js";
import { hasEarningsWithin, readFinanceEarningsCalendar } from "./finance-earnings-calendar.js";
import { readFinanceExecutionSafetyClaims } from "./finance-execution-safety.js";
import {
  appendFinanceIntradayDecision,
  readFinanceIntradayDecisions,
  readFinanceIntradayOutcome,
} from "./finance-intraday-control-ledger.js";
import { readFinanceIntradayLedger } from "./finance-intraday-ledger.js";
import {
  FINANCE_INTRADAY_RULE_FORMS,
  financeIntradayPreCloseExitBarMinute,
  financeIntradayBoundSignalId,
  resolveFinanceIntradayActiveRuleContract,
  type FinanceIntradayActiveRuleContract,
  type FinanceIntradayMonitorScope,
} from "./finance-intraday-paper.js";
import {
  readFinanceIntradayOwnedPositions,
  receiptsForIntradayStrategy,
} from "./finance-intraday-position.js";
import { evaluateFinanceIntradaySignal } from "./finance-intraday-signal.js";
import { MoomooIntradayBarsUnavailableError } from "./finance-moomoo-intraday.js";
import { readFinanceResearchPortfolioPlan } from "./finance-portfolio-composition.js";
import { readFinancePositionRecords } from "./finance-position-ledger.js";
import { readFinanceResearchEquityUniverseSnapshot } from "./finance-research-runner.js";
import { readFinanceStrategyRuleLedger } from "./finance-strategy-rule-ledger.js";
import { TwelveDataIntradayBarsUnavailableError } from "./finance-twelvedata-intraday.js";
import {
  normalizeUsEquityProtectionPrices,
  type UsEquityPriceNormalizationProvenance,
} from "./finance-us-equity-price-normalization.js";

function decisionForOpenIntradayPosition(params: {
  decisions: Awaited<ReturnType<typeof readFinanceIntradayDecisions>>;
  openLots: Awaited<ReturnType<typeof readFinanceIntradayOwnedPositions>>["openLots"];
  shortLots: Awaited<ReturnType<typeof readFinanceIntradayOwnedPositions>>["shortLots"];
  instrument: string;
  quantity: number;
}) {
  const byIntent = new Map<string, { intentId: string; quantity: number }>();
  // A long position is attributed through its opening buys, a short through its opening
  // sells. Comparing the wrong side would attribute another strategy's inventory.
  const lots = params.quantity >= 0 ? params.openLots : params.shortLots;
  for (const lot of lots) {
    if (lot.instrument !== params.instrument || lot.quantity <= 1e-6) {
      continue;
    }
    const current = byIntent.get(lot.intentId) ?? { intentId: lot.intentId, quantity: 0 };
    current.quantity += lot.quantity;
    byIntent.set(lot.intentId, current);
  }
  const openLots = [...byIntent.values()];
  if (
    openLots.length !== 1 ||
    Math.abs(openLots[0].quantity - Math.abs(params.quantity)) > 1e-6 ||
    !openLots[0].intentId.startsWith("intent:")
  ) {
    return null;
  }
  const signalId = openLots[0].intentId.slice("intent:".length);
  return params.decisions.find((record) => record.input.signalId === signalId) ?? null;
}

/** A user-retired intent stays retired; it is never a fill, cancellation or replay.
 * Only a new bar may produce a different decision, under the ordinary execution gates.
 */
async function priorExitWasExplicitlyRetired(
  options: FinanceIntradayMonitorOptions,
  decision: Awaited<ReturnType<typeof readFinanceIntradayDecisions>>[number],
  now: Date,
  side: "buy" | "sell",
): Promise<boolean> {
  if (!options.accountId?.trim()) {
    return false;
  }
  try {
    const venue = options.venue ?? "alpaca:paper";
    const claims = await readFinanceExecutionSafetyClaims({
      stateDir: options.directory,
      accountId: options.accountId,
      venue,
      signal: options.signal,
    });
    return claims.some(
      (claim) =>
        claim.status === "operator_retired" &&
        claim.operatorRetirement?.authorizedBy === "user" &&
        Date.parse(claim.operatorRetirement.retiredAt) <= now.getTime() &&
        claim.binding !== undefined &&
        claim.binding.accountId === options.accountId &&
        claim.binding.venue === venue &&
        claim.instrument === decision.input.instrument &&
        claim.binding.intent.instrument === decision.input.instrument &&
        claim.binding.intent.side === side &&
        claim.binding.intent.intentId === `intent:${decision.input.signalId}` &&
        claim.binding.intent.decisionRef?.source === "intraday_signal" &&
        claim.binding.intent.decisionRef.id === decision.input.signalId,
    );
  } catch {
    options.signal?.throwIfAborted();
    return false;
  }
}

export type FinanceIntradayMonitorOptions = Readonly<{
  directory: string;
  accountId?: string;
  /**
   * Venue whose intraday inventory this tick owns (`moomoo:paper`, `alpaca:paper`, ...).
   * Defaults to the historical `alpaca:paper`; a moomoo tick that omits it cannot see its
   * own positions, so no stop/target/pre-close exit can fire for them.
   */
  venue?: string;
  exitOnly?: boolean;
  instrument: string;
  intervalSeconds: 60 | 300 | 900;
  feed: "iex" | "sip";
  openingRangeBars: number;
  rewardRisk: number;
  /** The single declared rule this tick may act for. */
  strategyContract?: FinanceIntradayActiveRuleContract;
  /**
   * Every active intraday rule to evaluate. One instrument may be covered by a long and a
   * short rule; only one actionable entry may be recorded per tick.
   */
  strategyContracts?: readonly FinanceIntradayActiveRuleContract[];
  scope?: FinanceIntradayMonitorScope;
  /** Enable the deterministic MUSE position-sigma radar alongside opening-range signals. */
  muse?: boolean;
  now?: Date;
  signal?: AbortSignal;
  sync?: typeof syncAlpacaIntradayBars;
  resolveMarketSession?: FinanceAlpacaMarketSessionResolver;
}>;

const REGULAR_SESSION_OPEN_MINUTE = 9 * 60 + 30;
const REGULAR_SESSION_CLOSE_MINUTE = 16 * 60;

/**
 * Derive the regular cash session from the ET clock. Used only when the calendar
 * lookup fails: an early close is then discovered later, which costs extra
 * scanning rather than a missed session. Stopping the monitor because one lookup
 * failed turns a partial outage into a total one.
 */
function degradedRegularSession(clock: FinanceEtClock, now: Date): FinanceAlpacaMarketSession {
  const at = (minute: number) =>
    new Date(now.getTime() + (minute - clock.minutes) * 60_000).toISOString();
  return Object.freeze({
    date: clock.date,
    openAt: at(REGULAR_SESSION_OPEN_MINUTE),
    closeAt: at(REGULAR_SESSION_CLOSE_MINUTE),
    openMinute: REGULAR_SESSION_OPEN_MINUTE,
    closeMinute: REGULAR_SESSION_CLOSE_MINUTE,
    observedAt: now.toISOString(),
    calendarRef: `degraded:regular_cash_session:${clock.date}`,
    sourceUrlOrArtifact: "derived:regular_cash_session",
  });
}

/** Resolve the existing cash-session gate before constructing expensive stock targets. */
export async function resolveFinanceIntradayCashSession(
  options: Pick<FinanceIntradayMonitorOptions, "now" | "signal" | "resolveMarketSession">,
) {
  let now = options.now ?? new Date();
  let clock = financeEtClock(now);
  if (!FINANCE_TRADING_WEEKDAYS.includes(clock.weekday)) {
    return Object.freeze({ status: "outside_cash_session" as const, clock });
  }
  if (!options.resolveMarketSession) {
    return Object.freeze({ status: "blocked_missing_market_calendar" as const, clock });
  }
  let marketSession: FinanceAlpacaMarketSession | null;
  let degradedCalendar = false;
  try {
    marketSession = await options.resolveMarketSession(clock.date, options.signal);
  } catch {
    // A calendar lookup is auxiliary evidence, not the session itself.
    marketSession = degradedRegularSession(clock, new Date());
    degradedCalendar = true;
  }
  if (options.now === undefined) {
    now = new Date();
    clock = financeEtClock(now);
    if (!FINANCE_TRADING_WEEKDAYS.includes(clock.weekday)) {
      return Object.freeze({ status: "outside_cash_session" as const, clock });
    }
  }
  if (!marketSession) {
    return Object.freeze({ status: "market_closed" as const, clock });
  }
  const marketOpenAt = Date.parse(marketSession.openAt);
  const marketCloseAt = Date.parse(marketSession.closeAt);
  if (!degradedCalendar) {
    const marketSessionIssue = financeAlpacaMarketSessionIssue(marketSession, {
      asOf: now.toISOString(),
      maxObservedAgeMs: 5 * 60_000,
    });
    if (marketSession.date !== clock.date || marketSessionIssue !== null) {
      return Object.freeze({ status: "blocked_invalid_market_calendar" as const, clock });
    }
  }
  if (now.getTime() < marketOpenAt || now.getTime() >= marketCloseAt) {
    return Object.freeze({ status: "outside_cash_session" as const, clock });
  }
  return Object.freeze({ status: "cash_session_open" as const, now, clock, marketSession });
}

/** The passed contract is a snapshot; every executable field must still match the ledger. */
function financeIntradayContractMatches(
  left: FinanceIntradayActiveRuleContract,
  right: FinanceIntradayActiveRuleContract,
): boolean {
  return (
    left.ruleId === right.ruleId &&
    left.formVersion === right.formVersion &&
    left.direction === right.direction &&
    left.preCloseExitEnabled === right.preCloseExitEnabled &&
    left.declarationRef === right.declarationRef &&
    left.activationRef === right.activationRef &&
    JSON.stringify([...left.instruments].toSorted()) ===
      JSON.stringify([...right.instruments].toSorted()) &&
    left.openingRangeBars === right.openingRangeBars &&
    left.rewardRisk === right.rewardRisk &&
    left.intervalSeconds === right.intervalSeconds &&
    left.feed === right.feed &&
    left.paperUniverseScope === right.paperUniverseScope &&
    left.eligibility.status === right.eligibility.status &&
    left.eligibility.automatedPaperPlacementAllowed ===
      right.eligibility.automatedPaperPlacementAllowed
  );
}

export async function runFinanceIntradayMonitorTick(options: FinanceIntradayMonitorOptions) {
  const session = await resolveFinanceIntradayCashSession(options);
  if (session.status !== "cash_session_open") {
    return session;
  }
  const { now, clock, marketSession } = session;
  const marketOpenAt = Date.parse(marketSession.openAt);
  const marketCloseAt = Date.parse(marketSession.closeAt);
  const requestedContracts =
    options.strategyContracts ?? (options.strategyContract ? [options.strategyContract] : []);
  if (requestedContracts.length === 0 || !options.scope) {
    return Object.freeze({ status: "blocked_missing_strategy_binding" as const, clock });
  }
  const instrument = options.instrument.trim().toUpperCase();
  // The venue whose intraday inventory this tick owns. Defaults to the historical
  // alpaca:paper; a moomoo tick must name its venue or it cannot see its own positions
  // (readFinanceIntradayOwnedPositions filters receipts by venue, default alpaca:paper).
  const venue = options.venue ?? "alpaca:paper";
  const strategyRead = await readFinanceStrategyRuleLedger(options.directory);
  const requestedIds = new Set(requestedContracts.map((contract) => contract.ruleId));
  const matchingRules = strategyRead.ledger.rules.filter(
    (rule) =>
      FINANCE_INTRADAY_RULE_FORMS.includes(
        rule.form as (typeof FINANCE_INTRADAY_RULE_FORMS)[number],
      ) &&
      requestedIds.has(rule.ruleId) &&
      (options.exitOnly
        ? rule.state === "active" || rule.state === "retired"
        : rule.state === "active"),
  );
  if (matchingRules.length !== requestedContracts.length) {
    return Object.freeze({
      status: "blocked_active_strategy_missing_or_ambiguous" as const,
      clock,
    });
  }
  let activeContracts: readonly FinanceIntradayActiveRuleContract[];
  try {
    activeContracts = Object.freeze(
      matchingRules.map((rule) =>
        resolveFinanceIntradayActiveRuleContract(rule, {
          allowRetiredExit: options.exitOnly,
        }),
      ),
    );
  } catch {
    return Object.freeze({ status: "blocked_incompatible_active_strategy" as const, clock });
  }
  if (
    activeContracts.length !== requestedContracts.length ||
    !requestedContracts.every((requested) =>
      activeContracts.some((active) => financeIntradayContractMatches(requested, active)),
    )
  ) {
    return Object.freeze({
      status: "blocked_stale_or_incompatible_strategy_contract" as const,
      clock,
    });
  }
  // This tick reads one bar interval and feed; rules that disagree cannot share it.
  if (
    activeContracts.some(
      (contract) =>
        contract.intervalSeconds !== options.intervalSeconds || contract.feed !== options.feed,
    )
  ) {
    return Object.freeze({ status: "blocked_incompatible_active_strategy" as const, clock });
  }
  const dynamicContract = activeContracts.some(
    (contract) => contract.paperUniverseScope === "fresh_us_equity_selection_v1",
  );
  if (
    options.scope.kind === "strategy_universe" &&
    !activeContracts.some((contract) => contract.instruments.includes(instrument))
  ) {
    return Object.freeze({ status: "blocked_outside_strategy_universe" as const, clock });
  }
  if (
    options.scope.kind === "system_universe" &&
    (!/^[a-f0-9]{64}$/u.test(options.scope.universeSnapshotRef ?? "") ||
      (!options.scope.selectedInstruments?.includes(instrument) &&
        !(options.exitOnly && dynamicContract)))
  ) {
    return Object.freeze({ status: "blocked_invalid_system_universe_snapshot" as const, clock });
  }
  if (options.scope.kind === "system_universe") {
    try {
      const snapshot = readFinanceResearchEquityUniverseSnapshot(
        options.directory,
        now.toISOString(),
      );
      if (
        caseflowFingerprint(snapshot) !== options.scope.universeSnapshotRef ||
        JSON.stringify(snapshot.selected) !== JSON.stringify(options.scope.selectedInstruments) ||
        (!snapshot.selected.includes(instrument) && !(options.exitOnly && dynamicContract))
      ) {
        return Object.freeze({
          status: "blocked_invalid_system_universe_snapshot" as const,
          clock,
        });
      }
    } catch {
      return Object.freeze({
        status: "blocked_invalid_system_universe_snapshot" as const,
        clock,
      });
    }
  }
  if (
    options.scope.kind === "explicit_diagnostic" &&
    options.scope.universeSnapshotRef !== undefined
  ) {
    return Object.freeze({ status: "blocked_invalid_monitor_scope" as const, clock });
  }
  if (
    options.scope.kind === "managed_position_exit" &&
    (!options.exitOnly || !dynamicContract || !options.accountId?.trim())
  ) {
    return Object.freeze({ status: "blocked_invalid_monitor_scope" as const, clock });
  }
  if (
    dynamicContract &&
    options.scope.kind !== "system_universe" &&
    options.scope.kind !== "managed_position_exit"
  ) {
    return Object.freeze({ status: "blocked_invalid_monitor_scope" as const, clock });
  }
  const sync = options.sync ?? syncAlpacaIntradayBars;
  // Resume at the first missing session bar, not a rolling twelve-hour replay.
  // Feed-scoped reads prevent a previous feed from satisfying this feed's coverage.
  const priorBars = await readFinanceIntradayLedger(options.directory, {
    instrument,
    feed: options.feed,
  });
  const intervalMs = options.intervalSeconds * 1_000;
  const starts = new Set(
    priorBars.bars
      .filter((bar) => bar.intervalSeconds === options.intervalSeconds)
      .map((bar) => Date.parse(bar.startAt)),
  );
  let syncStart = marketOpenAt;
  while (syncStart + intervalMs <= now.getTime() && starts.has(syncStart)) {
    syncStart += intervalMs;
  }
  let syncReceipt:
    | Awaited<ReturnType<typeof syncAlpacaIntradayBars>>
    | MoomooIntradayBarsUnavailableError["observation"]
    | TwelveDataIntradayBarsUnavailableError["observation"]
    | null;
  try {
    syncReceipt =
      syncStart + intervalMs > now.getTime()
        ? null
        : await sync({
            directory: options.directory,
            instrument,
            start: new Date(syncStart).toISOString(),
            end: now.toISOString(),
            intervalSeconds: options.intervalSeconds,
            feed: options.feed,
            now: () => now,
            signal: options.signal,
          });
  } catch (error) {
    options.signal?.throwIfAborted();
    // Both venue adapters signal "no usable fresh bars" with their own typed error.
    // Recognising both keeps a venue data outage (including a broker history-kline
    // quota refusal) a clean degradation instead of an uncaught tick crash.
    if (
      !(
        error instanceof AlpacaIntradayBarsUnavailableError ||
        error instanceof MoomooIntradayBarsUnavailableError ||
        error instanceof TwelveDataIntradayBarsUnavailableError
      )
    ) {
      throw error;
    }
    // Stop this tick even if cached bars exist. An empty fresh read cannot admit
    // a decision from old prices; the original unavailable status carries its scope.
    return Object.freeze({
      status: "no_closed_session_bar" as const,
      clock,
      syncReceipt: error.observation,
      datasetHeadRef: priorBars.headRef,
    });
  }
  const intraday = await readFinanceIntradayLedger(options.directory, {
    instrument,
    feed: options.feed,
  });
  if (!intraday.headRef) {
    return Object.freeze({ status: "no_intraday_head" as const, clock, syncReceipt });
  }
  const sessionBars = intraday.bars.filter((bar) => {
    const barStartAt = Date.parse(bar.startAt);
    return (
      financeEtClock(new Date(bar.startAt)).date === clock.date &&
      barStartAt >= marketOpenAt &&
      barStartAt < marketCloseAt &&
      bar.intervalSeconds === options.intervalSeconds &&
      Date.parse(bar.endAt) <= now.getTime()
    );
  });
  if (sessionBars.length === 0) {
    return Object.freeze({ status: "no_closed_session_bar" as const, clock, syncReceipt });
  }

  const dynamicSystemEntry =
    options.scope.kind === "system_universe" &&
    options.scope.selectedInstruments?.includes(instrument) === true;
  const managedDynamicExit = options.exitOnly && options.scope.kind === "managed_position_exit";
  // A long and a short rule may both cover this instrument. Only contracts that can
  // actually act here take part; static rules stay inside their declared universe.
  const applicableContracts = activeContracts.filter(
    (contract) =>
      contract.instruments.includes(instrument) ||
      (contract.paperUniverseScope === "fresh_us_equity_selection_v1" &&
        (dynamicSystemEntry || managedDynamicExit)),
  );
  if (applicableContracts.length === 0) {
    const observed = activeContracts[0];
    return Object.freeze({
      status: "research_only" as const,
      clock,
      syncReceipt,
      signal: evaluateFinanceIntradaySignal({
        bars: sessionBars,
        openingRangeBars: observed.openingRangeBars,
        rewardRisk: observed.rewardRisk,
        direction: observed.direction,
        muse: options.muse,
        ...(observed.preCloseExitEnabled ? { marketOpenAt: marketSession.openAt } : {}),
      }),
      datasetHeadRef: intraday.headRef,
      executionAuthority: "none" as const,
    });
  }
  const positionRecords = await readFinancePositionRecords(options.directory);
  const intradayBook = await readFinanceIntradayOwnedPositions({
    directory: options.directory,
    accountId: options.accountId,
    venue,
    instrument,
    receipts: positionRecords.receipts,
  });
  const position = intradayBook.positions.find(
    (item) => item.instrument === instrument && item.quantity !== 0,
  );
  if (options.exitOnly && (!options.accountId || !position)) {
    return Object.freeze({ status: "exit_only_no_owned_position" as const, clock, syncReceipt });
  }
  const decisions = await readFinanceIntradayDecisions(options.directory, { instrument });
  const sessionDecisions = decisions.filter((record) => record.input.sessionDate === clock.date);
  const sessionBuys = sessionDecisions.filter((record) => record.input.action === "buy");
  const sessionSells = sessionDecisions.filter((record) => record.input.action === "sell");
  const latestBar = sessionBars.at(-1)!;
  let entryDecision: (typeof decisions)[number] | null = null;
  /** The contract that owns the open position, and therefore authorizes its exit. */
  let owningContract: FinanceIntradayActiveRuleContract | undefined;
  let managedExitProof:
    | {
        accountId: string;
        entryDecisionRef: string;
        entryReceiptId: string;
        positionQuantity: number;
      }
    | undefined;

  if (position) {
    const strategyReceipts = receiptsForIntradayStrategy(
      positionRecords.receipts,
      options.accountId,
      venue,
    );
    entryDecision = decisionForOpenIntradayPosition({
      decisions,
      openLots: intradayBook.openLots,
      shortLots: intradayBook.shortLots,
      instrument,
      quantity: position.quantity,
    });
    owningContract = entryDecision
      ? activeContracts.find(
          (contract) =>
            contract.ruleId === entryDecision!.input.strategyRule &&
            contract.declarationRef === entryDecision!.input.strategyBinding?.declarationRef &&
            contract.activationRef === entryDecision!.input.strategyBinding?.activationRef,
        )
      : undefined;
    if (managedDynamicExit && entryDecision && owningContract && options.accountId?.trim()) {
      const entryReceipt = strategyReceipts.find(
        (receipt) =>
          receipt.accountId === options.accountId &&
          receipt.venue === venue &&
          receipt.instrument === instrument &&
          receipt.intentId === `intent:${entryDecision!.input.signalId}` &&
          receipt.side === entryDecision!.input.action &&
          receipt.fill.filledQuantity > 0 &&
          receipt.fill.terminalOrderIdentity?.terminal === true &&
          Boolean(receipt.fill.terminalOrderIdentity.orderId.trim()),
      );
      if (
        entryReceipt &&
        owningContract.paperUniverseScope === "fresh_us_equity_selection_v1" &&
        entryDecision.input.strategyBinding?.scope === "system_universe"
      ) {
        managedExitProof = {
          accountId: options.accountId,
          entryDecisionRef: entryDecision.ref,
          entryReceiptId: entryReceipt.receiptId,
          positionQuantity: position.quantity,
        };
      }
    }
    if (
      !entryDecision ||
      !owningContract ||
      !entryDecision.input.stopPrice ||
      !entryDecision.input.targetPrice ||
      !entryDecision.input.strategyBinding ||
      entryDecision.input.strategyBinding.parameters.intervalSeconds !== options.intervalSeconds
    ) {
      return Object.freeze({
        status: "blocked_position_without_strategy_state" as const,
        clock,
        syncReceipt,
      });
    }
    if (managedDynamicExit && !managedExitProof) {
      return Object.freeze({
        status: "blocked_position_without_strategy_state" as const,
        clock,
        syncReceipt,
      });
    }
    // A long is retired by selling, a short by buying it back. Only the exit side counts;
    // a new opening decision in the same direction is not a pending exit.
    const exitAction = position.quantity > 0 ? ("sell" as const) : ("buy" as const);
    const priorExit = decisions
      .filter(
        (record) =>
          record.sequence > entryDecision!.sequence &&
          record.input.action === exitAction &&
          record.input.positionEffect !== "open",
      )
      .at(-1);
    if (priorExit) {
      const outcome = await readFinanceIntradayOutcome(options.directory, priorExit.input.signalId);
      const recoveredExitReceipt =
        typeof options.accountId === "string" && options.accountId.trim()
          ? strategyReceipts.find(
              (receipt) =>
                receipt.accountId === options.accountId &&
                receipt.venue === venue &&
                receipt.instrument === priorExit.input.instrument &&
                receipt.intentId === `intent:${priorExit.input.signalId}` &&
                receipt.side === exitAction &&
                receipt.fill.filledQuantity > 0 &&
                receipt.fill.filledQuantity <= receipt.quantity &&
                receipt.fill.terminalOrderIdentity?.terminal === true &&
                Boolean(receipt.fill.terminalOrderIdentity.orderId.trim()),
            )
          : undefined;
      const completedPartialExit =
        recoveredExitReceipt !== undefined &&
        (outcome?.status === "uncertain" ||
          (outcome?.status === "placed" && recoveredExitReceipt.receiptId === outcome.receiptId));
      const explicitlyRetiredExit =
        outcome?.status === "uncertain" &&
        (await priorExitWasExplicitlyRetired(options, priorExit, now, exitAction));
      if (
        !outcome ||
        (outcome.status !== "refused" && !completedPartialExit && !explicitlyRetiredExit)
      ) {
        return Object.freeze({
          status: outcome
            ? exitAction === "sell"
              ? ("sell_already_terminal" as const)
              : ("buy_already_terminal" as const)
            : ("decision_pending_execution" as const),
          clock,
          syncReceipt,
          decision: priorExit,
          ...(outcome ? { outcome } : {}),
        });
      }
      if (Date.parse(latestBar.endAt) <= Date.parse(priorExit.input.referencePriceAt)) {
        return Object.freeze({
          status:
            exitAction === "sell"
              ? ("sell_refused_waiting_for_new_bar" as const)
              : ("buy_refused_waiting_for_new_bar" as const),
          clock,
          syncReceipt,
          decision: priorExit,
          outcome,
        });
      }
    }
  } else {
    const priorSell = sessionSells.at(-1);
    if (priorSell) {
      const outcome = await readFinanceIntradayOutcome(options.directory, priorSell.input.signalId);
      if (!outcome || outcome.status !== "refused") {
        return Object.freeze({
          status: outcome
            ? ("sell_already_terminal" as const)
            : ("decision_pending_execution" as const),
          clock,
          syncReceipt,
          decision: priorSell,
          ...(outcome ? { outcome } : {}),
        });
      }
      if (Date.parse(latestBar.endAt) <= Date.parse(priorSell.input.referencePriceAt)) {
        return Object.freeze({
          status: "sell_refused_waiting_for_new_bar" as const,
          clock,
          syncReceipt,
          decision: priorSell,
          outcome,
        });
      }
    }
    const priorBuy = sessionBuys.at(-1);
    if (priorBuy) {
      const outcome = await readFinanceIntradayOutcome(options.directory, priorBuy.input.signalId);
      if (!outcome || outcome.status !== "refused") {
        return Object.freeze({
          status: outcome
            ? ("buy_already_terminal" as const)
            : ("decision_pending_execution" as const),
          clock,
          syncReceipt,
          decision: priorBuy,
          ...(outcome ? { outcome } : {}),
        });
      }
      if (Date.parse(latestBar.endAt) <= Date.parse(priorBuy.input.referencePriceAt)) {
        return Object.freeze({
          status: "buy_refused_waiting_for_new_bar" as const,
          clock,
          syncReceipt,
          decision: priorBuy,
          outcome,
        });
      }
    }
  }

  const preCloseBarMinute = financeIntradayPreCloseExitBarMinute(
    options.intervalSeconds,
    marketSession.closeMinute,
  );
  const preCloseBarStartAt = financeUsEquityLocalTimeInstant(clock.date, preCloseBarMinute);
  if (!preCloseBarStartAt) {
    return Object.freeze({ status: "blocked_invalid_market_calendar" as const, clock });
  }
  const preCloseBarStartAtMs = Date.parse(preCloseBarStartAt);
  const preCloseBarEndAtMs = preCloseBarStartAtMs + options.intervalSeconds * 1_000;
  const entryCutoffDue = (contract: FinanceIntradayActiveRuleContract) =>
    contract.preCloseExitEnabled && now.getTime() >= preCloseBarStartAtMs;
  const positionPreCloseDue =
    (owningContract?.preCloseExitEnabled ?? false) && now.getTime() >= preCloseBarStartAtMs;
  // A held position is exited ahead of a scheduled report: the gap is not something the price
  // rules can stop out of. Fails open (no exit) when the calendar cannot be read, because
  // forcing an exit on a data outage is the worse error.
  const positionEarningsDue = await (async () => {
    if (!position) {
      return false;
    }
    try {
      const asOf = new Date(now.getTime()).toISOString();
      const calendar = await readFinanceEarningsCalendar({
        directory: options.directory,
        from: asOf,
        to: new Date(now.getTime() + 7 * 86_400_000).toISOString(),
        symbols: [instrument],
        ...(options.signal ? { signal: options.signal } : {}),
      });
      return hasEarningsWithin(calendar.get(instrument) ?? [], asOf, 2) !== undefined;
    } catch {
      return false;
    }
  })();
  const preCloseBarAvailable =
    positionPreCloseDue &&
    sessionBars.some((bar) => Date.parse(bar.startAt) === preCloseBarStartAtMs);
  const preCloseBarEndMinute = financeEtClock(new Date(preCloseBarEndAtMs)).minutes;
  const evaluateFor = (contract: FinanceIntradayActiveRuleContract) => {
    const evaluated = evaluateFinanceIntradaySignal({
      bars: sessionBars,
      openingRangeBars: contract.openingRangeBars,
      rewardRisk: contract.rewardRisk,
      direction: contract.direction,
      muse: options.muse,
      ...(contract.preCloseExitEnabled ? { marketOpenAt: marketSession.openAt } : {}),
      ...(position && entryDecision
        ? {
            position: {
              instrument,
              enteredAt: entryDecision.input.referencePriceAt,
              entryPrice: position.averageCost,
              stopPrice: entryDecision.input.stopPrice!,
              targetPrice: entryDecision.input.targetPrice!,
              quantity: position.quantity,
            },
          }
        : {}),
      preCloseExit: positionPreCloseDue && preCloseBarAvailable,
      earningsExit: positionEarningsDue,
    });
    return { ...evaluated, signalId: financeIntradayBoundSignalId(evaluated.signalId, contract) };
  };

  let contract: FinanceIntradayActiveRuleContract;
  let signal: ReturnType<typeof evaluateFor>;
  if (position) {
    contract = owningContract!;
    signal = evaluateFor(contract);
    // Plan 2 — close-long-then-open-short hedge. While a LONG is held and the long's own rule
    // has not yet produced an exit, also watch the SHORT rule. If it fires an opening-range
    // breakdown (a sell that opens a short), preemptively close the long here so a later flat
    // tick can open the short through the existing entry path. The eventual short open still
    // satisfies the flat-book position gate, so no atomic cross/flip is introduced and no safety
    // gate is weakened. The emitted decision is a normal long exit (sell to close, no
    // positionEffect) bound to the owning long contract — the same shape a stop exit produces.
    // The flip is intentionally suppressed under the managed-dynamic-exit contract, whose
    // opted-in Paper exit proof only validates stop/target/pre_close reasons.
    if (
      !managedDynamicExit &&
      position.quantity > 0 &&
      signal.action === "hold" &&
      applicableContracts.some((candidate) => candidate.direction === "short")
    ) {
      const shortContract = applicableContracts.find(
        (candidate) => candidate.direction === "short",
      )!;
      // Evaluate the short rule WITHOUT the held long position: passing the long as `position`
      // would misread it as a short to cover and emit a bogus buy-to-cover (see
      // evaluateFinanceIntradaySignal's `if (params.position)` short branch). We only want the
      // short's own opening-range breakdown open signal.
      const shortSignal = evaluateFinanceIntradaySignal({
        bars: sessionBars,
        openingRangeBars: shortContract.openingRangeBars,
        rewardRisk: shortContract.rewardRisk,
        direction: shortContract.direction,
        ...(shortContract.preCloseExitEnabled ? { marketOpenAt: marketSession.openAt } : {}),
        preCloseExit: positionPreCloseDue && preCloseBarAvailable,
      });
      const shortOpen = shortSignal.action === "sell" && shortSignal.positionEffect === "open";
      if (shortOpen && shortSignal.reason === "opening_range_breakdown") {
        signal = {
          ...shortSignal,
          action: "sell",
          positionEffect: undefined,
          reason: "opening_range_flip_exit",
          stopPrice: undefined,
          targetPrice: undefined,
          signalId: financeIntradayBoundSignalId(shortSignal.signalId, contract),
        };
      }
    }
  } else {
    // Flat: every applicable rule may propose an entry, but the tick records at most one.
    // Two simultaneous entries would race the same book, so the conflict blocks instead.
    const evaluations = applicableContracts.map((candidate) => ({
      contract: candidate,
      signal: evaluateFor(candidate),
    }));
    const actionable = evaluations.filter((entry) => entry.signal.action !== "hold");
    const permitted = actionable.filter((entry) => !entryCutoffDue(entry.contract));
    if (permitted.length > 1) {
      // The research portfolio plan already declares how co-owned entry signals resolve.
      // No plan, or an explicit "block" policy, preserves the historical deadlock-on-conflict:
      // the tick records nothing rather than race two entries against one book. A
      // "budget_weighted" policy instead lets the higher-allocated rule take the tick; the
      // per-strategy capital budget is still enforced downstream in execution, so this only
      // decides *which* rule may propose — not how much notional it may use.
      const plan = await readFinanceResearchPortfolioPlan(options.directory);
      if (plan?.conflictPolicy !== "budget_weighted") {
        return Object.freeze({
          status: "blocked_conflicting_entry_signals" as const,
          clock,
          syncReceipt,
          signals: Object.freeze(permitted.map((entry) => entry.signal)),
        });
      }
      const budgetByRule = new Map(
        plan.allocations.map((allocation) => [allocation.strategyId, allocation.budgetFraction]),
      );
      const winner = permitted.toSorted((left, right) => {
        const leftBudget = budgetByRule.get(left.contract.ruleId) ?? 0;
        const rightBudget = budgetByRule.get(right.contract.ruleId) ?? 0;
        if (rightBudget !== leftBudget) {
          return rightBudget - leftBudget;
        }
        // Deterministic tie-break so the same plan always resolves the same way.
        return left.contract.ruleId < right.contract.ruleId
          ? -1
          : left.contract.ruleId > right.contract.ruleId
            ? 1
            : 0;
      })[0];
      contract = winner.contract;
      signal = winner.signal;
    } else if (permitted.length === 1) {
      contract = permitted[0].contract;
      signal = permitted[0].signal;
    } else if (actionable.length > 0) {
      return Object.freeze({
        status: "entry_cutoff_reached" as const,
        clock,
        syncReceipt,
        signal: actionable[0].signal,
      });
    } else {
      contract = evaluations[0].contract;
      signal = evaluations[0].signal;
    }
  }
  let priceNormalization: UsEquityPriceNormalizationProvenance | undefined;
  // A flat tick may propose an entry in either direction. A short entry is a `sell` that
  // opens inventory, so it needs the same tick/clearance contract as a long entry.
  if (
    !position &&
    (signal.action === "buy" || signal.positionEffect === "open") &&
    signal.stopPrice !== undefined
  ) {
    const normalized = normalizeUsEquityProtectionPrices({
      instrument,
      assetClass: "us_equity",
      side: signal.action === "sell" ? "sell" : "buy",
      entryPrice: signal.referencePrice,
      stopPrice: signal.stopPrice,
      ...(signal.targetPrice === undefined ? {} : { targetPrice: signal.targetPrice }),
      rewardRisk: contract.rewardRisk,
    });
    if (!normalized.ok) {
      return Object.freeze({
        status: "research_only" as const,
        reason: `price_contract_refused: ${normalized.refusal}`,
        clock,
        syncReceipt,
        executionAuthority: "none" as const,
      });
    }
    priceNormalization = normalized.provenance;
    signal = {
      ...signal,
      stopPrice: normalized.stopPrice,
      ...(normalized.targetPrice === undefined ? {} : { targetPrice: normalized.targetPrice }),
    };
  }
  if (signal.action === "hold") {
    if (signal.openingRangeGap) {
      return Object.freeze({
        status: "blocked_incomplete_opening_range" as const,
        clock,
        syncReceipt,
        signal,
      });
    }
    if (positionPreCloseDue && !preCloseBarAvailable) {
      return Object.freeze({
        status:
          clock.minutes < preCloseBarEndMinute
            ? ("session_exit_bar_pending" as const)
            : ("session_exit_bar_missing" as const),
        clock,
        syncReceipt,
        signal,
      });
    }
    if (!position && entryCutoffDue(contract)) {
      return Object.freeze({ status: "entry_cutoff_reached" as const, clock, syncReceipt, signal });
    }
    return Object.freeze({ status: "no_signal" as const, clock, syncReceipt, signal });
  }
  const exitAction = position && position.quantity > 0 ? ("sell" as const) : ("buy" as const);
  // A long exit carries no `positionEffect`; a short cover does. Only an entry
  // (a sell that opens a short) is disqualified in an exit-only tick.
  if (options.exitOnly && (signal.action !== exitAction || signal.positionEffect === "open")) {
    return Object.freeze({ status: "exit_only_no_exit_signal" as const, clock, syncReceipt });
  }
  if (!position && entryCutoffDue(contract)) {
    return Object.freeze({ status: "entry_cutoff_reached" as const, clock, syncReceipt, signal });
  }
  if (signal.reason === "no_trigger") {
    throw new Error("actionable intraday signal cannot have no_trigger reason");
  }
  const appended = await appendFinanceIntradayDecision(options.directory, {
    signalId: signal.signalId,
    instrument,
    sessionDate: clock.date,
    action: signal.action,
    ...(signal.positionEffect === undefined ? {} : { positionEffect: signal.positionEffect }),
    reason: signal.reason,
    referencePrice: signal.referencePrice,
    referencePriceAt: signal.referencePriceAt,
    ...(signal.stopPrice === undefined ? {} : { stopPrice: signal.stopPrice }),
    ...(signal.targetPrice === undefined ? {} : { targetPrice: signal.targetPrice }),
    datasetHeadRef: intraday.headRef,
    strategyRule: contract.ruleId,
    strategyBinding: {
      declarationRef: contract.declarationRef,
      activationRef: contract.activationRef,
      declaredInstruments: [...contract.instruments],
      parameters: {
        openingRangeBars: contract.openingRangeBars,
        rewardRisk: contract.rewardRisk,
        intervalSeconds: contract.intervalSeconds,
        feed: contract.feed,
      },
      marketSession,
      scope: options.scope.kind,
      ...(options.scope.universeSnapshotRef
        ? { universeSnapshotRef: options.scope.universeSnapshotRef }
        : {}),
      ...(managedExitProof ? { managedExitProof } : {}),
      ...(priceNormalization ? { priceNormalization } : {}),
    },
  });
  return Object.freeze({
    status: appended.appended ? ("decision_recorded" as const) : ("decision_replayed" as const),
    clock,
    syncReceipt,
    signal,
    decision: appended.record,
    executionAuthority: "none" as const,
  });
}

/**
 * Monitor statuses that mean "no normal hold/decision because something is blocked or
 * inconsistent" — e.g. `buy_already_terminal` with an invisible position, or
 * `blocked_position_without_strategy_state`. Normal statuses (no_signal, entry_cutoff,
 * outside_cash_session) are excluded so call-site logging stays low-noise.
 */
export function isIntradayMonitorDiagnosticStatus(status: string): boolean {
  return (
    status.startsWith("blocked_") ||
    status === "buy_already_terminal" ||
    status === "session_exit_bar_missing"
  );
}
