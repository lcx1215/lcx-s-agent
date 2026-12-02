import { describe, expect, it } from "vitest";
import {
  reconcileCash,
  resolveCashFeeTreatment,
  type CashReconciliationInput,
  type CashReconciliationReceipt,
} from "./finance-cash-reconciliation.js";

const SNAPSHOT = "2026-10-29T20:00:00.000Z";
const OCC_CALL = "AAPL  261218C00150000";

function base(over: Partial<CashReconciliationInput> = {}): CashReconciliationInput {
  return {
    brokerCash: 100_000,
    brokerObservedAt: SNAPSHOT,
    declaredBaseline: 100_000,
    receipts: [],
    ...over,
  };
}

function fill(over: Partial<CashReconciliationReceipt> = {}): CashReconciliationReceipt {
  return {
    instrument: "AAPL",
    side: "buy",
    quantity: 10,
    price: 100,
    filledAt: "2026-10-29T19:00:00.000Z",
    ...over,
  };
}

describe("time-aware cash reconciliation", () => {
  it("reconciles a plain long equity buy", () => {
    const result = reconcileCash(base({ brokerCash: 99_000, receipts: [fill()] }));
    expect(result.netCashFlow).toBe(-1000);
    expect(result.cashDrift).toBe(0);
    expect(result.classification).toBe("reconciled");
  });

  it("applies the option contract multiplier so a $5 premium is $500 of cash", () => {
    const result = reconcileCash(
      base({
        brokerCash: 99_500,
        receipts: [fill({ instrument: OCC_CALL, quantity: 1, price: 5 })],
      }),
    );
    // The naive quantity*price model would see -5 and report a -5 drift.
    expect(result.netCashFlow).toBe(-500);
    expect(result.tradedNotional).toBe(500);
    expect(result.cashDrift).toBe(0);
    expect(result.classification).toBe("reconciled");
  });

  it("treats a short sale as a cash inflow and a cover as an outflow", () => {
    const shortOpen = reconcileCash(
      base({ brokerCash: 105_000, receipts: [fill({ side: "sell", quantity: 100, price: 50 })] }),
    );
    expect(shortOpen.netCashFlow).toBe(5000);
    expect(shortOpen.cashDrift).toBe(0);

    const cover = reconcileCash(
      base({
        brokerCash: 100_000,
        declaredBaseline: 105_000,
        receipts: [fill({ side: "buy", quantity: 100, price: 50 })],
      }),
    );
    expect(cover.netCashFlow).toBe(-5000);
    expect(cover.cashDrift).toBe(0);
  });

  it("excludes a fill that happened after the snapshot instead of calling it drift", () => {
    const result = reconcileCash(
      base({
        brokerCash: 100_000,
        receipts: [fill({ filledAt: "2026-10-30T15:00:00.000Z" })],
      }),
    );
    expect(result.includedReceipts).toBe(0);
    expect(result.pendingReceipts).toBe(1);
    expect(result.netCashFlow).toBe(0);
    expect(result.classification).toBe("reconciled");
  });

  it("explains a residual equal to broker-debited fees", () => {
    const result = reconcileCash(base({ brokerCash: 98_998, receipts: [fill()], brokerFees: 2 }));
    expect(result.cashDrift).toBe(-2);
    expect(result.unexplained).toBe(0);
    expect(result.classification).toBe("reconciled");
  });

  it("includes broker-reported unsettled cash so the book still reconciles", () => {
    // Proceeds of the sale are unsettled: brokerCash is unchanged and the $1,000 sits in
    // unsettled cash. Adding it back makes the implied starting cash line up exactly.
    const result = reconcileCash(
      base({
        brokerCash: 100_000,
        receipts: [fill({ side: "sell", quantity: 10, price: 100 })],
        brokerUnsettledCash: 1000,
      }),
    );
    expect(result.netCashFlow).toBe(1000);
    expect(result.cashDrift).toBe(0);
    expect(result.classification).toBe("reconciled");
  });

  it("classifies a residual bounded by unsettled cash as pending, not drift", () => {
    const result = reconcileCash(
      base({
        brokerCash: 99_000,
        receipts: [fill({ side: "sell", quantity: 10, price: 100 })],
        brokerUnsettledCash: 1000,
      }),
    );
    expect(result.classification).toBe("pending_settlement");
  });

  it("reports a genuine unexplained drift", () => {
    const result = reconcileCash(base({ brokerCash: 98_000, receipts: [fill()] }));
    expect(result.unexplained).toBe(-1000);
    expect(result.classification).toBe("unexplained_drift");
  });

  it("lets a recorded cash adjustment explain the drift", () => {
    const result = reconcileCash(
      base({
        brokerCash: 98_000,
        receipts: [fill()],
        adjustments: [{ cashDelta: -1000 }],
      }),
    );
    expect(result.unexplained).toBe(0);
    expect(result.classification).toBe("reconciled");
  });

  it("reports no broker cash instead of guessing", () => {
    const result = reconcileCash(base({ brokerCash: null }));
    expect(result.classification).toBe("no_broker_cash");
    expect(result.impliedStartingCash).toBeNull();
  });
});

describe("fee debit convention", () => {
  it("does not subtract a fee the venue only recognizes", () => {
    // The paper venue reports the FEE but leaves cash at 99,000. Subtracting the fee here is
    // what used to manufacture a phantom $2 drift in the other direction.
    const result = reconcileCash(
      base({
        brokerCash: 99_000,
        receipts: [fill()],
        brokerFees: 2,
        feeTreatment: "not_debited",
      }),
    );
    expect(result.unexplained).toBe(0);
    expect(result.classification).toBe("reconciled");
    expect(result.brokerFees).toBe(2);
  });

  it("does not subtract a fee the recorded adjustments already contain", () => {
    // A reconciliation plug is derived from broker cash, so it already carries the fee.
    const result = reconcileCash(
      base({
        brokerCash: 98_998,
        adjustments: [{ cashDelta: -1002 }],
        brokerFees: 2,
        feeTreatment: "already_in_adjustments",
      }),
    );
    expect(result.unexplained).toBe(0);
    expect(result.classification).toBe("reconciled");
  });

  it("reports both residuals when the convention is unknown", () => {
    const result = reconcileCash(
      base({
        brokerCash: 98_998,
        receipts: [fill()],
        brokerFees: 2,
        feeTreatment: "unknown",
      }),
    );
    // Neither convention is proven, so the residual is stated and the other reading is offered.
    expect(result.unexplained).toBe(-2);
    expect(result.unexplainedUnderAlternateFeeTreatment).toBe(0);
    expect(result.classification).toBe("unexplained_drift");
    expect(result.reasons.join(" ")).toContain("debit convention is unproven");
  });

  it("refuses a fee passed as an ordinary cash flow", () => {
    expect(() =>
      reconcileCash(base({ cashFlows: [{ kind: "fee", amount: -2, activityId: "fee-1" }] })),
    ).toThrow(/brokerFees/);
  });
});

describe("non-trade cash flows", () => {
  it("counts a dividend as explained cash instead of a drift", () => {
    const withFlow = reconcileCash(
      base({
        brokerCash: 100_050,
        cashFlows: [{ kind: "dividend", amount: 50, instrument: "AAPL", activityId: "div-1" }],
      }),
    );
    expect(withFlow.cashFlows.dividend).toBe(50);
    expect(withFlow.unexplained).toBe(0);
    expect(withFlow.classification).toBe("reconciled");

    const withoutFlow = reconcileCash(base({ brokerCash: 100_050 }));
    expect(withoutFlow.unexplained).toBe(50);
    expect(withoutFlow.classification).toBe("unexplained_drift");
  });

  it("keeps margin interest signed so a charge does not read as income", () => {
    const result = reconcileCash(
      base({
        brokerCash: 99_950,
        cashFlows: [{ kind: "interest", amount: -50, activityId: "int-1" }],
      }),
    );
    expect(result.cashFlows.interest).toBe(-50);
    expect(result.unexplained).toBe(0);
  });
});

describe("resolveCashFeeTreatment", () => {
  it("reports no convention when the window carries no fee", () => {
    expect(
      resolveCashFeeTreatment({
        brokerFees: 0,
        residualWithoutFee: 0,
        brokerReportsFeesNotDebited: null,
      }),
    ).toMatchObject({ treatment: "not_debited" });
  });

  it("believes the broker when it says it did not debit", () => {
    expect(
      resolveCashFeeTreatment({
        brokerFees: 2,
        residualWithoutFee: -2,
        brokerReportsFeesNotDebited: true,
      }).treatment,
    ).toBe("not_debited");
  });

  it("calls a fee already inside the adjustments by its name", () => {
    expect(
      resolveCashFeeTreatment({
        brokerFees: 24.19,
        residualWithoutFee: 0,
        brokerReportsFeesNotDebited: false,
      }),
    ).toMatchObject({ treatment: "already_in_adjustments" });
  });

  it("recognizes a fee the book never recorded", () => {
    const decision = resolveCashFeeTreatment({
      brokerFees: 2,
      residualWithoutFee: -2,
      brokerReportsFeesNotDebited: false,
    });
    expect(decision.treatment).toBe("debited");
    expect(decision.reason).toContain("residual is exactly the fee");
  });

  it("stays unknown when neither convention fits", () => {
    expect(
      resolveCashFeeTreatment({
        brokerFees: 2,
        residualWithoutFee: -7,
        brokerReportsFeesNotDebited: false,
      }).treatment,
    ).toBe("unknown");
  });

  it("stays unknown without a residual to test against", () => {
    expect(
      resolveCashFeeTreatment({
        brokerFees: 2,
        residualWithoutFee: null,
        brokerReportsFeesNotDebited: null,
      }).treatment,
    ).toBe("unknown");
  });
});
