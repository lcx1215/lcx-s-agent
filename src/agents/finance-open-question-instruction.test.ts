import { describe, expect, it } from "vitest";
import { openQuestionInstruction } from "./finance-research-runner.js";

/**
 * The hand-off from the overnight scan to the committee is a block of prompt text, and
 * the text is the safety property: a question that reads like a finding will be confirmed
 * rather than tested. These cases pin the wording, the bound, and the silence.
 */
describe("open question instruction", () => {
  it("stays silent when there is nothing to ask", () => {
    expect(openQuestionInstruction({})).toBe("");
    expect(openQuestionInstruction({ financeOpenQuestions: [] })).toBe("");
    expect(openQuestionInstruction({ financeOpenQuestions: "not a list" })).toBe("");
  });

  it("states that the questions are hypotheses and that they are not evidence", () => {
    const block = openQuestionInstruction({
      financeOpenQuestions: [
        "USD/CNY moved down 2.3σ with no coverage. Falsifier: a revision would remove it",
      ],
    });
    expect(block).toContain("hypotheses with falsifiers, not findings");
    expect(block).toContain("not evidence themselves");
    expect(block).toContain("do not authorize a direction");
    expect(block).toContain("unanswered rather than answered from memory");
    expect(block).toContain("- USD/CNY moved down 2.3σ with no coverage");
  });

  it("bounds the list and drops anything that is not a usable question", () => {
    const block = openQuestionInstruction({
      financeOpenQuestions: ["one", "two", "three", "four", "", "   ", 42, null],
    });
    expect(block.match(/^- /gm)).toHaveLength(3);
    expect(block).not.toContain("four");
  });

  it("never lets the list change what the run researches", () => {
    // The block is appended to the role instructions; it carries no instrument, no
    // target and no direction, so targets still come from the ask or the controller scope.
    const block = openQuestionInstruction({
      financeOpenQuestions: ["Buy GLD because gold is moving"],
    });
    expect(block).toContain("not evidence themselves");
    expect(block).not.toMatch(/target|instrument|allocate/i);
  });
});
