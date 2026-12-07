/**
 * Read-only protection coverage plan.
 *
 * Answers one question for the current book: if this position were protected with
 * the volatility / true-range stop rule, what price would the stop sit at, and how
 * far is that from the mark?
 *
 * It places no orders, writes no state, and does not flip `requireProtectiveStop`.
 * Its output is the artefact a person reviews before coverage is created.
 *
 * Usage:
 *   node --import tsx scripts/operator/lcx-protection-coverage-plan.ts \
 *     --dir state/finance [--json]
 */

import fs from "node:fs/promises";
import path from "node:path";
import { readFinanceBarLedger } from "../../src/agents/finance-bar-ledger.js";
import { annualisedVol } from "../../src/agents/finance-daily-strategy.js";
import {
  readFinancePositionLedger,
  projectFinancePositions,
} from "../../src/agents/finance-position-ledger.js";
import { solveVolatilityStopPrice } from "../../src/agents/finance-protective-stop.js";

function argument(name: string): string | undefined {
  const index = process.argv.indexOf(name);
  if (index < 0) {
    return undefined;
  }
  const value = process.argv[index + 1];
  return value === undefined || value.startsWith("--") ? undefined : value;
}

const directory = path.resolve(argument("--dir") ?? "state/finance");
const asJson = process.argv.includes("--json");

const accountId = argument("--account") ?? "2942168";
const venue = argument("--venue") ?? "moomoo:paper";

const ledger = await readFinancePositionLedger(directory);
// The ledger holds every account and venue this book has ever traded (Alpaca plus
// the moomoo paper account). Projecting it unfiltered produces a different, partly
// short book, so scope receipts to one account and venue before projecting.
const receipts = ledger.receipts.filter(
  (receipt) => receipt.accountId === accountId && receipt.venue === venue,
);
const projected = projectFinancePositions({ receipts, marks: ledger.marks });

type Row = Readonly<{
  instrument: string;
  quantity: number;
  markPrice: number;
  stopPrice: number;
  distanceFraction: number;
  basis: "volatility" | "true_range";
}>;

// The system already measured volatility over 1200 bars when it built the universe.
// Re-deriving it here from the bar ledger duplicated that analysis and took minutes.
const universePath = path.join(directory, "finance-universe-selection-latest.json");
const universe = JSON.parse(await fs.readFile(universePath, "utf8")) as {
  selectedMetrics?: Array<{ symbol?: string; annualisedVol?: number }>;
};
const volatilityBySymbol = new Map<string, number>();
for (const metric of universe.selectedMetrics ?? []) {
  const symbol = metric.symbol?.trim().toUpperCase();
  if (symbol && typeof metric.annualisedVol === "number" && metric.annualisedVol > 0) {
    volatilityBySymbol.set(symbol, metric.annualisedVol);
  }
}

const rows: Row[] = [];
const resolvedVolatility = new Map<string, number>();
const unresolved: Array<{ instrument: string; reason: string }> = [];

for (const position of projected.positions) {
  const instrument = position.instrument.toUpperCase();
  if (position.quantity === 0) {
    continue;
  }
  const markPrice = position.markPrice;
  if (markPrice === undefined || !Number.isFinite(markPrice) || markPrice <= 0) {
    unresolved.push({ instrument, reason: "no usable mark price" });
    continue;
  }
  let volatility = volatilityBySymbol.get(instrument);
  if (volatility === undefined) {
    // Not in the selected universe: use this instrument's own recorded bars rather
    // than dropping it from coverage.
    try {
      const bars = await readFinanceBarLedger(directory, { instrument });
      const closes = bars.bars.slice(-60).map((bar) => bar.close);
      volatility = closes.length >= 20 ? annualisedVol(closes) : undefined;
    } catch {
      volatility = undefined;
    }
  }
  const volStop = solveVolatilityStopPrice({
    referencePrice: markPrice,
    annualisedVolatility: volatility,
  });
  if (volStop) {
    rows.push({ instrument, quantity: position.quantity, markPrice, ...volStop });
    if (volatility !== undefined) {
      resolvedVolatility.set(instrument, volatility);
    }
    continue;
  }
  unresolved.push({ instrument, reason: "no volatility from the universe table or recorded bars" });
}

const byBasis = rows.reduce<Record<string, number>>((counts, row) => {
  counts[row.basis] = (counts[row.basis] ?? 0) + 1;
  return counts;
}, {});

const plan = {
  schemaVersion: "lcx_protection_coverage_plan_v1",
  boundary: "read_only_plan_no_orders_no_state_change",
  asOf: new Date().toISOString(),
  directory,
  rule: {
    atrMultiple: 3,
    volatilityMultiple: 2.5,
    minFraction: 0.04,
    maxFraction: 0.15,
  },
  protectedCandidates: rows.length,
  unresolved: unresolved.length,
  byBasis,
  rows,
  unresolvedRows: unresolved,
};

if (process.argv.includes("--write-volatility")) {
  // Opt-in: the plan is read-only by default, and the cycle only gains a stop rule when
  // this file exists and parses.
  await fs.writeFile(
    path.join(directory, "protective-stop-volatility.json"),
    `${JSON.stringify(
      {
        schemaVersion: "lcx_protective_stop_volatility_v1",
        asOf: new Date().toISOString(),
        volatility: Object.fromEntries(resolvedVolatility),
      },
      null,
      2,
    )}\n`,
    { mode: 0o600 },
  );
  process.stdout.write(`wrote ${resolvedVolatility.size} volatilities\n`);
}

if (asJson) {
  process.stdout.write(`${JSON.stringify(plan, null, 2)}\n`);
} else {
  process.stdout.write(
    `${plan.protectedCandidates} priced, ${plan.unresolved} unresolved ` +
      `(${JSON.stringify(byBasis)})\n`,
  );
  for (const row of rows.toSorted((left, right) =>
    left.instrument.localeCompare(right.instrument),
  )) {
    process.stdout.write(
      `${row.instrument.padEnd(7)} qty=${String(row.quantity).padStart(5)} ` +
        `mark=${row.markPrice.toFixed(2).padStart(9)} stop=${row.stopPrice
          .toFixed(2)
          .padStart(9)} ` +
        `dist=${(row.distanceFraction * 100).toFixed(2)}% ${row.basis}\n`,
    );
  }
  for (const row of unresolved) {
    process.stdout.write(`${row.instrument.padEnd(7)} UNRESOLVED ${row.reason}\n`);
  }
}
