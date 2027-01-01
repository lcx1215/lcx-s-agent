import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { afterEach, describe, expect, it } from "vitest";
import {
  FINANCE_ALPHA_LIFECYCLE_FILENAME,
  readAlphaLifecycle,
  reconcileAlphaLifecycle,
} from "./finance-alpha-lifecycle.js";

describe("finance-alpha-lifecycle", () => {
  const dirs: string[] = [];
  const makeDir = (): string => {
    const dir = fs.mkdtempSync(path.join(os.tmpdir(), "lcx-alpha-life-"));
    dirs.push(dir);
    return dir;
  };
  afterEach(() => {
    for (const dir of dirs.splice(0)) {
      fs.rmSync(dir, { recursive: true, force: true });
    }
  });

  it("appends activate/retire/reinstate only on real state changes and fresh evidence", () => {
    const dir = makeDir();
    const first = reconcileAlphaLifecycle({
      directory: dir,
      active: [
        { id: "self:EEM", evidenceSha256: "aaa" },
        { id: "self:QQQ", evidenceSha256: "bbb" },
      ],
      at: "2026-12-31T00:00:00.000Z",
    });
    expect(first.activated).toEqual(["self:EEM", "self:QQQ"]);
    expect(
      reconcileAlphaLifecycle({
        directory: dir,
        active: [
          { id: "self:EEM", evidenceSha256: "aaa" },
          { id: "self:QQQ", evidenceSha256: "bbb" },
        ],
        at: "2026-12-31T01:00:00.000Z",
      }),
    ).toEqual({ activated: [], retired: [], reinstated: [], skipped: [] });
    expect(
      reconcileAlphaLifecycle({
        directory: dir,
        active: [{ id: "self:EEM", evidenceSha256: "aaa" }],
        at: "2026-12-31T02:00:00.000Z",
      }).retired,
    ).toEqual(["self:QQQ"]);
    // Retired alpha cannot be resurrected by unchanged evidence.
    expect(
      reconcileAlphaLifecycle({
        directory: dir,
        active: [
          { id: "self:EEM", evidenceSha256: "aaa" },
          { id: "self:QQQ", evidenceSha256: "bbb" },
        ],
        at: "2026-12-31T03:00:00.000Z",
      }).skipped,
    ).toEqual(["self:QQQ"]);
    expect(
      reconcileAlphaLifecycle({
        directory: dir,
        active: [{ id: "self:QQQ", evidenceSha256: "ccc" }],
        at: "2026-12-31T04:00:00.000Z",
      }).reinstated,
    ).toEqual(["self:QQQ"]);
    const latest = readAlphaLifecycle(dir);
    expect(latest.get("self:QQQ")?.action).toBe("reinstated");
    // 2 activations + 1 QQQ retirement + 1 EEM retirement + 1 QQQ reinstatement.
    expect(
      fs.readFileSync(path.join(dir, FINANCE_ALPHA_LIFECYCLE_FILENAME), "utf8").trim().split("\n"),
    ).toHaveLength(5);
  });

  it("records relation candidates with their own kind alongside self clues", () => {
    const dir = makeDir();
    reconcileAlphaLifecycle({
      directory: dir,
      active: [
        { id: "self:EEM", evidenceSha256: "aaa", kind: "self_clue" },
        {
          id: "relation:relation_pair_IWM_SPY_v1",
          evidenceSha256: "bbb",
          kind: "relation_candidate",
        },
      ],
      at: "2026-12-31T00:00:00.000Z",
    });
    const latest = readAlphaLifecycle(dir);
    expect(latest.get("self:EEM")?.kind).toBe("self_clue");
    expect(latest.get("relation:relation_pair_IWM_SPY_v1")?.kind).toBe("relation_candidate");
  });

  it("ignores malformed lines without erasing prior state", () => {
    const dir = makeDir();
    fs.writeFileSync(path.join(dir, FINANCE_ALPHA_LIFECYCLE_FILENAME), "{not-json\n");
    const result = reconcileAlphaLifecycle({
      directory: dir,
      active: [{ id: "self:EEM", evidenceSha256: "aaa" }],
      at: "2026-12-31T00:00:00.000Z",
    });
    expect(result.activated).toEqual(["self:EEM"]);
  });
});
