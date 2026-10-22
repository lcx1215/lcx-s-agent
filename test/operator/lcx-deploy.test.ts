import { describe, expect, it } from "vitest";
import { verifyDeploy, type DeployServiceResult } from "../../scripts/operator/lcx-deploy.js";

const COMMIT = "faa94ef57a54d539efa19da3a0f87c59d169707d";

const base: DeployServiceResult = Object.freeze({
  label: "ai.lcx.finance.scheduler",
  previousPid: 54822,
  newPid: 7536,
  gitHead: COMMIT,
  portHolder: null,
  alive: true,
});

describe("verifyDeploy", () => {
  it("verifies a relaunch that loaded the deployed commit", () => {
    expect(verifyDeploy(base, COMMIT).ok).toBe(true);
  });

  it("fails when the process loaded different code than the commit being deployed", () => {
    // The exact failure "committed but not live" looks like: a process running an older
    // HEAD. A deploy that reports success here would be lying.
    const stale = { ...base, gitHead: "710682afbe0000000000000000000000000000" };
    const verification = verifyDeploy(stale, COMMIT);
    expect(verification.ok).toBe(false);
    expect(verification.problems.join(" ")).toContain("is not the deployed commit");
  });

  it("fails when the port is held by a process other than the relaunched one", () => {
    const collision = { ...base, portHolder: 9999 };
    const verification = verifyDeploy(collision, COMMIT);
    expect(verification.ok).toBe(false);
    expect(verification.problems.join(" ")).toContain("port held by pid 9999");
  });

  it("fails when the process is not alive after relaunch", () => {
    expect(verifyDeploy({ ...base, alive: false }, COMMIT).ok).toBe(false);
  });

  it("fails when runtime identity never appeared", () => {
    expect(verifyDeploy({ ...base, gitHead: null }, COMMIT).ok).toBe(false);
  });

  it("accepts a short commit prefix as the deployed commit", () => {
    expect(verifyDeploy(base, "faa94ef5").ok).toBe(true);
  });
});
