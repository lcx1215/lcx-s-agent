/**
 * A tiny trade journal: one bounded line per proposal or fill.
 *
 * The point is the human-like feedback loop the agent is missing: the next decision
 * should see what it thought last time and what actually happened, without replaying
 * a growing transcript. The journal therefore stores only the instrument, side,
 * status, a thesis excerpt and the fill economics. It is append-only, read from the
 * tail, and never an execution or authority record.
 *
 * The realized result still comes from the position ledger; this file never invents
 * a fill. A missing or unreadable journal is a diagnostic gap, not a trading halt.
 */
import { randomUUID } from "node:crypto";
import fs from "node:fs/promises";
import path from "node:path";
import { venueBroker } from "./finance-venue.js";

export const FINANCE_TRADE_JOURNAL_SCHEMA = "lcx_finance_trade_journal_v1" as const;
export const FINANCE_TRADE_JOURNAL_FILENAME = "trade-journal.jsonl" as const;

const THESIS_MAX = 240;
const INVALIDATION_MAX = 120;
const READ_BYTES = 512 * 1024;
const READ_LINES = 200;

export type FinanceTradeJournalStatus = "proposed" | "filled" | "refused" | "closed";

export type FinanceTradeJournalEntry = Readonly<{
  schemaVersion: typeof FINANCE_TRADE_JOURNAL_SCHEMA;
  entryId: string;
  at: string;
  accountId: string;
  venue: string;
  instrument: string;
  side: "buy" | "sell";
  status: FinanceTradeJournalStatus;
  /** One bounded thesis excerpt. Never a chain of thought or a forecast guarantee. */
  thesis: string;
  invalidation?: string;
  intentId?: string;
  quantity?: number;
  price?: number;
  notional?: number;
  /** Protective stop carried from the compiled proposal so a later cycle can execute it. */
  stopPrice?: number;
  riskMultiplier?: number;
  /** Optional forward prediction target, never a guaranteed fill or return. */
  targetPrice?: number;
  /** Optional model-stated probability in [0,1]; not calibrated by this store. */
  targetProbability?: number;
  /**
   * Model-stated distribution over the next outcome of THIS position: up / flat / down.
   * Recorded, never used as a gate. Later closes score these claims, which is the only
   * way a calibration curve can be earned rather than asserted.
   */
  outcomeDistribution?: { up: number; flat: number; down: number };
  /** Optional benchmark used later to judge relative performance. */
  benchmark?: string;
}>;

function text(value: unknown, max: number): string | undefined {
  if (typeof value !== "string") {
    return undefined;
  }
  const trimmed = value.trim().replace(/\s+/gu, " ");
  return trimmed ? (trimmed.length <= max ? trimmed : `${trimmed.slice(0, max - 1)}…`) : undefined;
}

function number(value: unknown): number | undefined {
  return typeof value === "number" && Number.isFinite(value) ? value : undefined;
}

function parseEntry(value: unknown): FinanceTradeJournalEntry | undefined {
  if (!value || typeof value !== "object" || Array.isArray(value)) {
    return undefined;
  }
  const row = value as Record<string, unknown>;
  const entryId = text(row.entryId, 120);
  const at = text(row.at, 40);
  const accountId = text(row.accountId, 80);
  const venue = text(row.venue, 40);
  const instrument = text(row.instrument, 24)?.toUpperCase();
  const side = row.side === "buy" || row.side === "sell" ? row.side : undefined;
  const status =
    row.status === "proposed" ||
    row.status === "filled" ||
    row.status === "refused" ||
    row.status === "closed"
      ? row.status
      : undefined;
  const thesis = text(row.thesis, THESIS_MAX);
  if (
    row.schemaVersion !== FINANCE_TRADE_JOURNAL_SCHEMA ||
    !entryId ||
    !at ||
    !Number.isFinite(Date.parse(at)) ||
    !accountId ||
    !venue ||
    !instrument ||
    !side ||
    !status ||
    !thesis
  ) {
    return undefined;
  }
  const invalidation = text(row.invalidation, INVALIDATION_MAX);
  const intentId = text(row.intentId, 120);
  const quantity = number(row.quantity);
  const price = number(row.price);
  const notional = number(row.notional);
  const stopPrice = number(row.stopPrice);
  const riskMultiplier = number(row.riskMultiplier);
  const targetPrice = number(row.targetPrice);
  const targetProbability = number(row.targetProbability);
  const outcomeDistribution = (() => {
    const raw = row.outcomeDistribution;
    if (typeof raw !== "object" || raw === null || Array.isArray(raw)) {
      return undefined;
    }
    const { up, flat, down } = raw as Record<string, unknown>;
    const parts = [up, flat, down].map((value) =>
      typeof value === "number" && Number.isFinite(value) && value >= 0 && value <= 1
        ? value
        : undefined,
    );
    if (parts.some((value) => value === undefined)) {
      return undefined;
    }
    const total = parts[0]! + parts[1]! + parts[2]!;
    return Math.abs(total - 1) <= 0.02
      ? { up: parts[0]!, flat: parts[1]!, down: parts[2]! }
      : undefined;
  })();
  const benchmark = text(row.benchmark, 40);
  return {
    schemaVersion: FINANCE_TRADE_JOURNAL_SCHEMA,
    entryId,
    at,
    accountId,
    venue,
    instrument,
    side,
    status,
    thesis,
    ...(invalidation === undefined ? {} : { invalidation }),
    ...(intentId === undefined ? {} : { intentId }),
    ...(quantity === undefined ? {} : { quantity }),
    ...(price === undefined ? {} : { price }),
    ...(notional === undefined ? {} : { notional }),
    ...(stopPrice === undefined || stopPrice <= 0 ? {} : { stopPrice }),
    ...(riskMultiplier === undefined ? {} : { riskMultiplier }),
    ...(targetPrice === undefined || targetPrice <= 0 ? {} : { targetPrice }),
    ...(targetProbability === undefined || targetProbability < 0 || targetProbability > 1
      ? {}
      : { targetProbability }),
    ...(outcomeDistribution === undefined ? {} : { outcomeDistribution }),
    ...(benchmark === undefined ? {} : { benchmark }),
  };
}

export async function appendFinanceTradeJournal(
  directory: string,
  input: Readonly<{
    accountId: string;
    venue: string;
    instrument: string;
    side: "buy" | "sell";
    status: FinanceTradeJournalStatus;
    thesis: string;
    entryId?: string;
    at?: string;
    invalidation?: string;
    intentId?: string;
    quantity?: number;
    price?: number;
    notional?: number;
    stopPrice?: number;
    riskMultiplier?: number;
    targetPrice?: number;
    targetProbability?: number;
    outcomeDistribution?: { up: number; flat: number; down: number };
    benchmark?: string;
  }>,
): Promise<FinanceTradeJournalEntry> {
  const entry = parseEntry({
    schemaVersion: FINANCE_TRADE_JOURNAL_SCHEMA,
    entryId: input.entryId ?? `trade:${randomUUID()}`,
    at: input.at ?? new Date().toISOString(),
    accountId: input.accountId,
    venue: input.venue,
    instrument: input.instrument,
    side: input.side,
    status: input.status,
    thesis: input.thesis,
    ...(input.invalidation === undefined ? {} : { invalidation: input.invalidation }),
    ...(input.intentId === undefined ? {} : { intentId: input.intentId }),
    ...(input.quantity === undefined ? {} : { quantity: input.quantity }),
    ...(input.price === undefined ? {} : { price: input.price }),
    ...(input.notional === undefined ? {} : { notional: input.notional }),
    ...(input.stopPrice === undefined ? {} : { stopPrice: input.stopPrice }),
    ...(input.riskMultiplier === undefined ? {} : { riskMultiplier: input.riskMultiplier }),
    ...(input.targetPrice === undefined ? {} : { targetPrice: input.targetPrice }),
    ...(input.targetProbability === undefined
      ? {}
      : { targetProbability: input.targetProbability }),
    ...(input.outcomeDistribution === undefined
      ? {}
      : { outcomeDistribution: input.outcomeDistribution }),
    ...(input.benchmark === undefined ? {} : { benchmark: input.benchmark }),
  });
  if (!entry) {
    throw new Error("finance trade journal entry is invalid");
  }
  await fs.mkdir(directory, { recursive: true, mode: 0o700 });
  await fs.appendFile(
    path.join(directory, FINANCE_TRADE_JOURNAL_FILENAME),
    `${JSON.stringify(entry)}\n`,
    { mode: 0o600 },
  );
  return entry;
}

export async function readFinanceTradeJournal(
  directory: string,
  options: Readonly<{
    instrument?: string;
    accountId?: string;
    venue?: string;
    limit?: number;
    asOf?: string;
  }> = {},
): Promise<readonly FinanceTradeJournalEntry[]> {
  const limit = options.limit ?? 5;
  if (!Number.isSafeInteger(limit) || limit < 1 || limit > 50) {
    throw new Error("finance trade journal limit must be an integer from 1 to 50");
  }
  const asOfMs = options.asOf === undefined ? Number.POSITIVE_INFINITY : Date.parse(options.asOf);
  if (options.asOf !== undefined && !Number.isFinite(asOfMs)) {
    throw new Error("finance trade journal asOf must be an ISO timestamp");
  }
  const instrument = options.instrument?.trim().toUpperCase();
  let raw: string;
  try {
    const filename = path.join(directory, FINANCE_TRADE_JOURNAL_FILENAME);
    const stat = await fs.stat(filename);
    const start = Math.max(0, stat.size - READ_BYTES);
    const handle = await fs.open(filename, "r");
    try {
      const length = stat.size - start;
      const buffer = Buffer.alloc(length);
      await handle.read(buffer, 0, length, start);
      raw = buffer.toString("utf8");
    } finally {
      await handle.close();
    }
  } catch {
    return [];
  }
  // When the tail starts mid-record, the first line is incomplete and must be dropped.
  const lines = raw
    .split("\n")
    .filter((line) => line.trim())
    .slice(-READ_LINES);
  const parsed = lines.flatMap((line) => {
    try {
      const entry = parseEntry(JSON.parse(line));
      return entry ? [entry] : [];
    } catch {
      return [];
    }
  });
  return parsed
    .filter(
      (entry) =>
        Date.parse(entry.at) <= asOfMs &&
        (instrument === undefined || entry.instrument === instrument) &&
        (options.accountId === undefined || entry.accountId === options.accountId) &&
        // A research producer only knows its broker (`moomoo`), because the portfolio
        // context schema is broker-level; the cycle reads with a concrete mode
        // (`moomoo:paper`). Comparing them as exact strings made every proposal the model
        // wrote invisible to the very executor meant to read it. A broker-level entry is
        // accepted for any mode of that broker, while a mode-specific entry stays exact —
        // `moomoo:live` is never read by a `moomoo:paper` cycle. The account id above is
        // what actually separates paper from live.
        (options.venue === undefined ||
          entry.venue === options.venue ||
          entry.venue === venueBroker(options.venue)),
    )
    .toSorted((left, right) => Date.parse(right.at) - Date.parse(left.at))
    .slice(0, limit);
}
