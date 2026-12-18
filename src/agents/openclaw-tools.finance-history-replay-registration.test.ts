import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { describe, expect, it } from "vitest";
import { FINANCE_STATE_DIR_ENV } from "./finance-state-dir.js";
import { createOpenClawTools } from "./openclaw-tools.js";

describe("createOpenClawTools finance history replay registration", () => {
  it("binds replay reads to the configured workspace when the caller omits workspaceDir", async () => {
    const root = fs.mkdtempSync(path.join(os.tmpdir(), "lcx-replay-registration-"));
    const stateDir = path.join(root, "state", "finance");
    fs.mkdirSync(stateDir, { recursive: true });
    const savedEnv = process.env[FINANCE_STATE_DIR_ENV];
    delete process.env[FINANCE_STATE_DIR_ENV];
    try {
      const tools = createOpenClawTools({ workspaceDir: root });
      const replay = tools.find((tool) => tool.name === "finance_history_replay");
      expect(replay?.execute).toBeTypeOf("function");
      const result = (await replay!.execute("c1", { at: "2026-12-05T00:00:00Z" })).details as {
        inspectedFrom: { stateDir: string };
      };
      expect(fs.realpathSync(result.inspectedFrom.stateDir)).toBe(fs.realpathSync(stateDir));
    } finally {
      if (savedEnv === undefined) {
        delete process.env[FINANCE_STATE_DIR_ENV];
      } else {
        process.env[FINANCE_STATE_DIR_ENV] = savedEnv;
      }
      fs.rmSync(root, { recursive: true, force: true });
    }
  });
});
