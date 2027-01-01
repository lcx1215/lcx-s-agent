import { describe, expect, it } from "vitest";
import {
  classifyFinanceFailure,
  isFinanceMoneyMismatch,
  summarizeFinanceFailures,
} from "./finance-failure-policy.js";

describe("finance failure policy", () => {
  it("classifies only money/position/funding mismatches as run-blocking", () => {
    expect(isFinanceMoneyMismatch("cash_difference: 1000")).toBe(true);
    expect(isFinanceMoneyMismatch("broker_reconciliation_blocked")).toBe(true);
    expect(isFinanceMoneyMismatch("positions left unreconciled")).toBe(true);
    expect(isFinanceMoneyMismatch("execution_recovery_incomplete")).toBe(true);
    expect(isFinanceMoneyMismatch("quote is stale")).toBe(false);
    expect(isFinanceMoneyMismatch("research_plan_not_accepted")).toBe(false);
    expect(isFinanceMoneyMismatch("model timeout")).toBe(false);
  });

  it("keeps a stale quote from making the day an unsuccessful trading day", () => {
    expect(classifyFinanceFailure("quote is stale")).toMatchObject({
      kind: "quote_unavailable",
      runBlocking: false,
      degraded: true,
    });
  });

  it("names mark/bar inconsistency explicitly as non-blocking degradation", () => {
    expect(
      classifyFinanceFailure(
        "SPY: latest position mark price 740.08 does not match latest EOD bar close 740.23",
      ),
    ).toMatchObject({
      kind: "mark_bar_inconsistent",
      runBlocking: false,
      degraded: true,
    });
  });

  it("names provider payment refusal explicitly regardless of its wrapper wording", () => {
    for (const message of [
      "model adapter provider_payment_required",
      "model routing failed: provider_payment_required",
      "provider payment cooldown active until 2026-12-27T14:11:52.111Z",
      "model call failed: insufficient balance",
    ]) {
      expect(classifyFinanceFailure(message)).toMatchObject({
        kind: "provider_payment_required",
        runBlocking: false,
        degraded: true,
      });
    }
    // A quoted 402 in market content is not payment evidence.
    expect(classifyFinanceFailure("Market example: price 402").kind).not.toBe(
      "provider_payment_required",
    );
  });

  it("marks research/source/model/tool failures as non-blocking degradation", () => {
    for (const message of [
      "research_plan_not_accepted",
      "source unavailable",
      "model timeout",
      "module execution failed",
      "calendar unverified",
    ]) {
      expect(classifyFinanceFailure(message)).toMatchObject({
        runBlocking: false,
        degraded: true,
      });
    }
  });

  it("summarizes a mixed failure set with money as the only run-blocking class", () => {
    const result = summarizeFinanceFailures([
      "source unavailable",
      "model timeout",
      "cash_difference: 1000",
    ]);
    expect(result).toMatchObject({
      kind: "money_mismatch",
      runBlocking: true,
      degraded: true,
    });
    expect(result.blocking).toEqual(["cash_difference: 1000"]);
    expect(result.degradedKinds).toEqual(
      expect.arrayContaining(["source_unavailable", "model_unavailable"]),
    );
  });

  it("does not report a split adjustment as a degraded run", () => {
    // A split adjustment is a fact about the series, not a failed read. Before this,
    // every cycle holding a split-adjusted instrument reported degraded=true, so the
    // flag stopped distinguishing a real degradation from a routine price adjustment.
    expect(
      classifyFinanceFailure("CVS: split-adjusted for signal (1998-06-16 2:1, 2005-06-07 2:1)"),
    ).toMatchObject({ runBlocking: false, degraded: false });
    expect(
      summarizeFinanceFailures([
        "CVS: split-adjusted for signal (1998-06-16 2:1, 2005-06-07 2:1)",
        "MCD: split-adjusted for signal (1994-06-27 2:1, 1999-03-08 2:1)",
      ]),
    ).toMatchObject({ degraded: false, degradedKinds: [] });
  });

  it("does not report continuous exposure scaling as a blocked day", () => {
    // 2026-12-08: the day cycle placed four fills, then reported ok:false / blocked:true /
    // kind:"money_mismatch" because the scaling note contains the word "drawdown". A note
    // that says the ceiling moved is the opposite of an unresolved ownership state.
    expect(
      classifyFinanceFailure("drawdown 1.16% of peak: order ceilings scaled to 94%"),
    ).toMatchObject({ kind: "unknown", runBlocking: false, degraded: false });
    expect(
      classifyFinanceFailure("session loss 0.40% from open: order ceilings scaled to 84%"),
    ).toMatchObject({ runBlocking: false, degraded: false });
    // The halt itself still blocks: scaling and halting are different facts.
    expect(classifyFinanceFailure("authorized_drawdown_halt reached")).toMatchObject({
      kind: "money_mismatch",
      runBlocking: true,
    });
    expect(classifyFinanceFailure("broker reconciliation cashDifference 11.56")).toMatchObject({
      runBlocking: true,
    });
  });

  it("never claims to gate orders", () => {
    // The classifier describes a finished run. Order admission lives in the execution
    // gate; a field implying otherwise is how a phantom safety layer gets believed in.
    const fields = Object.keys(classifyFinanceFailure("cash_difference: 1000"));
    expect(fields).not.toContain("blocksAllOrders");
    expect(fields).not.toContain("blocksNewExposure");
  });
});
