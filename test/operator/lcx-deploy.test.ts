import { describe, expect, it } from "vitest";
import { verifyDeploy, type DeployServiceResult } from "../../scripts/operator/lcx-deploy.js";

const COMMIT = "faa94ef57a54d539efa19da3a0f87c59d169707d";

// A serve-shaped result: it owns a port, answers health, and reports the deployed commit.
const base: DeployServiceResult = Object.freeze({
  label: "ai.openclaw.serve",
  previousPid: 54822,
  newPid: 7536,
  gitHead: COMMIT,
  hasPort: true,
  portHolder: 7536,
  alive: true,
  healthOk: true,
  healthCommit: COMMIT,
});

describe("verifyDeploy", () => {
  it("verifies a relaunch that loaded the deployed commit", () => {
    expect(verifyDeploy(base, COMMIT).ok).toBe(true);
  });

  it("verifies a portless service without a health probe", () => {
    // The scheduler exposes no port: absence of a listener or health answer is not a
    // failure there, only the code identity and liveness are.
    const scheduler: DeployServiceResult = {
      ...base,
      label: "ai.lcx.finance.scheduler",
      hasPort: false,
      portHolder: null,
      healthOk: null,
      healthCommit: null,
    };
    expect(verifyDeploy(scheduler, COMMIT).ok).toBe(true);
  });

  it("fails when the process loaded different code than the commit being deployed", () => {
    // The exact failure "committed but not live" looks like: a process running an older
    // HEAD. A deploy that reports success here would be lying.
    const stale = { ...base, gitHead: "710682afbe0000000000000000000000000000" };
    const verification = verifyDeploy(stale, COMMIT);
    expect(verification.ok).toBe(false);
    expect(verification.problems.join(" ")).toContain("is not the deployed commit");
  });

  it("accepts a different listening pid when health proves the deployed commit", () => {
    // pid equality was deliberately dropped: the tsx wrapper and the service it spawns
    // have different pids, which produced false conflicts (2026-10-24). An orphan on old
    // code is still caught below, because its health commit is the old commit.
    expect(verifyDeploy({ ...base, portHolder: 9999 }, COMMIT).ok).toBe(true);
  });

  it("fails when the service port has no listener at all", () => {
    const verification = verifyDeploy({ ...base, portHolder: null }, COMMIT);
    expect(verification.ok).toBe(false);
    expect(verification.problems.join(" ")).toContain("no process holds the service port");
  });

  it("fails when health reports a different commit than the one deployed", () => {
    // An orphaned older process can hold the port while the new one died: the health
    // commit is the proof of which code actually answers, so it must match.
    const verification = verifyDeploy(
      { ...base, healthCommit: "710682afbe0000000000000000000000000000" },
      COMMIT,
    );
    expect(verification.ok).toBe(false);
    expect(verification.problems.join(" ")).toContain("health reports commit");
  });

  it("fails when the health probe does not answer", () => {
    expect(verifyDeploy({ ...base, healthOk: false }, COMMIT).ok).toBe(false);
  });

  it("fails when health answered without a commit identity", () => {
    const verification = verifyDeploy({ ...base, healthCommit: null }, COMMIT);
    expect(verification.ok).toBe(false);
    expect(verification.problems.join(" ")).toContain("did not report a commit");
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
