export type AlpacaTradeExecutionType = "fill" | "partial_fill";

export function isAlpacaTradeExecutionType(value: unknown): value is AlpacaTradeExecutionType {
  return value === "fill" || value === "partial_fill";
}

/** The cash/inventory direction of an executed fill. */
export type AlpacaFillDirection = "buy" | "sell";

/**
 * Map a broker activity `side` to its economic direction.
 *
 * A short sale is still a sale: the broker labels the activity `sell_short`, but it credits
 * cash and reduces inventory exactly like `sell`. Reading only `buy`/`sell` drops every short
 * entry from the account books, so the short position looks unexplained and its proceeds look
 * like a cash difference. Unknown vocabulary still returns `undefined` and stays rejected.
 */
export function alpacaFillDirection(side: unknown): AlpacaFillDirection | undefined {
  if (side === "buy") {
    return "buy";
  }
  if (side === "sell" || side === "sell_short") {
    return "sell";
  }
  return undefined;
}

export type FinanceCashMerger = Readonly<{
  type: "CMA";
  groupId: string;
  corporateActionId: string;
  instrument: string;
  activityIds: readonly string[];
  sourceFactRefs: readonly string[];
  quantity: number;
  cash: number;
  observedAt: string;
  occurredAt?: string;
  businessDate?: string;
}>;

/** One parser for executed USD cash-merger pairs, never an order or a synthetic fill. */
export function createFinanceCashMergerCollector(asOf?: string) {
  type Leg = {
    id: string;
    ref: string;
    quantity: number;
    cash: number;
    observedAt: number;
    occurredAt?: number;
    businessDate?: string;
  };
  const groups = new Map<
    string,
    { groupId: string; corporateActionId: string; instrument: string; cash?: Leg; shares?: Leg }
  >();
  const identities = new Map<string, string>();
  const numeric = (value: unknown) => {
    if (
      (typeof value !== "number" && typeof value !== "string") ||
      value === "" ||
      (typeof value === "string" && !value.trim()) ||
      !Number.isFinite(Number(value))
    ) {
      throw new Error("invalid merger number");
    }
    return Number(value);
  };
  const time = (value: unknown) => {
    if (typeof value !== "string" || !/^\d{4}-\d{2}-\d{2}T.+(?:Z|[+-]\d{2}:\d{2})$/u.test(value)) {
      throw new Error("merger timestamp missing");
    }
    const date = value.slice(0, 10),
      day = Date.parse(date + "T00:00:00Z"),
      parsed = Date.parse(value);
    if (
      !Number.isFinite(day) ||
      new Date(day).toISOString().slice(0, 10) !== date ||
      !Number.isFinite(parsed)
    ) {
      throw new Error("invalid merger timestamp");
    }
    return parsed;
  };
  const observe = (row: Record<string, unknown>, sourceFactRef: string) => {
    if (
      row.activity_type !== "MA" ||
      row.activity_sub_type !== "CMA" ||
      row.status !== "executed" ||
      row.currency !== "USD" ||
      typeof row.id !== "string" ||
      !row.id ||
      typeof row.group_id !== "string" ||
      !row.group_id ||
      typeof row.corporate_action_id !== "string" ||
      !row.corporate_action_id ||
      typeof row.symbol !== "string" ||
      !/^[A-Z0-9.]+$/u.test(row.symbol)
    ) {
      throw new Error("cash merger identity or settlement unavailable");
    }
    const previous = identities.get(row.id);
    if (previous) {
      if (previous !== sourceFactRef) {
        throw new Error("cash merger activity conflict");
      }
      return;
    }
    const observedAt = time(row.transaction_time ?? row.created_at);
    if (
      asOf !== undefined &&
      (!Number.isFinite(Date.parse(asOf)) || observedAt > Date.parse(asOf))
    ) {
      throw new Error("cash merger outside cutoff");
    }
    const businessDate = typeof row.date === "string" ? row.date : undefined;
    if (
      businessDate !== undefined &&
      (!/^\d{4}-\d{2}-\d{2}$/u.test(businessDate) ||
        new Date(time(businessDate + "T00:00:00Z")).toISOString().slice(0, 10) !== businessDate)
    ) {
      throw new Error("invalid merger business date");
    }
    const leg: Leg = {
      id: row.id,
      ref: sourceFactRef,
      quantity: row.qty === undefined ? 0 : numeric(row.qty),
      cash: numeric(row.net_amount),
      observedAt,
      ...(row.transaction_time !== undefined ? { occurredAt: time(row.transaction_time) } : {}),
      ...(businessDate ? { businessDate } : {}),
    };
    const key = JSON.stringify([row.group_id, row.corporate_action_id]);
    const group = groups.get(key) ?? {
      groupId: row.group_id,
      corporateActionId: row.corporate_action_id,
      instrument: row.symbol,
    };
    if (group.instrument !== row.symbol) {
      throw new Error("cash merger symbol conflict");
    }
    if (leg.quantity === 0 && leg.cash > 0 && !group.cash) {
      group.cash = leg;
    } else if (leg.quantity < 0 && leg.cash === 0 && !group.shares) {
      group.shares = leg;
    } else {
      throw new Error("unsupported cash merger leg or correction");
    }
    identities.set(row.id, sourceFactRef);
    groups.set(key, group);
  };
  const finish = () => {
    const events: FinanceCashMerger[] = [];
    const issues: string[] = [];
    for (const [key, group] of groups) {
      const { cash, shares } = group;
      if (!cash || !shares) {
        issues.push(`incomplete_cash_merger:${key}`);
        continue;
      }
      if (cash.businessDate !== shares.businessDate) {
        issues.push(`cash_merger_date_conflict:${key}`);
        continue;
      }
      events.push({
        type: "CMA",
        groupId: group.groupId,
        corporateActionId: group.corporateActionId,
        instrument: group.instrument,
        activityIds: [cash.id, shares.id],
        sourceFactRefs: [cash.ref, shares.ref],
        quantity: shares.quantity,
        cash: cash.cash,
        observedAt: new Date(Math.max(cash.observedAt, shares.observedAt)).toISOString(),
        ...(cash.occurredAt !== undefined && shares.occurredAt !== undefined
          ? { occurredAt: new Date(Math.max(cash.occurredAt, shares.occurredAt)).toISOString() }
          : {}),
        ...(cash.businessDate ? { businessDate: cash.businessDate } : {}),
      });
    }
    return { events, issues };
  };
  return { observe, finish };
}

/* -------------------------------------------------------------------------- */
/* Non-trade cash activities                                                  */
/* -------------------------------------------------------------------------- */

export type AlpacaCashActivityKind = "dividend" | "interest" | "fee" | "transfer";

/**
 * One rule for "which broker activity is a cash movement, and how much".
 *
 * Two readers need this answer and must not disagree: the reconciliation accumulator (which
 * has to explain the broker's cash) and the position projection (which has to attribute
 * dividends, financing and commissions to a book). A second copy of these literals would drift
 * the moment Alpaca adds a type, and the drift would be silent — one reader would count a flow
 * the other never saw. `dividend`/`interest`/`fee`/`transfer` is the whole vocabulary; every
 * other activity (fills, splits, option lifecycle, mergers) moves something other than cash
 * and is reported as `not_a_cash_activity` rather than guessed at.
 */
export function classifyAlpacaCashActivity(type: unknown): AlpacaCashActivityKind | undefined {
  if (type === "DIV") {
    return "dividend";
  }
  if (type === "INT") {
    return "interest";
  }
  if (type === "FEE" || type === "CFEE") {
    return "fee";
  }
  // Journal and cash-disbursement entries: deposits, withdrawals, fee reversals.
  if (type === "TRANS" || type === "JNLC" || type === "CSD" || type === "CSW") {
    return "transfer";
  }
  return undefined;
}

export type AlpacaCashActivity = Readonly<{
  activityId: string;
  kind: AlpacaCashActivityKind;
  /** Signed as the broker reported it: positive credits cash, negative debits it. */
  amount: number;
  instrument?: string;
  /** ISO instant the flow happened, from the broker's own fields. */
  occurredAt: string;
}>;

export type AlpacaCashActivityRead =
  | { ok: true; activity: AlpacaCashActivity }
  | { ok: false; reason: string };

/**
 * Read one activity row as a cash movement.
 *
 * The refusals are named rather than silent: a dividend that cannot be placed in time, or one
 * carrying a quantity, is a row this system will not model, and the caller has to be able to
 * say which row and why instead of reporting a smaller total with no explanation.
 */
export function readAlpacaCashActivity(row: Record<string, unknown>): AlpacaCashActivityRead {
  const kind = classifyAlpacaCashActivity(row.activity_type);
  if (kind === undefined) {
    return { ok: false, reason: "not_a_cash_activity" };
  }
  if (typeof row.id !== "string" || !row.id.trim()) {
    return { ok: false, reason: "missing_activity_id" };
  }
  if (row.status !== "executed") {
    return { ok: false, reason: "not_executed" };
  }
  if (row.currency !== undefined && row.currency !== "USD") {
    return { ok: false, reason: "non_usd_currency" };
  }
  const quantity = row.qty === undefined ? 0 : Number(row.qty);
  if (!Number.isFinite(quantity) || quantity !== 0) {
    // A quantity-bearing cash row is a fee charged in shares; modelling it as a cash flow
    // would move cash the broker never moved.
    return { ok: false, reason: "quantity_bearing" };
  }
  const amount = Number(row.net_amount);
  if (!Number.isFinite(amount)) {
    return { ok: false, reason: "invalid_amount" };
  }
  const rawAt = row.transaction_time ?? row.created_at ?? row.date;
  if (typeof rawAt !== "string" || rawAt.trim() === "") {
    return { ok: false, reason: "missing_timestamp" };
  }
  // A day-only timestamp has no intraday position; anchoring it at the start of that day keeps
  // a flow from being attributed to a snapshot that predates the day it happened.
  const occurredAt = rawAt.length === 10 ? `${rawAt}T00:00:00.000Z` : rawAt;
  if (!Number.isFinite(Date.parse(occurredAt))) {
    return { ok: false, reason: "invalid_timestamp" };
  }
  const instrument =
    typeof row.symbol === "string" && row.symbol.trim() !== "" ? row.symbol : undefined;
  return {
    ok: true,
    activity: {
      activityId: row.id,
      kind,
      amount,
      occurredAt,
      ...(instrument === undefined ? {} : { instrument }),
    },
  };
}
