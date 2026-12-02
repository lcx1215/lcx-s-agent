#!/usr/bin/env node
/**
 * Finance reconcile positions.
 *
 * Operator script. Read the source for its side effects; the central harness only
 * invokes the read-only owner subset declared in tool-registry.ts.
 */
/**
 * Reconcile the position ledger to the broker after a manual liquidation the system never saw.
 *
 * Dry-run by default. It reads the broker's current positions and the account-scoped receipt
 * projection, then reports the delta per instrument. `--apply` appends an auditable
 * `manual_broker_reconciliation` adjustment for each delta. It never fabricates a fill, a
 * venue reference or a realized PnL; the projection refuses a delta that would flip the sign.
 */
import fs from "node:fs";
import path from "node:path";
import { resolveFinanceCredentialEnv } from "../../src/agents/finance-credential-env.js";
import {
  appendFinancePositionAdjustment,
  readFinanceAccountPositionLedger,
} from "../../src/agents/finance-position-ledger.js";
import { createFinanceUncachedFetch } from "../../src/agents/finance-write-transport.js";

const args = process.argv.slice(2);
const value = (flag: string): string | undefined => {
  const index = args.indexOf(flag);
  return index < 0 ? undefined : args[index + 1];
};
const apply = args.includes("--apply");
const directory = path.resolve(
  value("--dir") ?? process.env.LCX_FINANCE_STATE_DIR ?? "state/finance",
);
const policyPath = value("--policy") ?? path.join(directory, "alpaca-cycle-policy.json");
const policy = JSON.parse(fs.readFileSync(policyPath, "utf8")) as { accountId?: string };
const accountId = value("--account-id") ?? policy.accountId;
const venue = value("--venue") ?? "alpaca:paper";
if (!accountId?.trim()) {
  throw new Error("account id required (--account-id or policy accountId)");
}

const env = resolveFinanceCredentialEnv({
  ...process.env,
  LCX_FINANCE_STATE_DIR: directory,
}) as Record<string, unknown>;
const headers = {
  "APCA-API-KEY-ID": String((env.ALPACA_API_KEY_ID as string | undefined) ?? "").trim(),
  "APCA-API-SECRET-KEY": String((env.ALPACA_API_SECRET_KEY as string | undefined) ?? "").trim(),
  accept: "application/json",
};
const read = createFinanceUncachedFetch({ directory });
const response = await read("https://paper-api.alpaca.markets/v2/positions", {
  headers,
  signal: AbortSignal.timeout(20_000),
});
if (response.status !== 200) {
  throw new Error(`broker positions read failed: HTTP ${response.status}`);
}
const broker = new Map(
  (JSON.parse(response.body) as Array<Record<string, string>>).map((position) => [
    position.symbol,
    Number(position.qty),
  ]),
);
const ledger = await readFinanceAccountPositionLedger(directory, { accountId, venue });
const observedAt = new Date().toISOString();
const deltas: Array<{
  instrument: string;
  ledgerQuantity: number;
  brokerQuantity: number;
  quantityDelta: number;
}> = [];
const brokerOnly: string[] = [];
for (const position of ledger.ledger.positions) {
  if (position.quantity === 0) {
    continue;
  }
  const brokerQuantity = broker.get(position.instrument);
  if (brokerQuantity === undefined) {
    deltas.push({
      instrument: position.instrument,
      ledgerQuantity: position.quantity,
      brokerQuantity: 0,
      quantityDelta: -position.quantity,
    });
  } else if (Math.abs(brokerQuantity - position.quantity) > 1e-9) {
    deltas.push({
      instrument: position.instrument,
      ledgerQuantity: position.quantity,
      brokerQuantity,
      quantityDelta: brokerQuantity - position.quantity,
    });
  }
}
for (const instrument of broker.keys()) {
  if (!ledger.ledger.positions.some((position) => position.instrument === instrument)) {
    brokerOnly.push(instrument);
  }
}
console.log(
  JSON.stringify(
    {
      apply,
      accountId,
      venue,
      observedAt,
      ledgerPositionCount: ledger.ledger.positions.filter((p) => p.quantity !== 0).length,
      brokerPositionCount: broker.size,
      deltas,
      // Broker-only inventory is unmanaged, not a phantom ledger position; the existing
      // historical-position-maintenance path owns it and this script leaves it untouched.
      brokerOnly,
    },
    null,
    2,
  ),
);
if (!apply) {
  console.log("dry-run: pass --apply to append the reconciliation adjustments");
  process.exit(0);
}
for (const item of deltas) {
  const result = await appendFinancePositionAdjustment(directory, {
    schemaVersion: "lcx_finance_position_adjustment_v1",
    // Unique per source->target transition, not just per target: `:to:0` alone collides when a
    // later position is flattened to 0 from a different starting quantity, and the append-only
    // ledger then refuses the second write. After a successful apply the source becomes the
    // target, so a re-run has no delta and cannot double-apply.
    adjustmentId: `manual-broker-reconciliation:${accountId}:${item.instrument}:from:${item.ledgerQuantity}:to:${item.brokerQuantity}`,
    accountId,
    venue,
    instrument: item.instrument,
    quantityDelta: item.quantityDelta,
    reason: "manual_broker_reconciliation",
    evidenceRef: `alpaca:paper/positions@${observedAt}`,
    recordedAt: observedAt,
  });
  console.log("appended", item.instrument, item.quantityDelta, result.appended);
}
