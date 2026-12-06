/**
 * Read-only moomoo:paper economic evaluation.
 *
 * Answers the one question that gates research -> capital promotion:
 * "did the paper track actually earn money after costs, with an acceptable
 * drawdown, over enough trades to mean anything?"
 *
 * This is a projection, not an authorization. It never promotes, never
 * places, never writes business state. The promotion decision stays with the
 * (still unimplemented) promotion owner.
 *
 * Why net return is read from equity, not summed from per-trade notional:
 * the moomoo snapshot equity is broker-computed and already nets commissions,
 * fees and slippage. Summing notional would miss all three.
 *
 * Data sources (existing canonical ledgers, no new state root):
 * - finance_broker_history, query `moomoo_snapshot:<iso>` -> equity series
 * - finance_position_records, kind `receipt`             -> actual fills
 *
 * Usage:
 *   node --import tsx scripts/operator/lcx-moomoo-paper-economics.ts [--json]
 *        [--directory <state/finance>] [--venue moomoo:paper]
 */

import path from "node:path";
import { fileURLToPath } from "node:url";
import { resolveFinanceStateDir } from "../../src/agents/finance-state-dir.js";
import { requireNodeSqlite } from "../../src/memory/sqlite.js";

const SCRIPT_DIR = path.dirname(fileURLToPath(import.meta.url));
const REPO_ROOT = path.resolve(SCRIPT_DIR, "..", "..");

const SNAPSHOT_PREFIX = "moomoo_snapshot:";
const RECEIPT_KIND = "receipt";
const BROKER_HISTORY_TABLE = "finance_broker_history";
const POSITION_RECORDS_TABLE = "finance_position_records";
const POSITION_LEDGER_FILE = "position-ledger_1.sqlite";

/** Reference thresholds for the research -> capital promotion question. */
export const MOOMOO_PAPER_PROMOTION_THRESHOLDS = Object.freeze({
  minFills: 50,
  minSessions: 20,
  minNetReturnPct: 0,
  maxDrawdownPct: 30,
});

type Verdict = "ready" | "not_ready" | "insufficient_data";

type EquityPoint = { at: string; equity: number };

type Fill = {
  receiptId: string;
  instrument: string;
  side: string;
  quantity: number;
  fillPrice: number;
  notional: number;
  at: string;
};

type Thresholds = typeof MOOMOO_PAPER_PROMOTION_THRESHOLDS;

export type Economics = {
  schemaVersion: "lcx_moomoo_paper_economics_v1";
  generatedAt: string;
  boundary: "read_only_economics_projection_not_promotion_authority";
  venue: string;
  directory: string;
  window: { first: string | null; last: string | null; sessions: number };
  equity: {
    opening: number | null;
    latest: number | null;
    totalReturnPct: number | null;
    maxDrawdownPct: number | null;
    samples: number;
  };
  trades: {
    fills: number;
    instruments: number;
    perSessionAvg: number | null;
    maxPerSession: number;
    notionalTotal: number;
  };
  costs: {
    estimatedUsd: number;
    pctOfOpening: number | null;
    note: string;
  };
  thresholds: Thresholds;
  promotionReadiness: {
    verdict: Verdict;
    checks: Array<{ name: string; ok: boolean; detail: string }>;
    note: string;
  };
  gaps: string[];
  liveTouched: false;
  providerConfigTouched: false;
  protectedMemoryTouched: false;
};

type SqliteDb = InstanceType<ReturnType<typeof requireNodeSqlite>["DatabaseSync"]>;

type RawRow = { body: string };

function parseJson(text: string): unknown {
  try {
    return JSON.parse(text) as unknown;
  } catch {
    return null;
  }
}

/** The ledgers store `{body:{...}}` envelopes; unwrap one level defensively. */
function unwrapBody(raw: string): Record<string, unknown> | null {
  const outer = parseJson(raw);
  if (!outer || typeof outer !== "object" || Array.isArray(outer)) {
    return null;
  }
  const record = outer as Record<string, unknown>;
  const inner = record.body;
  if (inner && typeof inner === "object" && !Array.isArray(inner)) {
    return inner as Record<string, unknown>;
  }
  return record;
}

function snapshotAt(query: string): string | null {
  if (!query.startsWith(SNAPSHOT_PREFIX)) {
    return null;
  }
  const at = query.slice(SNAPSHOT_PREFIX.length).trim();
  return Number.isFinite(Date.parse(at)) ? at : null;
}

function readEquitySeries(db: SqliteDb, venue: string): EquityPoint[] {
  const rows = db
    .prepare(
      `SELECT body FROM ${BROKER_HISTORY_TABLE}
        WHERE body LIKE '%"query":"${SNAPSHOT_PREFIX}%'`,
    )
    .all() as RawRow[];
  const points: EquityPoint[] = [];
  const seen = new Set<string>();
  for (const row of rows) {
    const body = unwrapBody(row.body);
    if (!body) {
      continue;
    }
    // The snapshot prefix is shared by every moomoo account. Without this
    // check a live-account snapshot (positive equity) blends into the paper
    // curve; the zero/negative guard alone only catches equity=0 by luck.
    if (body.venue !== venue) {
      continue;
    }
    const query = typeof body.query === "string" ? body.query : "";
    const at = snapshotAt(query);
    if (!at || seen.has(at)) {
      continue;
    }
    const payload = body.payload;
    const first = Array.isArray(payload) ? payload[0] : null;
    if (!first || typeof first !== "object") {
      continue;
    }
    const equity = (first as Record<string, unknown>).equity;
    // A zero/negative equity is a bad read, not a drawdown. Drop it rather
    // than letting it fabricate a 100% loss.
    if (typeof equity !== "number" || !Number.isFinite(equity) || equity <= 0) {
      continue;
    }
    seen.add(at);
    points.push({ at, equity });
  }
  return points.toSorted((a, b) => Date.parse(a.at) - Date.parse(b.at));
}

function readFills(db: SqliteDb, venue: string): Fill[] {
  const rows = db
    .prepare(`SELECT body FROM ${POSITION_RECORDS_TABLE} WHERE kind = '${RECEIPT_KIND}'`)
    .all() as RawRow[];
  const fills: Fill[] = [];
  const seen = new Set<string>();
  for (const row of rows) {
    const body = unwrapBody(row.body);
    if (!body) {
      continue;
    }
    const receipt =
      body.receipt && typeof body.receipt === "object" && !Array.isArray(body.receipt)
        ? (body.receipt as Record<string, unknown>)
        : body;
    const receiptId = typeof receipt.receiptId === "string" ? receipt.receiptId : null;
    if (!receiptId || seen.has(receiptId)) {
      continue;
    }
    // `venue` used to be output metadata only: the query read every receipt,
    // so a retired alpaca book's fills inflated this paper track's turnover.
    if (receipt.venue !== venue) {
      continue;
    }
    const fill = receipt.fill;
    if (!fill || typeof fill !== "object" || Array.isArray(fill)) {
      continue;
    }
    const f = fill as Record<string, unknown>;
    const filledQuantity = Number(f.filledQuantity);
    const fillPrice = Number(f.fillPrice);
    const at = typeof f.filledAt === "string" ? f.filledAt : null;
    const instrument = typeof receipt.instrument === "string" ? receipt.instrument : "";
    // Only count a receipt when a real fill exists. An accepted-but-unfilled
    // order is not a trade.
    if (
      !at ||
      !instrument ||
      !Number.isFinite(filledQuantity) ||
      filledQuantity <= 0 ||
      !Number.isFinite(fillPrice) ||
      fillPrice <= 0
    ) {
      continue;
    }
    const notional = Number(receipt.notional);
    seen.add(receiptId);
    fills.push({
      receiptId,
      instrument,
      side: typeof receipt.side === "string" ? receipt.side : "",
      quantity: filledQuantity,
      fillPrice,
      notional: Number.isFinite(notional) && notional > 0 ? notional : filledQuantity * fillPrice,
      at,
    });
  }
  return fills.toSorted((a, b) => Date.parse(a.at) - Date.parse(b.at));
}

function maxDrawdownPct(points: EquityPoint[]): number | null {
  if (points.length < 2) {
    return null;
  }
  let peak = points[0].equity;
  let worst = 0;
  for (const point of points) {
    if (point.equity > peak) {
      peak = point.equity;
    }
    if (peak > 0) {
      const drawdown = ((peak - point.equity) / peak) * 100;
      if (drawdown > worst) {
        worst = drawdown;
      }
    }
  }
  return worst;
}

function sessionCount(fills: Fill[]): number {
  return new Set(fills.map((fill) => fill.at.slice(0, 10))).size;
}

function perSessionCounts(fills: Fill[]): Map<string, number> {
  const counts = new Map<string, number>();
  for (const fill of fills) {
    const day = fill.at.slice(0, 10);
    counts.set(day, (counts.get(day) ?? 0) + 1);
  }
  return counts;
}

/** ~$2/order floor at moomoo US equity rates; a magnitude check only. */
const PER_ORDER_COST_USD = 2;

export function evaluateMoomooPaperEconomics(input: {
  directory: string;
  venue?: string;
  thresholds?: Thresholds;
  now?: Date;
  /**
   * Only measure performance from this instant onward. The iteration pipeline
   * passes the last applied change time so a new parameter set is judged on its
   * own results, not on the previous set's history. Without this, "iterate"
   * would mean "rewrite parameters using evidence the parameters never produced".
   */
  since?: string;
}): Economics {
  const venue = input.venue ?? "moomoo:paper";
  const thresholds = input.thresholds ?? MOOMOO_PAPER_PROMOTION_THRESHOLDS;
  const filename = path.join(input.directory, POSITION_LEDGER_FILE);
  const gaps: string[] = [];

  const { DatabaseSync } = requireNodeSqlite();
  let equityPoints: EquityPoint[] = [];
  let fills: Fill[] = [];
  let db: SqliteDb | null = null;
  try {
    db = new DatabaseSync(filename, { readOnly: true });
    equityPoints = readEquitySeries(db, venue);
    fills = readFills(db, venue);
  } catch (error) {
    gaps.push(`ledger_unreadable: ${error instanceof Error ? error.message : String(error)}`);
  } finally {
    try {
      db?.close();
    } catch {
      // A failed close must not hide the real result.
    }
  }

  // Scope to the current rule's own tenure when a `since` is supplied. The
  // baseline is the last equity reading *before* the cut, so the return still
  // measures change from a real account value rather than from zero.
  if (input.since !== undefined && input.since.length > 0) {
    const sinceMs = Date.parse(input.since);
    if (!Number.isFinite(sinceMs)) {
      gaps.push(`since_not_a_timestamp: ${input.since}`);
    } else {
      const before = equityPoints.filter((point) => Date.parse(point.at) < sinceMs);
      const after = equityPoints.filter((point) => Date.parse(point.at) >= sinceMs);
      const baseline = before.at(-1);
      // No samples after the cut means "unjudgeable", not "flat return". Keeping
      // the baseline alone would make opening === latest and report 0.00%, which
      // reads as "the rule did nothing" when the truth is "the rule has not run".
      equityPoints = after.length === 0 ? [] : baseline ? [baseline, ...after] : after;
      fills = fills.filter((fill) => Date.parse(fill.at) >= sinceMs);
      if (after.length === 0) {
        gaps.push("no_equity_samples_since_rule_change");
      }
      if (fills.length === 0) {
        gaps.push("no_fills_since_rule_change");
      }
    }
  }

  const opening = equityPoints.at(0)?.equity ?? null;
  const latest = equityPoints.at(-1)?.equity ?? null;
  const totalReturnPct =
    opening !== null && latest !== null && opening > 0
      ? ((latest - opening) / opening) * 100
      : null;
  const drawdown = maxDrawdownPct(equityPoints);
  const sessions = sessionCount(fills);
  const perSession = perSessionCounts(fills);
  const maxPerSession = perSession.size > 0 ? Math.max(...perSession.values()) : 0;
  const instruments = new Set(fills.map((fill) => fill.instrument)).size;
  const notionalTotal = fills.reduce((sum, fill) => sum + fill.notional, 0);
  const estimatedCost = fills.length * PER_ORDER_COST_USD;

  const scoped = input.since !== undefined && input.since.length > 0;
  if (equityPoints.length === 0) {
    gaps.push("no_moomoo_snapshot_equity_series");
  }
  // In a scoped window "no fills" is already reported as no_fills_since_rule_change,
  // and the opening balance is a mid-run baseline rather than the simulated
  // principal — reporting those two again would be noise, not evidence.
  if (fills.length === 0 && !scoped) {
    gaps.push("no_filled_receipts");
  }
  if (!scoped && opening !== null && opening !== 1_000_000) {
    gaps.push(`opening_equity_not_simulated_principal: ${opening}`);
  }

  const checks: Economics["promotionReadiness"]["checks"] = [
    {
      name: "min_fills",
      ok: fills.length >= thresholds.minFills,
      detail: `${fills.length} fills (need ${thresholds.minFills})`,
    },
    {
      name: "min_sessions",
      ok: sessions >= thresholds.minSessions,
      detail: `${sessions} sessions (need ${thresholds.minSessions})`,
    },
    {
      name: "net_return_positive",
      ok: totalReturnPct !== null && totalReturnPct > thresholds.minNetReturnPct,
      detail:
        totalReturnPct === null
          ? "return unknown"
          : `${totalReturnPct.toFixed(4)}% (need > ${thresholds.minNetReturnPct}%)`,
    },
    {
      name: "max_drawdown",
      ok: drawdown !== null && drawdown < thresholds.maxDrawdownPct,
      detail:
        drawdown === null
          ? "drawdown unknown"
          : `${drawdown.toFixed(2)}% (need < ${thresholds.maxDrawdownPct}%)`,
    },
  ];

  // Insufficient data is not the same as a failed strategy: report it apart so
  // "we cannot tell yet" never reads as "it lost money".
  const verdict: Verdict =
    fills.length === 0 || equityPoints.length === 0
      ? "insufficient_data"
      : checks.every((check) => check.ok)
        ? "ready"
        : "not_ready";

  return {
    schemaVersion: "lcx_moomoo_paper_economics_v1",
    generatedAt: (input.now ?? new Date()).toISOString(),
    boundary: "read_only_economics_projection_not_promotion_authority",
    venue,
    directory: input.directory,
    window: {
      first: fills.at(0)?.at ?? equityPoints.at(0)?.at ?? null,
      last: fills.at(-1)?.at ?? equityPoints.at(-1)?.at ?? null,
      sessions,
    },
    equity: {
      opening,
      latest,
      totalReturnPct,
      maxDrawdownPct: drawdown,
      samples: equityPoints.length,
    },
    trades: {
      fills: fills.length,
      instruments,
      perSessionAvg: sessions > 0 ? fills.length / sessions : null,
      maxPerSession,
      notionalTotal,
    },
    costs: {
      estimatedUsd: estimatedCost,
      pctOfOpening: opening !== null && opening > 0 ? (estimatedCost / opening) * 100 : null,
      note: "equity is broker-computed and already nets fees; this line is a magnitude check only",
    },
    thresholds,
    promotionReadiness: {
      verdict,
      checks,
      note: "projection only — promotion authority is a separate, still-unimplemented owner",
    },
    gaps,
    liveTouched: false,
    providerConfigTouched: false,
    protectedMemoryTouched: false,
  };
}

type CliOptions = { json: boolean; directory?: string; venue?: string };

function parseArgs(args: string[]): CliOptions {
  const options: CliOptions = { json: false };
  for (let index = 0; index < args.length; index += 1) {
    const arg = args[index] ?? "";
    if (arg === "--json") {
      options.json = true;
    } else if (arg === "--directory") {
      options.directory = args[++index];
    } else if (arg === "--venue") {
      options.venue = args[++index];
    } else if (arg === "--help" || arg === "-h") {
      throw new Error(
        [
          "Usage: node --import tsx scripts/operator/lcx-moomoo-paper-economics.ts [--json]",
          "       [--directory <state/finance>] [--venue moomoo:paper]",
          "",
          "Read-only economics projection for a moomoo paper track.",
          "Never promotes, places, or writes business state.",
        ].join("\n"),
      );
    } else {
      throw new Error(`unknown argument: ${arg}`);
    }
  }
  return options;
}

function render(economics: Economics): string {
  const lines = [
    `venue: ${economics.venue}`,
    `window: ${economics.window.first ?? "?"} -> ${economics.window.last ?? "?"} (${economics.window.sessions} sessions)`,
    `equity: ${economics.equity.opening ?? "?"} -> ${economics.equity.latest ?? "?"} (${economics.equity.totalReturnPct?.toFixed(4) ?? "?"}%)`,
    `max drawdown: ${economics.equity.maxDrawdownPct?.toFixed(2) ?? "?"}%`,
    `fills: ${economics.trades.fills} over ${economics.trades.instruments} instruments, avg ${economics.trades.perSessionAvg?.toFixed(1) ?? "?"}/session`,
    `verdict: ${economics.promotionReadiness.verdict}`,
  ];
  for (const check of economics.promotionReadiness.checks) {
    lines.push(`  [${check.ok ? "ok  " : "FAIL"}] ${check.name}: ${check.detail}`);
  }
  if (economics.gaps.length > 0) {
    lines.push(`gaps: ${economics.gaps.join("; ")}`);
  }
  return lines.join("\n");
}

function main(): void {
  const options = parseArgs(process.argv.slice(2));
  const directory = options.directory?.trim() || resolveFinanceStateDir().directory;
  const economics = evaluateMoomooPaperEconomics({
    directory,
    ...(options.venue ? { venue: options.venue } : {}),
  });
  process.stdout.write(
    options.json ? `${JSON.stringify(economics, null, 2)}\n` : `${render(economics)}\n`,
  );
}

const invokedDirectly =
  process.argv[1] !== undefined && path.resolve(process.argv[1]) === fileURLToPath(import.meta.url);
if (invokedDirectly) {
  main();
}

export { REPO_ROOT };
