import { buildFinanceExecutionReceipt } from "./finance-execution-adapter.js";
import {
  readFinanceExecutionSafetyClaims,
  reconcileFinanceExecutionClaims,
} from "./finance-execution-safety.js";
import {
  appendFinanceExecutionReceipt,
  appendFinancePositionMark,
  readFinancePositionRecords,
  type FinancePositionMark,
} from "./finance-position-ledger.js";
import { stableStringify } from "./stable-stringify.js";

/** Replay durable terminal receipts into the existing SQLite ledger, never replay an order.
 * Read-only journal snapshot: a concurrent incomplete append fails the snapshot as a whole.
 * An optional controller resolver first reconciles pending claims under the dispatch lock.
 * Absent that resolver, this restores delivery only and leaves unknown outcomes blocked. */
export async function recoverConfirmedFinanceExecutions(params: {
  safetyStateDir: string;
  accountId: string;
  venue: string;
  ledgerDir: string;
  signal?: AbortSignal;
  resolvePending?: Parameters<typeof reconcileFinanceExecutionClaims>[0]["resolve"];
}) {
  const result = {
    replayed: [] as string[],
    alreadyRecorded: [] as string[],
    pendingReconciliation: [] as string[],
    legacyUnsupported: [] as string[],
    noFill: [] as string[],
    failures: [] as { claimId: string; reason: string }[],
  };
  let claims;
  if (params.resolvePending) {
    try {
      await reconcileFinanceExecutionClaims({
        stateDir: params.safetyStateDir,
        accountId: params.accountId,
        venue: params.venue,
        signal: params.signal,
        resolve: params.resolvePending,
      });
    } catch (error) {
      // Broker recovery can fail while locally confirmed receipts remain valid.
      // Keep the failure blocking execution, then deliver verified local results.
      // The cause is retained only as a bounded error code: "unavailable" alone cannot
      // be diagnosed, but a raw broker message can carry endpoints, identifiers or
      // other details that must not cross into the feedback boundary.
      const failureCode =
        error instanceof Error &&
        "code" in error &&
        typeof (error as NodeJS.ErrnoException).code === "string"
          ? (error as NodeJS.ErrnoException).code
          : null;
      result.failures.push({
        claimId: "pending",
        reason: params.signal?.aborted
          ? "recovery_cancelled"
          : failureCode
            ? `pending_execution_resolution_unavailable: ${failureCode}`
            : "pending_execution_resolution_unavailable",
      });
      if (params.signal?.aborted) {
        return result;
      }
    }
  }
  try {
    claims = await readFinanceExecutionSafetyClaims({
      stateDir: params.safetyStateDir,
      accountId: params.accountId,
      venue: params.venue,
      signal: params.signal,
    });
  } catch {
    result.failures.push({ claimId: "snapshot", reason: "journal_snapshot_unavailable" });
    return result;
  }
  let marks: FinancePositionMark[] | undefined;
  for (const claim of claims) {
    if (params.signal?.aborted) {
      result.failures.push({ claimId: claim.id, reason: "recovery_cancelled" });
      break;
    }
    if (claim.status === "reserved" || claim.status === "unknown") {
      result.pendingReconciliation.push(claim.id);
      continue;
    }
    if (
      claim.status === "not_started" ||
      claim.status === "rejected" ||
      claim.status === "operator_retired"
    ) {
      continue;
    }
    const { binding, receipt, fill, adapterKind } = claim;
    if (!binding || !receipt || !fill || !adapterKind || !receipt.accountId) {
      result.legacyUnsupported.push(claim.id);
      continue;
    }
    try {
      if (
        binding.accountId !== params.accountId ||
        binding.venue !== params.venue ||
        receipt.accountId !== params.accountId ||
        receipt.venue !== params.venue ||
        !["paper", "venue"].includes(adapterKind) ||
        (claim.receiptIdentityVersion !== undefined &&
          claim.receiptIdentityVersion !== "account-v1") ||
        !Number.isFinite(Date.parse(receipt.recordedAt)) ||
        (adapterKind === "venue" &&
          (typeof fill.terminalOrderIdentity?.terminal !== "boolean" ||
            !fill.terminalOrderIdentity.terminal))
      ) {
        throw new Error("binding");
      }
      const expected = buildFinanceExecutionReceipt({
        intent: binding.intent,
        adapter: { id: binding.adapterId, venue: binding.venue, kind: adapterKind },
        fill,
        recordedAt: receipt.recordedAt,
        accountId: binding.accountId,
        identityVersion: claim.receiptIdentityVersion ?? "legacy",
      });
      if (stableStringify(expected) !== stableStringify(receipt)) {
        throw new Error("receipt conflict");
      }
      if (fill.filledQuantity === 0 && adapterKind === "venue") {
        result.noFill.push(claim.id);
        continue;
      }
      const appended = await appendFinanceExecutionReceipt(params.ledgerDir, expected);
      (appended.appended ? result.replayed : result.alreadyRecorded).push(claim.id);
      if (fill.filledQuantity > 0) {
        // Receipt delivery is incomplete without the original fill-price projection.
        // A delayed old fill must never supersede an already newer market/fill mark.
        marks ??= [...(await readFinancePositionRecords(params.ledgerDir)).marks];
        const covered = marks.some(
          (mark) =>
            mark.instrument === expected.instrument &&
            Date.parse(mark.at) >= Date.parse(fill.filledAt) &&
            Date.parse(mark.at) <= Date.now(),
        );
        if (!covered) {
          params.signal?.throwIfAborted();
          const mark = {
            instrument: expected.instrument,
            price: fill.fillPrice,
            at: fill.filledAt,
          };
          await appendFinancePositionMark(params.ledgerDir, mark);
          marks.push(mark);
        }
      }
    } catch {
      result.failures.push({ claimId: claim.id, reason: "confirmed_receipt_delivery_pending" });
    }
  }
  return result;
}
