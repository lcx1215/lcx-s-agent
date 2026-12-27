import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { afterEach, describe, expect, it } from "vitest";
import {
  composeResearchAskWithOpenQuestions,
  financeThinkingArtifactPath,
  financeThinkingPhaseOf,
  planFinanceThinkingCycle,
  renderFinanceThinkingCycle,
} from "./finance-thinking-cycle.js";
import type { WorldOpportunity } from "./finance-world-opportunity.js";

const directory = fs.mkdtempSync(path.join(os.tmpdir(), "lcx-thinking-cycle-"));

afterEach(() => {
  fs.rmSync(directory, { recursive: true, force: true });
  fs.mkdirSync(directory, { recursive: true });
});

function opportunity(overrides: Partial<WorldOpportunity> = {}): WorldOpportunity {
  return {
    id: "unpriced:usdcny",
    kind: "unpriced_move",
    label: "USD/CNY moved down 2.3σ with no coverage",
    strength: "moderate",
    topics: ["usdcny"],
    evidence: ["6.6861 on 2026-10-16"],
    falsifier: "a data revision, or a thin news leg, would remove the gap",
    nextCheck: "look for a dated story explaining the 2026-10-16 print",
    coverage: { confidence: "high", headlines: 145, sourcesOk: 5, sourcesTotal: 5 },
    ...overrides,
  };
}

function writeScan(at: Date, opportunities: readonly WorldOpportunity[]): void {
  const file = financeThinkingArtifactPath(
    directory,
    "world_opportunities",
    new Date().toISOString().slice(0, 10),
  );
  fs.writeFileSync(
    file,
    JSON.stringify({
      asOf: at.toISOString(),
      opportunities,
      boundary: "opportunity_candidates_not_orders",
    }),
  );
  fs.utimesSync(file, at, at);
}

describe("thinking cycle phases", () => {
  it("maps the clock onto the four reasoning phases", () => {
    expect(financeThinkingPhaseOf(0)).toBe("premarket");
    expect(financeThinkingPhaseOf(9 * 60 + 29)).toBe("premarket");
    expect(financeThinkingPhaseOf(9 * 60 + 30)).toBe("cash_session");
    expect(financeThinkingPhaseOf(16 * 60)).toBe("after_close");
    expect(financeThinkingPhaseOf(17 * 60 + 30)).toBe("night");
  });

  it("skips the session steps on a weekend instead of calling them missed", () => {
    const plan = planFinanceThinkingCycle({
      directory,
      at: new Date("2026-10-25T18:00:00.000Z"), // Sunday 14:00 ET
    });
    expect(plan.weekday).toBe("Sun");
    const intraday = plan.steps.find((step) => step.id === "intraday_review")!;
    const night = plan.steps.find((step) => step.id === "night_review")!;
    expect(intraday.status).toBe("skipped");
    expect(night.status).toBe("skipped");
    // The world scan runs on weekends by design, so it is never skipped.
    expect(plan.steps.find((step) => step.id === "overnight_world_scan")!.status).not.toBe(
      "skipped",
    );
  });

  it("marks a deliberately disabled step skipped instead of a broken hand-off", () => {
    const scoped = fs.mkdtempSync(path.join(os.tmpdir(), "lcx-thinking-disabled-"));
    try {
      fs.writeFileSync(
        path.join(scoped, "world-opportunities-latest.json"),
        JSON.stringify({ opportunities: [] }),
      );
      const plan = planFinanceThinkingCycle({
        directory: scoped,
        at: new Date("2026-10-26T14:00:00.000Z"), // Monday 10:00 ET, premarket has ended
        disabledSteps: ["premarket_research"],
      });
      expect(plan.steps.find((step) => step.id === "premarket_research")!.status).toBe("skipped");
      expect(plan.gaps.join(" ")).not.toContain("premarket_research");
      expect(plan.gaps.join(" ")).not.toContain("overnight scan has not been taken up");
    } finally {
      fs.rmSync(scoped, { recursive: true, force: true });
    }
  });

  it("calls a step done only when its output exists and is from today", () => {
    const now = new Date();
    const etDate = new Intl.DateTimeFormat("en-CA", {
      timeZone: "America/New_York",
      year: "numeric",
      month: "2-digit",
      day: "2-digit",
    }).format(now);
    for (const key of ["world_scan", "world_opportunities"] as const) {
      fs.writeFileSync(
        financeThinkingArtifactPath(directory, key, etDate),
        JSON.stringify({ ok: true }),
      );
    }
    const plan = planFinanceThinkingCycle({ directory, at: now });
    const scan = plan.steps.find((step) => step.id === "overnight_world_scan")!;
    expect(scan.status).toBe("done");
    expect(scan.produces.every((entry) => entry.today)).toBe(true);
  });
});

describe("broken hand-offs", () => {
  it("reports a scan that research never took up", () => {
    const now = new Date();
    writeScan(now, [opportunity()]);
    const plan = planFinanceThinkingCycle({ directory, at: now });
    expect(plan.gaps.some((gap) => gap.includes("has not been taken up by research"))).toBe(true);
  });

  it("stops reporting the gap once research is newer than the scan", () => {
    const now = new Date();
    const etDate = new Intl.DateTimeFormat("en-CA", {
      timeZone: "America/New_York",
      year: "numeric",
      month: "2-digit",
      day: "2-digit",
    }).format(now);
    writeScan(new Date(now.getTime() - 3_600_000), [opportunity()]);
    fs.writeFileSync(
      financeThinkingArtifactPath(directory, "premarket_research", etDate),
      JSON.stringify({
        schemaVersion: "lcx_premarket_research_attempt_v1",
        etDate,
        attempts: 1,
        startedAt: now.toISOString(),
        pid: 1,
      }),
    );
    fs.writeFileSync(
      path.join(directory, `premarket-research-${etDate}.attempt-1.stdout.json`),
      JSON.stringify({ answerDecision: "candidate_for_review" }),
    );
    const plan = planFinanceThinkingCycle({ directory, at: now });
    expect(plan.gaps.some((gap) => gap.includes("has not been taken up by research"))).toBe(false);
  });

  it("treats a failed premarket attempt as no research output", () => {
    // 2026-12-16..19: the scheduler wrote an attempt marker on every spawn (five a day),
    // so the plan showed premarket_research exists=true beside the gap "did not produce
    // its output". A failed receipt is not an output; the step must stay without one.
    const now = new Date();
    const etDate = new Intl.DateTimeFormat("en-CA", {
      timeZone: "America/New_York",
      year: "numeric",
      month: "2-digit",
      day: "2-digit",
    }).format(now);
    writeScan(new Date(now.getTime() - 3_600_000), [opportunity()]);
    fs.writeFileSync(
      financeThinkingArtifactPath(directory, "premarket_research", etDate),
      JSON.stringify({
        schemaVersion: "lcx_premarket_research_attempt_v1",
        etDate,
        attempts: 1,
        startedAt: now.toISOString(),
        pid: 1,
      }),
    );
    fs.writeFileSync(
      path.join(directory, `premarket-research-${etDate}.attempt-1.stdout.json`),
      JSON.stringify({ answerDecision: "return_failed_reason" }),
    );
    const plan = planFinanceThinkingCycle({ directory, at: now });
    const research = plan.steps.find((step) => step.id === "premarket_research")!;
    expect(research.produces.find((entry) => entry.key === "premarket_research")!.exists).toBe(
      false,
    );
    expect(plan.gaps.some((gap) => gap.includes("has not been taken up by research"))).toBe(true);
  });
});

describe("open questions hand-off", () => {
  it("leaves an ask without the placeholder byte-for-byte", () => {
    const ask = "Research the semiconductor complex over three months.";
    const result = composeResearchAskWithOpenQuestions({ ask, opportunities: [opportunity()] });
    expect(result.ask).toBe(ask);
    expect(result.injected).toBe(false);
    expect(result.reason).toContain("placeholder");
  });

  it("fills the placeholder with bounded questions and their falsifiers", () => {
    const ask = "Research the day.\nOpen questions:\n{{OPEN_QUESTIONS}}\nEnd.";
    const result = composeResearchAskWithOpenQuestions({
      ask,
      opportunities: [
        opportunity(),
        opportunity({ id: "b", label: "second" }),
        opportunity({ id: "c", label: "third" }),
        opportunity({ id: "d", label: "fourth" }),
      ],
      maxItems: 2,
    });
    expect(result.injected).toBe(true);
    expect(result.used).toBe(2);
    expect(result.ask).toContain("- USD/CNY moved down 2.3σ with no coverage. Falsifier:");
    expect(result.ask).not.toContain("fourth");
    expect(result.ask).not.toContain("{{OPEN_QUESTIONS}}");
  });

  it("default budget admits all four standing US equity topics without silent truncation", () => {
    const ask = "{{OPEN_QUESTIONS}}";
    const us = [
      opportunity({
        id: "us_large_cap",
        label: "S&P 500 trend",
        falsifier: "a data revision would remove the gap",
      }),
      opportunity({
        id: "us_tech",
        label: "Nasdaq composite trend",
        falsifier: "a data revision would remove the gap",
      }),
      opportunity({
        id: "us_earnings_revisions",
        label: "US earnings revisions",
        falsifier: "a data revision would remove the gap",
      }),
      opportunity({
        id: "us_sector_rotation",
        label: "US sector rotation",
        falsifier: "a data revision would remove the gap",
      }),
    ];
    const result = composeResearchAskWithOpenQuestions({ ask, opportunities: us });
    expect(result.injected).toBe(true);
    expect(result.used).toBe(4);
    expect(result.ask).toContain("US sector rotation");
    expect(result.ask).not.toContain("{{OPEN_QUESTIONS}}");
  });

  it("default byte budget fits six generous lines instead of dropping the tail", () => {
    const ask = "{{OPEN_QUESTIONS}}";
    const long = opportunity({
      label: "美元兑人民币下行 2.3σ 且无人报道，这一条足够长以测试字节预算是否按 UTF-8 计算",
      falsifier: "如果这是数据修订，或者新闻源本身太薄，就不存在信息差",
    });
    const result = composeResearchAskWithOpenQuestions({
      ask,
      opportunities: [long, long, long, long, long, long],
    });
    expect(result.used).toBe(6);
  });

  it("does not send a question whose silence was thin", () => {
    const ask = "{{OPEN_QUESTIONS}}";
    const result = composeResearchAskWithOpenQuestions({
      ask,
      opportunities: [
        opportunity({
          coverage: { confidence: "low", headlines: 4, sourcesOk: 1, sourcesTotal: 5 },
        }),
      ],
    });
    expect(result.used).toBe(0);
    expect(result.ask).toContain("none");
  });
});

/** ET date helper: the plan compares artifact dates in ET, not in the test's locale. */
function etDateOf(at: Date): string {
  return new Intl.DateTimeFormat("en-CA", {
    timeZone: "America/New_York",
    year: "numeric",
    month: "2-digit",
    day: "2-digit",
  }).format(at);
}

describe("torture: the chain must not be fooled by its own artifacts", () => {
  it("does not count a truncated artifact as a finished step", () => {
    const now = new Date();
    const etDate = etDateOf(now);
    // A crash mid-write leaves exactly this: the file exists, the bytes do not parse.
    fs.writeFileSync(
      financeThinkingArtifactPath(directory, "world_scan", etDate),
      '{"asOf":"2026-',
    );
    fs.writeFileSync(
      financeThinkingArtifactPath(directory, "world_opportunities", etDate),
      JSON.stringify({ asOf: now.toISOString(), opportunities: [] }),
    );
    const plan = planFinanceThinkingCycle({ directory, at: now });
    const scan = plan.steps.find((step) => step.id === "overnight_world_scan")!;
    expect(scan.status).not.toBe("done");
    expect(scan.produces.find((entry) => entry.key === "world_scan")?.readable).toBe(false);
    expect(plan.gaps.some((gap) => gap.includes("cannot be parsed"))).toBe(true);
  });

  it("does not trust a fresh mtime on stale content", () => {
    const now = new Date();
    const etDate = etDateOf(now);
    const threeDaysAgo = new Date(now.getTime() - 3 * 86_400_000).toISOString();
    // Copying an old artifact into place gives it a new mtime and an old asOf.
    for (const key of ["world_scan", "world_opportunities"] as const) {
      fs.writeFileSync(
        financeThinkingArtifactPath(directory, key, etDate),
        JSON.stringify({ asOf: threeDaysAgo, opportunities: [] }),
      );
    }
    const plan = planFinanceThinkingCycle({ directory, at: now });
    const scan = plan.steps.find((step) => step.id === "overnight_world_scan")!;
    expect(scan.produces.every((entry) => entry.timeSource === "content")).toBe(true);
    expect(scan.produces.every((entry) => entry.today)).toBe(false);
    expect(scan.status).not.toBe("done");
  });

  it("reports a timestamp from the future instead of treating it as fresh", () => {
    const now = new Date();
    const etDate = etDateOf(now);
    const tomorrow = new Date(now.getTime() + 20 * 3_600_000).toISOString();
    fs.writeFileSync(
      financeThinkingArtifactPath(directory, "world_opportunities", etDate),
      JSON.stringify({ asOf: tomorrow, opportunities: [] }),
    );
    const plan = planFinanceThinkingCycle({ directory, at: now });
    expect(plan.gaps.some((gap) => gap.includes("in the future"))).toBe(true);
  });

  it("keeps an ask within its byte budget even when labels are multi-byte", () => {
    const ask = "{{OPEN_QUESTIONS}}";
    const long = opportunity({
      label: "美元兑人民币下行 2.3σ 且无人报道，这一条足够长以测试字节预算是否按 UTF-8 计算",
      falsifier: "如果这是数据修订，或者新闻源本身太薄，就不存在信息差",
    });
    const result = composeResearchAskWithOpenQuestions({
      ask,
      opportunities: [long, long, long, long],
      maxItems: 4,
      maxBytes: 200,
    });
    expect(Buffer.byteLength(result.ask, "utf8")).toBeLessThanOrEqual(220);
    expect(result.used).toBeLessThan(4);
  });

  it("fills every placeholder, not just the first", () => {
    const result = composeResearchAskWithOpenQuestions({
      ask: "A {{OPEN_QUESTIONS}} B {{OPEN_QUESTIONS}}",
      opportunities: [opportunity()],
    });
    expect(result.ask).not.toContain("{{OPEN_QUESTIONS}}");
    expect(result.ask.match(/USD\/CNY moved/g)).toHaveLength(2);
  });

  it("refuses to turn unknown silence into a research question", () => {
    const { coverage: _dropped, ...withoutCoverage } = opportunity();
    const result = composeResearchAskWithOpenQuestions({
      ask: "{{OPEN_QUESTIONS}}",
      opportunities: [withoutCoverage as WorldOpportunity],
    });
    // An artifact from before coverage was recorded says nothing about how wide the wire
    // was, so it cannot justify spending the committee on "nobody covered this".
    expect(result.used).toBe(0);
    expect(result.ask).toContain("none");
  });

  it("still accepts a series-based candidate that never had a coverage field", () => {
    const { coverage: _dropped, ...seriesCandidate } = opportunity({
      id: "spread:brent:wti",
      kind: "relative_value_spread",
      label: "Brent minus WTI at 7.33 USD/bbl",
    });
    const result = composeResearchAskWithOpenQuestions({
      ask: "{{OPEN_QUESTIONS}}",
      opportunities: [seriesCandidate as WorldOpportunity],
    });
    expect(result.used).toBe(1);
    expect(result.ask).toContain("Brent minus WTI");
  });

  it("survives a missing ledger and an empty directory", () => {
    // 18:30 ET: the night window is open, so a missing output is "due", not "missed".
    // The night phase runs to midnight by design, which is why it never reports missed
    // on the same day; a night that produced nothing shows up as a chain gap instead.
    const plan = planFinanceThinkingCycle({ directory, at: new Date("2026-10-26T22:30:00.000Z") });
    const night = plan.steps.find((step) => step.id === "night_review")!;
    expect(night.status).toBe("due");
    expect(night.produces.every((entry) => !entry.exists)).toBe(true);
    // 17:00 ET is before the night window opens.
    const early = planFinanceThinkingCycle({ directory, at: new Date("2026-10-26T21:00:00.000Z") });
    expect(early.steps.find((step) => step.id === "night_review")!.status).toBe("pending");
  });

  it("holds across the daylight-saving boundary", () => {
    // 2026-11-01 is the US fall-back date: 05:30Z is 01:30 EDT, still the same ET date.
    const plan = planFinanceThinkingCycle({
      directory,
      at: new Date("2026-11-01T05:30:00.000Z"),
    });
    expect(plan.etDate).toBe("2026-11-01");
    expect(plan.weekday).toBe("Sun");
    expect(plan.steps.find((step) => step.id === "intraday_review")!.status).toBe("skipped");
  });
});

describe("torture: the day plan carries only questions worth asking", () => {
  it("hands the day the high-coverage candidate and drops the thin one", () => {
    const now = new Date();
    writeScan(now, [
      opportunity({ id: "high", label: "USD/CNY moved down 2.3σ with no coverage" }),
      opportunity({
        id: "thin",
        label: "gold moved 1.6σ with no coverage (thin wire)",
        coverage: { confidence: "low", headlines: 4, sourcesOk: 1, sourcesTotal: 5 },
      }),
    ]);
    const plan = planFinanceThinkingCycle({ directory, at: now });
    expect(plan.openQuestions.map((entry) => entry.id)).toEqual(["high"]);
    // The question travels with its falsifier, so the next phase cannot treat it as a finding.
    expect(plan.openQuestions[0]?.falsifier.length).toBeGreaterThan(0);
    expect(renderFinanceThinkingCycle(plan)).toContain("openQuestions=1");
  });
});

it("reports a failed premarket receipt as failure with its reason, not a missing artifact", () => {
  const now = new Date();
  const etDate = new Intl.DateTimeFormat("en-CA", {
    timeZone: "America/New_York",
    year: "numeric",
    month: "2-digit",
    day: "2-digit",
  }).format(now);
  writeScan(new Date(now.getTime() - 3_600_000), [opportunity()]);
  fs.writeFileSync(
    financeThinkingArtifactPath(directory, "premarket_research", etDate),
    JSON.stringify({
      schemaVersion: "lcx_premarket_research_attempt_v1",
      etDate,
      attempts: 1,
      startedAt: now.toISOString(),
      pid: 1,
    }),
  );
  const failure = "model routing failed: provider_payment_required";
  fs.writeFileSync(
    path.join(directory, `premarket-research-${etDate}.attempt-1.stdout.json`),
    JSON.stringify({
      answerDecision: "return_failed_reason",
      committee: {
        model: {
          roleStatuses: [
            { taskId: "data_cleaning", status: "completed" },
            { taskId: "research_draft", status: "failed", error: failure },
          ],
        },
      },
    }),
  );
  const plan = planFinanceThinkingCycle({ directory, at: now });
  const research = plan.steps.find((step) => step.id === "premarket_research")!;
  const artifact = research.produces.find((entry) => entry.key === "premarket_research")!;
  expect(artifact.exists).toBe(false);
  expect(artifact.failureReason).toBe(failure);
  const gap = plan.gaps.find((g) => g.includes("research ran but produced no candidate"));
  expect(gap).toBeDefined();
  expect(gap).toContain(failure);
  expect(plan.gaps.some((g) => g.includes("artifact is missing or older"))).toBe(false);
});

it("reports a compact thrown-failure receipt as failure with its reason", () => {
  const now = new Date();
  const etDate = new Intl.DateTimeFormat("en-CA", {
    timeZone: "America/New_York",
    year: "numeric",
    month: "2-digit",
    day: "2-digit",
  }).format(now);
  writeScan(new Date(now.getTime() - 3_600_000), [opportunity()]);
  fs.writeFileSync(
    financeThinkingArtifactPath(directory, "premarket_research", etDate),
    JSON.stringify({
      schemaVersion: "lcx_premarket_research_attempt_v1",
      etDate,
      attempts: 1,
      startedAt: now.toISOString(),
      pid: 1,
    }),
  );
  const failure = "provider_payment_required: no LLM answer before gates";
  // This is the exact shape compactFinanceResearchFailure() emits on a thrown failure.
  fs.writeFileSync(
    path.join(directory, `premarket-research-${etDate}.attempt-1.stdout.json`),
    JSON.stringify({
      schemaVersion: "lcx_finance_research_operator_v1",
      status: "failed",
      answerDecision: "return_failed_reason",
      failure: { reason: failure, failureClass: "provider_failure" },
      gates: [],
    }),
  );
  const plan = planFinanceThinkingCycle({ directory, at: now });
  const research = plan.steps.find((step) => step.id === "premarket_research")!;
  const artifact = research.produces.find((entry) => entry.key === "premarket_research")!;
  expect(artifact.exists).toBe(false);
  expect(artifact.failureReason).toBe(failure);
  const gap = plan.gaps.find((g) => g.includes("research ran but produced no candidate"));
  expect(gap).toBeDefined();
  expect(gap).toContain(failure);
  expect(plan.gaps.some((g) => g.includes("artifact is missing or older"))).toBe(false);
});

it("reads the newest completed attempt when a newer attempt is still in flight", () => {
  const now = new Date();
  const etDate = new Intl.DateTimeFormat("en-CA", {
    timeZone: "America/New_York",
    year: "numeric",
    month: "2-digit",
    day: "2-digit",
  }).format(now);
  writeScan(new Date(now.getTime() - 3_600_000), [opportunity()]);
  fs.writeFileSync(
    financeThinkingArtifactPath(directory, "premarket_research", etDate),
    JSON.stringify({
      schemaVersion: "lcx_premarket_research_attempt_v1",
      etDate,
      attempts: 2,
      startedAt: now.toISOString(),
      pid: 1,
    }),
  );
  const failure = "model routing failed: provider_payment_required";
  fs.writeFileSync(
    path.join(directory, `premarket-research-${etDate}.attempt-1.stdout.json`),
    JSON.stringify({
      answerDecision: "return_failed_reason",
      committee: {
        model: { roleStatuses: [{ taskId: "research_draft", status: "failed", error: failure }] },
      },
    }),
  );
  // attempt-2 was spawned (marker says 2) but its stdout is still empty.
  fs.writeFileSync(path.join(directory, `premarket-research-${etDate}.attempt-2.stdout.json`), "");
  const plan = planFinanceThinkingCycle({ directory, at: now });
  const art = plan.steps
    .find((s) => s.id === "premarket_research")!
    .produces.find((p) => p.key === "premarket_research")!;
  expect(art.failureReason).toBe(failure);
  expect(plan.gaps.some((g) => g.includes(failure))).toBe(true);
});

describe("planFinanceThinkingCycle holiday handling", () => {
  it("skips weekdays-only review steps on a verified exchange holiday instead of reporting them missed", () => {
    const plan = planFinanceThinkingCycle({
      directory,
      at: new Date("2026-12-25T22:00:00.000Z"),
      closedDates: ["2026-12-25"],
    });
    const statuses = new Map(plan.steps.map((step) => [step.id, step.status]));
    expect(statuses.get("intraday_review")).toBe("skipped");
    expect(statuses.get("night_review")).toBe("skipped");
  });
});
