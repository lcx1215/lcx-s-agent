import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { afterEach, describe, expect, it } from "vitest";
import {
  applyMoomooVenueSwitch,
  FINANCE_VENUE_SWITCH_FILENAME,
  FINANCE_VENUE_SWITCH_LOG_FILENAME,
  readMoomooVenueSwitch,
  writeMoomooVenueSwitch,
} from "./finance-venue-switch.js";

const dirs: string[] = [];
afterEach(async () => {
  await Promise.all(
    dirs.splice(0).map((dir) => fs.promises.rm(dir, { recursive: true, force: true })),
  );
});
function tmp(): string {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), "finance-venue-switch-"));
  dirs.push(dir);
  return dir;
}

describe("applyMoomooVenueSwitch", () => {
  it("returns the same array reference when there is no switch", () => {
    const args = ["--venue", "moomoo:paper", "--place"];
    expect(applyMoomooVenueSwitch(args, undefined)).toBe(args);
  });

  it("returns the same reference when the switch already matches the running venue", () => {
    const args = ["--venue", "moomoo:paper", "--place"];
    const switchTo = {
      schemaVersion: "lcx_finance_venue_switch_v1" as const,
      venue: "moomoo:paper" as const,
      setAt: "2026-12-02T00:00:00.000Z",
      setBy: "user",
      reason: "noop",
    };
    expect(applyMoomooVenueSwitch(args, switchTo)).toBe(args);
  });

  it("rewrites --venue and --moomoo-mode to live, inserting the mode flag if absent", () => {
    const args = ["--venue", "moomoo:paper", "--place"];
    const switchTo = {
      schemaVersion: "lcx_finance_venue_switch_v1" as const,
      venue: "moomoo:live" as const,
      setAt: "2026-12-02T00:00:00.000Z",
      setBy: "user",
      reason: "go live",
    };
    const next = applyMoomooVenueSwitch(args, switchTo);
    expect(next).not.toBe(args);
    expect(next).toEqual(["--venue", "moomoo:live", "--place", "--moomoo-mode", "live"]);
    // The original array is never mutated.
    expect(args).toEqual(["--venue", "moomoo:paper", "--place"]);
  });

  it("updates an existing --moomoo-mode flag in place rather than duplicating it", () => {
    const args = ["--venue", "moomoo:live", "--moomoo-mode", "live", "--place"];
    const switchTo = {
      schemaVersion: "lcx_finance_venue_switch_v1" as const,
      venue: "moomoo:paper" as const,
      setAt: "2026-12-02T00:00:00.000Z",
      setBy: "user",
      reason: "back to paper",
    };
    expect(applyMoomooVenueSwitch(args, switchTo)).toEqual([
      "--venue",
      "moomoo:paper",
      "--moomoo-mode",
      "paper",
      "--place",
    ]);
  });

  it("never touches a non-moomoo venue, and never invents a --venue flag that was not there", () => {
    const switchTo = {
      schemaVersion: "lcx_finance_venue_switch_v1" as const,
      venue: "moomoo:live" as const,
      setAt: "2026-12-02T00:00:00.000Z",
      setBy: "user",
      reason: "go live",
    };
    expect(applyMoomooVenueSwitch(["--venue", "alpaca", "--place"], switchTo)).toEqual([
      "--venue",
      "alpaca",
      "--place",
    ]);
    expect(applyMoomooVenueSwitch(["--place"], switchTo)).toEqual(["--place"]);
  });
});

describe("read/write moomoo venue switch", () => {
  it("round-trips through disk and records an audit line", () => {
    const directory = tmp();
    const written = writeMoomooVenueSwitch(directory, {
      venue: "moomoo:live",
      setBy: "user",
      reason: "paper proof cleared; go live",
      now: () => Date.parse("2026-12-02T00:00:00.000Z"),
    });
    expect(written).toMatchObject({ venue: "moomoo:live", setBy: "user" });
    expect(readMoomooVenueSwitch(directory)).toEqual(written);
    expect(fs.existsSync(path.join(directory, FINANCE_VENUE_SWITCH_FILENAME))).toBe(true);
    const log = fs
      .readFileSync(path.join(directory, FINANCE_VENUE_SWITCH_LOG_FILENAME), "utf8")
      .trim()
      .split("\n")
      .map((line) => JSON.parse(line));
    expect(log).toEqual([written]);
    // A second write appends rather than replacing the log, so the switch history survives.
    writeMoomooVenueSwitch(directory, {
      venue: "moomoo:paper",
      setBy: "user",
      reason: "pause live for the night",
      now: () => Date.parse("2026-12-02T01:00:00.000Z"),
    });
    const log2 = fs
      .readFileSync(path.join(directory, FINANCE_VENUE_SWITCH_LOG_FILENAME), "utf8")
      .trim()
      .split("\n");
    expect(log2).toHaveLength(2);
    expect(readMoomooVenueSwitch(directory)?.venue).toBe("moomoo:paper");
  });

  it("fails safe to undefined on a missing or malformed file, never throwing", () => {
    const directory = tmp();
    expect(readMoomooVenueSwitch(directory)).toBeUndefined();
    fs.writeFileSync(path.join(directory, FINANCE_VENUE_SWITCH_FILENAME), "{not json}");
    expect(readMoomooVenueSwitch(directory)).toBeUndefined();
    fs.writeFileSync(
      path.join(directory, FINANCE_VENUE_SWITCH_FILENAME),
      JSON.stringify({ schemaVersion: "lcx_finance_venue_switch_v1", venue: "alpaca" }),
    );
    expect(readMoomooVenueSwitch(directory)).toBeUndefined();
  });
});
