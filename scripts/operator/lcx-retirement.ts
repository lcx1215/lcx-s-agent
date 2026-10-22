/**
 * A record of what was retired, when, why, and how its absence was proven.
 *
 * Retirement used to leave no trace: deleted branches survived only in the operator's
 * memory of the session, restarted services silently dropped old code, and dead plists
 * sat on disk indistinguishable from live ones. Anyone arriving later could not tell a
 * retired thing from a broken one — the same shape as "读不到 ≠ 不存在", one level up.
 *
 * Append-only by design: a retirement is never edited, only superseded by a newer entry.
 * Every entry states its verification — what was actually checked — because "retired"
 * without a proof is just a claim.
 */

import { appendFileSync, existsSync, readFileSync, writeFileSync } from "node:fs";
import { join } from "node:path";

const LEDGER_PATH = join(
  "/Users/liuchengxu/Desktop/lcx-s-openclaw",
  "state",
  "finance",
  "retirement-ledger.jsonl",
);

export const RETIREMENT_KINDS = [
  "branch",
  "plist",
  "state_root",
  "code_path",
  "config_key",
  "process",
] as const;
export type RetirementKind = (typeof RETIREMENT_KINDS)[number];

export const RETIREMENT_RESULTS = [
  /** Checked and gone: the object no longer exists where it lived. */
  "verified_absent",
  /** Checked and superseded: a newer owner carries the responsibility now. */
  "verified_superseded",
  /** Content preserved elsewhere; removing the local copy loses nothing. */
  "verified_preserved_elsewhere",
] as const;
export type RetirementResult = (typeof RETIREMENT_RESULTS)[number];

export type RetirementEntry = Readonly<{
  retiredAt: string;
  kind: RetirementKind;
  /** Exact identifier: branch name, plist file name, path, or process label. */
  target: string;
  reason: string;
  /** What was actually checked to prove the retirement. */
  verification: string;
  result: RetirementResult;
  /** Optional supporting fact: a surviving sha, a replacement owner, a backup path. */
  evidence?: string;
}>;

export function parseRetirementEntry(value: unknown): RetirementEntry | null {
  if (typeof value !== "object" || value === null) {
    return null;
  }
  const record = value as Record<string, unknown>;
  if (
    typeof record.retiredAt !== "string" ||
    !Number.isFinite(Date.parse(record.retiredAt)) ||
    !RETIREMENT_KINDS.includes(record.kind as RetirementKind) ||
    typeof record.target !== "string" ||
    !record.target.trim() ||
    typeof record.reason !== "string" ||
    !record.reason.trim() ||
    typeof record.verification !== "string" ||
    !record.verification.trim() ||
    !RETIREMENT_RESULTS.includes(record.result as RetirementResult)
  ) {
    return null;
  }
  return {
    retiredAt: record.retiredAt,
    kind: record.kind as RetirementKind,
    target: record.target,
    reason: record.reason,
    verification: record.verification,
    result: record.result as RetirementResult,
    ...(typeof record.evidence === "string" && record.evidence.trim()
      ? { evidence: record.evidence }
      : {}),
  };
}

export function appendRetirement(entry: RetirementEntry, ledgerPath: string = LEDGER_PATH): void {
  const parsed = parseRetirementEntry(entry);
  if (parsed === null) {
    throw new Error("retirement entry failed validation");
  }
  if (!existsSync(ledgerPath)) {
    writeFileSync(ledgerPath, "", "utf8");
  }
  appendFileSync(ledgerPath, `${JSON.stringify(parsed)}\n`, "utf8");
}

export function readRetirements(ledgerPath: string = LEDGER_PATH): readonly RetirementEntry[] {
  try {
    return readFileSync(ledgerPath, "utf8")
      .split("\n")
      .filter((line) => line.trim())
      .map((line) => parseRetirementEntry(JSON.parse(line)))
      .filter((entry): entry is RetirementEntry => entry !== null);
  } catch {
    return [];
  }
}

/** Is this target already retired? Answers the question the ledger exists for. */
export function findRetirement(
  target: string,
  ledgerPath: string = LEDGER_PATH,
): RetirementEntry | null {
  const matches = readRetirements(ledgerPath).filter((entry) => entry.target === target);
  return matches.at(-1) ?? null;
}
