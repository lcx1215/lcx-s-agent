import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { afterEach, beforeEach, describe, expect, it } from "vitest";
import { readPortalDecisionContext } from "./finance-portal-context.js";

describe("readPortalDecisionContext", () => {
  let home: string;
  let file: string;

  beforeEach(() => {
    home = fs.mkdtempSync(path.join(os.tmpdir(), "lcx-portal-ctx-"));
    file = path.join(home, "workspace", "memory", "portal-decisions.md");
  });

  afterEach(() => {
    fs.rmSync(home, { recursive: true, force: true });
  });

  it("returns no context when the portal has recorded nothing", () => {
    expect(readPortalDecisionContext({ home })).toEqual({ count: 0 });
  });

  it("exposes only recent valid decisions as bounded, context-only approval input", () => {
    fs.mkdirSync(path.dirname(file), { recursive: true });
    fs.writeFileSync(
      file,
      [
        "- [2027-01-01T00:00:00.000Z] [dsh-portal] first decision",
        "garbage line that must be ignored",
        "- [2027-01-01T01:00:00.000Z] [dsh-portal] second decision — because reasons",
        "- [2027-01-01T02:00:00.000Z] [dsh-portal] third decision",
      ].join("\n"),
      "utf8",
    );
    const result = readPortalDecisionContext({ home, limit: 2 });
    expect(result.count).toBe(2);
    expect(result.source).toBe(file);
    expect(result.text).toContain("context only · no execution authority");
    expect(result.text).toContain("second decision (because reasons)");
    expect(result.text).toContain("third decision");
    expect(result.text).not.toContain("first decision");
    expect(result.text).not.toContain("garbage line");
  });

  it("never truncates a decision mid-sentence when enforcing maxBytes", () => {
    fs.mkdirSync(path.dirname(file), { recursive: true });
    fs.writeFileSync(
      file,
      "- [2027-01-01T00:00:00.000Z] [dsh-portal] " +
        "A".repeat(400) +
        "\n" +
        "- [2027-01-01T01:00:00.000Z] [dsh-portal] short decision\n",
      "utf8",
    );
    const result = readPortalDecisionContext({ home, limit: 5, maxBytes: 300 });
    expect(result.count).toBe(1);
    expect(result.text).toContain("short decision");
    expect(result.text).not.toContain("AAAA");
  });
});
