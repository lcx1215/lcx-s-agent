// GATE (memory/finance-system-map.md G4 G7): the single place that resolves which venue the
// resident scheduler's NEXT cycle trades against. `fire()` calls `applyMoomooVenueSwitch` once
// per attempt and reassigns `context.options.extraArgs` in place, so every existing reader of
// that array (idle reconciliation, the day/night child argv, the research preflight's venue
// detection) picks up the switch automatically. There is deliberately no second field: adding
// one would create two sources of truth for "which venue is active" (the bug class G4 exists to
// prevent).
//
// What this module does NOT do, by design: it never grants Live authority. The execution-safety
// gate still refuses Live unless LCX_FINANCE_LIVE_EXECUTION=1 was set when the resident process
// started (an env var baked in at launch, unarmable at runtime). `paperProofForLive` in
// scripts/operator/lcx-finance-daily-cycle.ts no longer requires a proven paper rule or a 60-day
// paper track record (removed 2026-12-03 by explicit user direction); it now only computes a
// time-based capital ramp. Flipping this switch to "moomoo:live" on an unarmed process still
// changes nothing: the next cycle still runs on moomoo:paper, because the arm
// check happens downstream of this file and is independent of it. This switch only removes the
// NEED TO RESTART THE RESIDENT PROCESS to move between venues once a process is already armed,
// or to move a venue between paper and live monitoring-only states; it is not, and must never
// become, a second way to authorize Live.
import fs from "node:fs";
import path from "node:path";
import { z } from "zod";

export const FINANCE_VENUE_SWITCH_FILENAME = "moomoo-venue-switch.json";
export const FINANCE_VENUE_SWITCH_LOG_FILENAME = "moomoo-venue-switch-log.jsonl";

const financeVenueSwitchSchema = z
  .object({
    schemaVersion: z.literal("lcx_finance_venue_switch_v1"),
    venue: z.enum(["moomoo:paper", "moomoo:live"]),
    setAt: z.string().datetime(),
    setBy: z.string().trim().min(1),
    reason: z.string().trim().min(1),
  })
  .strict();

export type FinanceVenueSwitch = z.infer<typeof financeVenueSwitchSchema>;

/**
 * Read the standing override, if one is on file. Any read failure (absent, malformed,
 * unparsable) fails safe to `undefined`, meaning the resident process keeps the venue it was
 * started with -- the override is strictly additive, never a new way to lose track of which
 * venue is active.
 */
export function readMoomooVenueSwitch(directory: string): FinanceVenueSwitch | undefined {
  try {
    const parsed = JSON.parse(
      fs.readFileSync(path.join(directory, FINANCE_VENUE_SWITCH_FILENAME), "utf8"),
    );
    return financeVenueSwitchSchema.parse(parsed);
  } catch {
    return undefined;
  }
}

/**
 * Pure: given the scheduler's baked-in startup args and an optional switch, return the args the
 * next cycle should use. Absent a switch, or a switch whose venue already matches, returns the
 * SAME array reference (no new object), so a caller can tell "nothing changed" without a deep
 * comparison and a no-op switch never shows up as log noise.
 */
export function applyMoomooVenueSwitch(
  extraArgs: readonly string[],
  switchTo: FinanceVenueSwitch | undefined,
): readonly string[] {
  if (!switchTo) {
    return extraArgs;
  }
  const venueIndex = extraArgs.indexOf("--venue");
  const currentVenue = venueIndex < 0 ? undefined : extraArgs[venueIndex + 1];
  // Only a process already pointed at some form of moomoo may be switched; this never turns a
  // paper/alpaca process into a moomoo one, and never invents a --venue flag that was not there.
  if (
    venueIndex < 0 ||
    (currentVenue !== "moomoo" && currentVenue !== "moomoo:paper" && currentVenue !== "moomoo:live")
  ) {
    return extraArgs;
  }
  if (currentVenue === switchTo.venue) {
    return extraArgs;
  }
  const next = [...extraArgs];
  next[venueIndex + 1] = switchTo.venue;
  const modeIndex = next.indexOf("--moomoo-mode");
  const resolvedMode = switchTo.venue === "moomoo:live" ? "live" : "paper";
  if (modeIndex < 0) {
    next.push("--moomoo-mode", resolvedMode);
  } else {
    next[modeIndex + 1] = resolvedMode;
  }
  return next;
}

/**
 * Write the override and append an audit line. `reason` is required and freeform: it is the
 * operator's own record of why, since this file is the only standing evidence of a venue change
 * that happened without a process restart.
 */
export function writeMoomooVenueSwitch(
  directory: string,
  input: {
    venue: "moomoo:paper" | "moomoo:live";
    setBy: string;
    reason: string;
    now?: () => number;
  },
): FinanceVenueSwitch {
  const record = financeVenueSwitchSchema.parse({
    schemaVersion: "lcx_finance_venue_switch_v1",
    venue: input.venue,
    setAt: new Date((input.now ?? Date.now)()).toISOString(),
    setBy: input.setBy,
    reason: input.reason,
  });
  fs.mkdirSync(directory, { recursive: true });
  fs.writeFileSync(
    path.join(directory, FINANCE_VENUE_SWITCH_FILENAME),
    `${JSON.stringify(record, null, 2)}\n`,
    { mode: 0o600 },
  );
  fs.appendFileSync(
    path.join(directory, FINANCE_VENUE_SWITCH_LOG_FILENAME),
    `${JSON.stringify(record)}\n`,
    { mode: 0o600 },
  );
  return record;
}
