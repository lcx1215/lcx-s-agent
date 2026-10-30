#!/usr/bin/env node
/**
 * Finance mark positions.
 *
 * Operator script. Read the source for its side effects; the central harness only
 * invokes the read-only owner subset declared in tool-registry.ts.
 */
/**
 * Write price marks for every open position of one account, from an independent market data
 * source.
 *
 * Why this exists: marks were only written when an order filled, so the book's valuation was
 * always the last trade price. Every position-value comparison against broker equity then read
 * as "stale marks", and an alert that fires on every run stops being read.
 *
 * The read and the write live in `finance-position-marking.ts` so the resident scheduler runs
 * exactly the same pass this script does; this file is only the operator-facing entry point.
 *
 * Dry-run by default. `--apply` appends one mark per open instrument at the trade's own
 * timestamp, so re-running while the market is closed is a no-op rather than a new price.
 *
 * Usage:
 *   node --import tsx scripts/operator/lcx-finance-mark-positions.ts [--json] [--apply] \
 *     [--dir PATH] [--account-id ID] [--policy FILE] [--feed iex|sip]
 */

import fs from "node:fs";
import path from "node:path";
import { resolveFinanceCredentialEnv } from "../../src/agents/finance-credential-env.js";
import { readFinanceAccountPositionLedger } from "../../src/agents/finance-position-ledger.js";
import {
  readFinancePositionMarkQuotes,
  resolveFinanceMarkHeaders,
  runFinancePositionMarkingPass,
} from "../../src/agents/finance-position-marking.js";
import { createFinanceUncachedFetch } from "../../src/agents/finance-write-transport.js";

const USAGE =
  "Usage: node --import tsx scripts/operator/lcx-finance-mark-positions.ts " +
  "[--json] [--apply] [--dir PATH] [--account-id ID] [--policy FILE] [--feed iex|sip]";

const args = process.argv.slice(2);
const value = (flag: string): string | undefined => {
  const index = args.indexOf(flag);
  return index < 0 ? undefined : args[index + 1];
};
for (const arg of args) {
  if (
    !["--json", "--apply", "--dir", "--account-id", "--policy", "--feed", "--help", "-h"].includes(
      arg,
    )
  ) {
    throw new Error(`unknown argument: ${arg}\n${USAGE}`);
  }
}
if (args.includes("--help") || args.includes("-h")) {
  process.stdout.write(`${USAGE}\n`);
  process.exit(0);
}

const apply = args.includes("--apply");
const json = args.includes("--json");
const directory = path.resolve(
  value("--dir") ?? process.env.LCX_FINANCE_STATE_DIR ?? "state/finance",
);
const policyPath = value("--policy") ?? path.join(directory, "alpaca-cycle-policy.json");
const policy = fs.existsSync(policyPath)
  ? (JSON.parse(fs.readFileSync(policyPath, "utf8")) as { accountId?: string })
  : {};
const accountId = value("--account-id") ?? policy.accountId;
const venue = "alpaca:paper";
if (!accountId?.trim()) {
  throw new Error("account id required (--account-id or policy accountId)");
}

const env = resolveFinanceCredentialEnv({
  ...process.env,
  LCX_FINANCE_STATE_DIR: directory,
});
// A declared feed wins over the default: SIP carries extended-hours prints that IEX does not,
// and marking a book from the wrong feed is how a mark ends up at yesterday's close.
const feed = value("--feed") ?? String(env.ALPACA_DATA_FEED ?? "").trim();
const resolvedFeed = feed === "" ? "iex" : feed;
if (resolvedFeed !== "iex" && resolvedFeed !== "sip") {
  throw new Error(`--feed must be iex or sip, received: ${resolvedFeed}`);
}
const headers = resolveFinanceMarkHeaders(env);
if (headers === undefined) {
  throw new Error("Alpaca data credentials are required to read quotes");
}

const written = apply
  ? await runFinancePositionMarkingPass(directory, {
      accountId,
      venue,
      feed: resolvedFeed,
      headers,
      read: createFinanceUncachedFetch({ directory }),
    })
  : null;

const dryRun =
  written === null
    ? await (async () => {
        const ledger = await readFinanceAccountPositionLedger(directory, { accountId, venue });
        const openInstruments = ledger.ledger.positions
          .filter((position) => Math.abs(position.quantity) > 1e-9)
          .map((position) => position.instrument)
          .toSorted();
        const observed = await readFinancePositionMarkQuotes(openInstruments, {
          feed: resolvedFeed,
          headers,
          read: createFinanceUncachedFetch({ directory }),
        });
        return { openInstruments, observed };
      })()
    : null;

const receipt = {
  ok: written === null || written.status !== "unavailable",
  boundary: "local_position_ledger_and_read_only_market_data_no_orders_no_live_execution",
  directory,
  accountId,
  venue,
  feed: resolvedFeed,
  apply,
  openInstrumentCount: written?.openInstruments.length ?? dryRun?.openInstruments.length ?? 0,
  quotes: {
    found: written?.quotes.found ?? dryRun?.observed.quotes.length ?? 0,
    missing: written?.quotes.missing.length ?? dryRun?.observed.missing.length ?? 0,
    unsupported: written?.quotes.unsupported.length ?? dryRun?.observed.unsupported.length ?? 0,
  },
  ...(written === null
    ? {}
    : {
        status: written.status,
        marked: {
          appended: written.marked.filter((item) => item.appended).length,
          unchanged: written.marked.filter((item) => !item.appended).length,
          missingQuote: written.missingQuote.length,
          ignored: written.ignoredInstruments.length,
          rejected: written.rejected.length,
          skippedOlder: written.skippedOlderMarks.length,
        },
      }),
  missingInstruments: (written?.quotes.missing ?? dryRun?.observed.missing ?? []).slice(0, 20),
  omittedMissingCount: Math.max(
    0,
    (written?.quotes.missing.length ?? dryRun?.observed.missing.length ?? 0) - 20,
  ),
  unsupportedInstruments: written?.quotes.unsupported ?? dryRun?.observed.unsupported ?? [],
  /** Enough of the priced set to check the mapping against another source by eye. */
  sampleQuotes: (written === null ? dryRun?.observed.quotes : [])?.slice(0, 10),
  ...(written === null
    ? { rejected: [] as { instrument: string; reason: string }[] }
    : { rejected: written.rejected }),
  ...(written?.diagnostic === undefined ? {} : { diagnostic: written.diagnostic }),
  liveTouched: false,
  ordersPlaced: 0,
};

if (json) {
  process.stdout.write(`${JSON.stringify(receipt)}\n`);
} else {
  const lines = [
    `mark positions: ${accountId} @ ${venue}（feed=${resolvedFeed}，${apply ? "apply" : "dry-run"}）`,
    `未平仓标的 ${receipt.openInstrumentCount}；取到价格 ${receipt.quotes.found}，缺价 ${receipt.quotes.missing}，不支持 ${receipt.quotes.unsupported}`,
  ];
  if (written === null) {
    lines.push("dry-run：加 --apply 才会写入 mark");
  } else if (written.status === "unavailable") {
    lines.push(`未写入：${written.diagnostic ?? "unavailable"}`);
  } else {
    lines.push(
      `写入 mark：新增 ${receipt.marked?.appended ?? 0}，已存在 ${receipt.marked?.unchanged ?? 0}，` +
        `早于现有 mark 跳过 ${receipt.marked?.skippedOlder ?? 0}，被拒 ${receipt.marked?.rejected ?? 0}`,
    );
  }
  lines.push("边界：只写本地账本的 mark；不读持仓账户、不下单、不改配置。");
  process.stdout.write(`${lines.join("\n")}\n`);
}
