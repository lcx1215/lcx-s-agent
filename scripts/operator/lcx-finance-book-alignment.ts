/**
 * Book-vs-rules alignment: the single surface that answers "does what the rules intend
 * match what the book actually holds?" for every instrument, with the realized P&L that
 * instrument has produced and the strategy-method benchmark summary alongside it.
 *
 * The harness could already read the rules and the book separately, but nothing put them
 * side by side, so "today short X, tomorrow long Y, hold Z" could not be checked in one
 * place. This operator is read-only: it reads the strategy-rule ledger, the per-instrument
 * P&L surface and the benchmark receipt, and writes only its own latest snapshot.
 *
 * Usage:
 *   node --import tsx scripts/operator/lcx-finance-book-alignment.ts --json [--dir PATH]
 */

import fs from "node:fs";
import path from "node:path";
import { readFinanceStrategyRuleLedger } from "../../src/agents/finance-strategy-rule-ledger.js";

const USAGE =
  "Usage: node --import tsx scripts/operator/lcx-finance-book-alignment.ts [--json] [--dir PATH]";
const PNL_BASENAME = "per-instrument-pnl-latest.json";
const BENCHMARK_BASENAME = "strategy-method-benchmark-latest.json";
const LATEST_BASENAME = "book-alignment-latest.json";

type Options = Readonly<{ directory: string; json: boolean; help: boolean }>;

function parseArgs(argv: readonly string[]): Options {
  let directory = path.resolve(process.cwd(), "state", "finance");
  let json = false;
  let help = false;
  for (let index = 0; index < argv.length; index += 1) {
    const arg = argv[index];
    if (arg === "--dir") {
      const value = argv[index + 1];
      if (!value) {
        throw new Error("--dir requires a path");
      }
      directory = path.resolve(value);
      index += 1;
    } else if (arg === "--json") {
      json = true;
    } else if (arg === "--help" || arg === "-h") {
      help = true;
    } else {
      throw new Error(`unknown argument: ${arg}`);
    }
  }
  return { directory, json, help };
}

/** Rule form -> the side the rule intends. `cross_asset_trend` is long-or-cash by design. */
function intendedSideForForm(form: string): "long" | "short" | "long_or_cash" | null {
  if (form === "intraday_opening_range_breakout") {
    return "long";
  }
  if (form === "intraday_opening_range_breakdown") {
    return "short";
  }
  if (form === "cross_asset_trend") {
    return "long_or_cash";
  }
  return null;
}

function actualSideForQuantity(quantity: number): "long" | "short" | "flat" {
  if (quantity > 1e-6) {
    return "long";
  }
  if (quantity < -1e-6) {
    return "short";
  }
  return "flat";
}

type PnlRow = Readonly<{
  rule: string;
  instrument: string;
  netQty: number;
  netCash: number;
  closed: boolean;
}>;

function readJsonObject<T>(filePath: string): T | undefined {
  try {
    return JSON.parse(fs.readFileSync(filePath, "utf8")) as T;
  } catch {
    return undefined;
  }
}

function round(value: number, digits: number): number {
  const factor = 10 ** digits;
  return Math.round(value * factor) / factor;
}

function benchmarkSummary(
  receipt: Record<string, unknown> | undefined,
): Record<string, unknown> | undefined {
  if (!receipt) {
    return undefined;
  }
  return {
    status: receipt.status ?? null,
    boundary: receipt.boundary ?? null,
    methods: receipt.portfolio ? Object.keys(receipt.portfolio as object) : [],
    checks: receipt.checks ?? null,
    frozenRule: receipt.frozenRule ?? null,
  };
}

async function main(): Promise<void> {
  const options = parseArgs(process.argv.slice(2));
  if (options.help) {
    process.stdout.write(`${USAGE}\n`);
    return;
  }
  const pnl = readJsonObject<{ rows?: PnlRow[] }>(path.join(options.directory, PNL_BASENAME));
  const benchmark = readJsonObject<Record<string, unknown>>(
    path.join(options.directory, BENCHMARK_BASENAME),
  );
  if (!pnl) {
    const receipt = {
      ok: false,
      boundary: "research_only",
      error: "per_instrument_pnl_missing",
      hint: "run scripts/operator/lcx-finance-per-instrument-pnl.ts --json first",
      directory: options.directory,
    };
    process.stdout.write(`${JSON.stringify(receipt)}\n`);
    process.exitCode = 1;
    return;
  }

  const rules = await readFinanceStrategyRuleLedger(options.directory);
  const activeRules = rules.ledger.rules.filter((rule) => rule.state === "active");
  const intendedByInstrument = new Map<string, Set<string>>();
  const intendedRuleIds = new Map<string, Set<string>>();
  for (const rule of activeRules) {
    const side = intendedSideForForm(rule.form);
    if (!side) {
      continue;
    }
    for (const instrument of rule.instruments) {
      const key = instrument.trim().toUpperCase();
      if (!key) {
        continue;
      }
      if (!intendedByInstrument.has(key)) {
        intendedByInstrument.set(key, new Set());
        intendedRuleIds.set(key, new Set());
      }
      intendedByInstrument.get(key)!.add(side);
      intendedRuleIds.get(key)!.add(rule.ruleId);
    }
  }
  // A position whose instrument was named by a *retired* rule is expected history, not
  // a defect: the book keeps what an old rule bought. Only a side that contradicts an
  // *active* rule is actionable.
  const retiredInstruments = new Set<string>();
  for (const rule of rules.ledger.rules) {
    if (rule.state !== "retired") {
      continue;
    }
    for (const instrument of rule.instruments) {
      const key = instrument.trim().toUpperCase();
      if (key) {
        retiredInstruments.add(key);
      }
    }
  }

  const quantityByInstrument = new Map<string, number>();
  const realizedByInstrument = new Map<string, number>();
  for (const row of pnl.rows ?? []) {
    const key = row.instrument.trim().toUpperCase();
    quantityByInstrument.set(key, (quantityByInstrument.get(key) ?? 0) + row.netQty);
    if (row.closed) {
      realizedByInstrument.set(key, (realizedByInstrument.get(key) ?? 0) + row.netCash);
    }
  }

  const instruments = new Set<string>([
    ...intendedByInstrument.keys(),
    ...quantityByInstrument.keys(),
  ]);
  const rows = [...instruments]
    .map((instrument) => {
      const quantity = round(quantityByInstrument.get(instrument) ?? 0, 4);
      const actualSide = actualSideForQuantity(quantity);
      const intendedSides = [
        ...(intendedByInstrument.get(instrument) ?? new Set<string>()),
      ].toSorted();
      const ruleIds = [...(intendedRuleIds.get(instrument) ?? new Set<string>())].toSorted();
      // A flat book is not a conflict: the rule simply has no open position. A live
      // position whose side contradicts every rule that names the instrument is.
      const sideMatches = intendedSides.some((side) =>
        side === "long_or_cash" ? actualSide === "long" : side === actualSide,
      );
      // Classification, not a boolean: a flat book and a retired-rule leftover are
      // normal states, and only `contradiction` needs action.
      const classification =
        intendedSides.length > 0
          ? actualSide === "flat"
            ? "flat_no_position"
            : sideMatches
              ? "aligned"
              : "contradiction"
          : actualSide === "flat"
            ? "flat_no_position"
            : retiredInstruments.has(instrument)
              ? "deprecated_position"
              : "orphan_position";
      return {
        instrument,
        classification,
        // `aligned` is retained for readers that only want the boolean; it is true for
        // both normal states so a flat/retired book never reads as a conflict.
        aligned: classification === "aligned" || classification === "flat_no_position",
        intendedSides,
        ruleIds,
        actualQty: quantity,
        actualSide,
        realizedPnl: round(realizedByInstrument.get(instrument) ?? 0, 2),
      };
    })
    .toSorted(
      (a, b) =>
        Number(a.classification === "contradiction") -
          Number(b.classification === "contradiction") || a.instrument.localeCompare(b.instrument),
    );

  const contradictions = rows.filter((row) => row.classification === "contradiction");
  const byClassification = {
    aligned: rows.filter((row) => row.classification === "aligned").length,
    contradiction: contradictions.length,
    deprecated_position: rows.filter((row) => row.classification === "deprecated_position").length,
    orphan_position: rows.filter((row) => row.classification === "orphan_position").length,
    flat_no_position: rows.filter((row) => row.classification === "flat_no_position").length,
  };
  const receipt = {
    ok: true,
    boundary: "research_only",
    directory: options.directory,
    observedAt: new Date().toISOString(),
    activeRuleIds: activeRules.map((rule) => rule.ruleId),
    instrumentCount: rows.length,
    byClassification,
    // Alignment is observability, not a trading precondition: the system deliberately
    // keeps a long book history, so retired-rule leftovers and unrouted positions are
    // expected. Only `contradiction` needs action.
    interpretation:
      "Alignment is observability, not a trading precondition. aligned and flat_no_position are normal. deprecated_position (from a retired rule) and orphan_position (no active rule names it) are expected book history and must not block trading. contradiction is the only actionable class: the book holds a side that an active rule names the opposite way.",
    contradictionCount: contradictions.length,
    rows,
    perInstrumentPnl: {
      closedRealizedPnl: pnl.rows
        ? round(
            pnl.rows.filter((row) => row.closed).reduce((total, row) => total + row.netCash, 0),
            2,
          )
        : 0,
      rows: pnl.rows?.length ?? 0,
    },
    strategyBenchmark: benchmarkSummary(benchmark),
    // Explicitly not a trading authority: this surface only reports intent vs book.
    liveTouched: false,
    providerConfigTouched: false,
    protectedMemoryTouched: false,
  };

  const latestPath = path.join(options.directory, LATEST_BASENAME);
  try {
    fs.writeFileSync(latestPath, `${JSON.stringify(receipt, null, 2)}\n`, { mode: 0o600 });
  } catch (error) {
    (receipt as { latestWriteError?: string }).latestWriteError = String(error).slice(0, 300);
  }

  if (options.json) {
    process.stdout.write(`${JSON.stringify(receipt)}\n`);
    return;
  }
  process.stdout.write(
    `book alignment: ${receipt.instrumentCount} instruments — ` +
      `${byClassification.aligned} aligned, ${byClassification.contradiction} contradiction, ` +
      `${byClassification.deprecated_position} deprecated, ${byClassification.orphan_position} orphan, ` +
      `${byClassification.flat_no_position} flat\n`,
  );
  for (const row of contradictions.slice(0, 20)) {
    process.stdout.write(
      `${row.instrument} intended=${row.intendedSides.join(",") || "none"} actual=${row.actualSide} qty=${row.actualQty}\n`,
    );
  }
}

try {
  await main();
} catch (error) {
  const message = error instanceof Error ? error.message : String(error);
  process.stderr.write(`book alignment failed: ${message}\n`);
  process.stdout.write(
    `${JSON.stringify({ ok: false, boundary: "research_only", error: message })}\n`,
  );
  process.exitCode = 1;
}
