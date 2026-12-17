import fs from "node:fs/promises";
import os from "node:os";
import path from "node:path";
import { afterEach, describe, expect, it, vi } from "vitest";
import { readFinanceBarLedger } from "./finance-bar-ledger.js";
import {
  annualisedVol,
  attemptCycleOrder,
  currentWeightsFromPositions,
  lastCompletedMonthEnd,
  markBarConsistencyIssue,
  markInstantForBarDate,
  receiptsForVenue,
  recordCycleFill,
  refreshFinanceEodBarsAndMarks,
  financeBulkLiquidationFraction,
  financeRebalanceEffectiveBand,
  financeRebalanceExcess,
  financeShouldEmitExitTarget,
  selectPendingAgentDecision,
  solveInvalidationPrice,
  venueReconciliationIssue,
} from "./finance-daily-cycle.js";
import { FINANCE_EXECUTION_RECEIPT_SCHEMA } from "./finance-execution-adapter.js";

describe("orphan exit targets", () => {
  it("gives an exit-only orphan a zero target so it can be sold", () => {
    expect(
      financeShouldEmitExitTarget({
        weight: 0.026,
        targeted: false,
        withheld: false,
        exitOnly: true,
        priced: true,
      }),
    ).toBe(true);
  });

  it("gives a withheld-rule orphan a zero target", () => {
    expect(
      financeShouldEmitExitTarget({
        weight: 0.03,
        targeted: false,
        withheld: true,
        exitOnly: false,
        priced: true,
      }),
    ).toBe(true);
  });

  it("leaves a name that already has a target alone", () => {
    expect(
      financeShouldEmitExitTarget({
        weight: 0.02,
        targeted: true,
        withheld: false,
        exitOnly: true,
        priced: true,
      }),
    ).toBe(false);
  });

  it("ignores a flat position", () => {
    expect(
      financeShouldEmitExitTarget({
        weight: 0,
        targeted: false,
        withheld: true,
        exitOnly: true,
        priced: true,
      }),
    ).toBe(false);
  });

  it("never sells an orphan it could not price this cycle", () => {
    // Absent from the target table because its bars failed to load is a data gap, not an exit.
    expect(
      financeShouldEmitExitTarget({
        weight: 0.03,
        targeted: false,
        withheld: true,
        exitOnly: true,
        priced: false,
      }),
    ).toBe(false);
  });
});

describe("bulk liquidation guard", () => {
  it("counts only zero-target sells against the book", () => {
    const drift = [
      { action: "sell", target: 0, notional: 600 },
      { action: "sell", target: 0.02, notional: 300 },
      { action: "buy", target: 0.1, notional: 900 },
    ];
    expect(financeBulkLiquidationFraction(drift, 1000)).toBeCloseTo(0.6, 9);
  });

  it("returns zero when the book has no value to liquidate", () => {
    expect(financeBulkLiquidationFraction([], 0)).toBe(0);
  });
});

describe("rebalance band", () => {
  it("is inert when the absolute band exceeds a small position's whole weight", () => {
    // 2% target, 1 point of drift, 5% band: the old arithmetic never traded.
    expect(financeRebalanceExcess({ delta: 0.01, goal: 0.02, band: 0.05, bypass: false })).toBe(0);
  });

  it("acts on the same drift once the band is proportional to the weight", () => {
    // 25% of a 2% weight is a 0.5% tolerance, so 1 point of drift leaves 0.5 to trade.
    expect(
      financeRebalanceExcess({
        delta: 0.01,
        goal: 0.02,
        band: 0.05,
        bandFraction: 0.25,
        bypass: false,
      }),
    ).toBeCloseTo(0.005, 9);
  });

  it("keeps the full absolute band for a concentrated position", () => {
    // 30% weight, 8 points of drift: the 5% band is tighter than 25% of 30%.
    expect(
      financeRebalanceExcess({
        delta: 0.08,
        goal: 0.3,
        band: 0.05,
        bandFraction: 0.25,
        bypass: false,
      }),
    ).toBeCloseTo(0.03, 9);
  });

  it("acts on the whole delta for exits and fresh entries", () => {
    expect(
      financeRebalanceExcess({
        delta: -0.02,
        goal: 0,
        band: 0.05,
        bandFraction: 0.25,
        bypass: true,
      }),
    ).toBeCloseTo(0.02, 9);
  });

  it("uses the same effective band for excess and for the execution authorization", () => {
    // Regression: 2026-12-16 paper book. IWM goal 17.62%, current 11.07% (delta 6.55pp).
    // The cycle planned 20552 notional with a 4.41% proportional band, but the safety gate
    // received the raw 5% absolute band and refused it for authorization_exceeded. The two
    // ends must share one band value or the proportional-band fix never reaches an order.
    const goal = 0.1762;
    const band = 0.05;
    const bandFraction = 0.25;
    const delta = 0.0655;
    const effectiveBand = financeRebalanceEffectiveBand({ goal, band, bandFraction });

    expect(effectiveBand).toBeCloseTo(Math.min(band, goal * bandFraction), 9);

    const plannedExcess = financeRebalanceExcess({
      delta,
      goal,
      band,
      bandFraction,
      bypass: false,
    });
    // Safety gate computes bandValue = driftBandFraction * equity and subtracts it from the
    // signed gap. With the shared band, the whole planned excess clears the gate; with the
    // raw absolute band it does not.
    const equity = 959536.084;
    const safetyCeiling = Math.max(0, delta * equity - effectiveBand * equity);
    expect(plannedExcess * equity).toBeLessThanOrEqual(safetyCeiling + 0.01);

    const staleAbsoluteCeiling = Math.max(0, delta * equity - band * equity);
    expect(plannedExcess * equity).toBeGreaterThan(staleAbsoluteCeiling + 0.01);
  });
});
import type { FinanceExecutionReceipt } from "./finance-execution-adapter.js";
import { FinanceExecutionSafetyTerminalFailureError } from "./finance-execution-safety.js";
import type { FinancePosition } from "./finance-position-ledger.js";
import {
  appendFinanceExecutionReceipt,
  appendFinancePositionMark,
  readFinancePositionLedger,
} from "./finance-position-ledger.js";

const refreshAlpacaCollect = vi.hoisted(() => vi.fn());
const refreshChinaCollect = vi.hoisted(() => vi.fn());
vi.mock("./finance-market-collection-registry.js", async (importOriginal) => ({
  ...(await importOriginal<typeof import("./finance-market-collection-registry.js")>()),
  createFinanceMarketCollectionRegistry: () => [
    { id: "alpaca_daily_history", collect: refreshAlpacaCollect },
    { id: "china_reachable_us_eod_history", collect: refreshChinaCollect },
  ],
  resolveFinanceMarketCollectionRegistryOptionsFromEnv: () => ({}),
}));

const bar = (date: string, close: number) => ({ date, close });

describe("lastCompletedMonthEnd", () => {
  it("skips the current month even when it already has bars", () => {
    const months = [
      bar("2026-06-30", 1),
      bar("2026-07-31", 2),
      bar("2026-08-31", 3),
      bar("2026-09-18", 4),
    ];
    // September has data but is not finished; the signal must not use it.
    expect(lastCompletedMonthEnd(months, "2026-09-20T00:00:00.000Z")?.date).toBe("2026-08-31");
  });

  it("returns the last month end once the month has rolled over", () => {
    const months = [bar("2026-08-31", 3), bar("2026-09-30", 4)];
    expect(lastCompletedMonthEnd(months, "2026-10-02T00:00:00.000Z")?.date).toBe("2026-09-30");
  });

  it("is undefined when nothing precedes the current month", () => {
    const months = [bar("2026-09-18", 4)];
    expect(lastCompletedMonthEnd(months, "2026-09-20T00:00:00.000Z")).toBeUndefined();
  });

  it("stays constant across the whole month", () => {
    // The property the whole design rests on: the anchor cannot move intra-month,
    // otherwise the monthly rule degrades into a daily one.
    const months = [bar("2026-07-31", 2), bar("2026-08-31", 3), bar("2026-09-18", 4)];
    const seen = new Set(
      ["2026-09-01", "2026-09-10", "2026-09-18", "2026-09-30"].map(
        (day) => lastCompletedMonthEnd(months, `${day}T12:00:00.000Z`)?.date,
      ),
    );
    expect([...seen]).toEqual(["2026-08-31"]);
  });
});

describe("markInstantForBarDate", () => {
  it("prices a closed session with its own close", () => {
    expect(markInstantForBarDate("2026-09-18", "2026-09-20T12:00:00.000Z")).toBe(
      "2026-09-18T20:00:00.000Z",
    );
  });

  it("uses the New York close offset for winter bars and rejects an invalid asOf", () => {
    expect(markInstantForBarDate("2026-01-21", "2026-01-21T22:00:00.000Z")).toBe(
      "2026-01-21T21:00:00.000Z",
    );
    expect(markInstantForBarDate("2026-01-21", "not-a-date")).toBeUndefined();
  });

  it("does not relabel an unclosed bar with the run instant", () => {
    expect(markInstantForBarDate("2026-09-20", "2026-09-20T12:00:00.000Z")).toBeUndefined();
  });

  it("gives the same instant to the same date, which is what makes a re-run add nothing", () => {
    // The mark store is idempotent on (instrument, at), so the whole "one mark per day" property
    // rests on this being a function of the date alone and not of when the run happened.
    const first = markInstantForBarDate("2026-09-18", "2026-09-18T21:00:00.000Z");
    const second = markInstantForBarDate("2026-09-18", "2026-09-19T04:00:00.000Z");
    expect(first).toBe(second);
  });
});

describe("markBarConsistencyIssue", () => {
  const latestBar = { date: "2026-09-18", close: 100 };

  it("accepts a mark from the exact same completed bar", () => {
    expect(
      markBarConsistencyIssue(
        { price: 100, at: "2026-09-18T20:00:00.000Z" },
        latestBar,
        "2026-09-21T12:00:00.000Z",
      ),
    ).toBeNull();
  });

  it("rejects a mark whose clock is ahead of the latest bar", () => {
    expect(
      markBarConsistencyIssue(
        { price: 101, at: "2026-09-21T12:00:00.000Z" },
        latestBar,
        "2026-09-21T12:00:00.000Z",
      ),
    ).toContain("does not match latest EOD bar close");
  });

  it("rejects a price mismatch at the same close instant", () => {
    expect(
      markBarConsistencyIssue(
        { price: 101, at: "2026-09-18T20:00:00.000Z" },
        latestBar,
        "2026-09-21T12:00:00.000Z",
      ),
    ).toContain("price 101");
  });
});

describe("solveInvalidationPrice", () => {
  it("solves a stop that makes risk sizing land on the intended notional", () => {
    // 100k equity, 1% risk fraction -> size = 1000 / stop.
    // Wanting 10k means a 10% stop, so the level is 10% below 200.
    expect(solveInvalidationPrice(200, 10_000, 100_000)).toBeCloseTo(180, 2);
  });

  it("places sell-side invalidation above the reference price", () => {
    expect(solveInvalidationPrice(200, 10_000, 100_000, "sell")).toBeCloseTo(220, 2);
  });

  it("gives different stops to different notionals instead of one flat stop", () => {
    // This is the regression the fix addresses: a fixed 15% stop made every
    // instrument size the same, flattening the inverse-volatility allocation.
    const small = solveInvalidationPrice(200, 4_000, 100_000);
    const large = solveInvalidationPrice(200, 10_000, 100_000);
    // Bigger order -> tighter stop -> the level sits CLOSER to the current price.
    expect(large).toBeGreaterThan(small);
    expect(small).not.toBe(large);
  });

  it("clamps a stop that would be too tight to survive ordinary noise", () => {
    // Wanting the whole book in one order solves to a 1% stop; that is not tradeable.
    expect(solveInvalidationPrice(100, 100_000, 100_000)).toBeCloseTo(95, 2);
  });

  it("clamps a stop that would be absurdly wide", () => {
    expect(solveInvalidationPrice(100, 100, 100_000)).toBeCloseTo(70, 2);
  });

  it("falls back to the widest stop when notional is zero", () => {
    expect(solveInvalidationPrice(100, 0, 100_000)).toBeCloseTo(70, 2);
  });
});

describe("attemptCycleOrder", () => {
  it("passes a refusal through untouched", async () => {
    const outcome = {
      ok: false as const,
      stage: "place" as const,
      refusals: ["risk_budget_order_count_exceeded"],
    };
    const result = await attemptCycleOrder(async () => outcome);
    expect(result).toBe(outcome);
  });

  it("turns a thrown adapter error into a refusal instead of aborting the cycle", async () => {
    const result = await attemptCycleOrder(async () => {
      throw new Error("Alpaca order rejected (http 422): insufficient buying power");
    });
    expect(result.ok).toBe(false);
    if (result.ok) {
      return;
    }
    // The reason has to survive: a refusal that says only "something failed" is not actionable.
    expect(result.refusals.join(" ")).toContain("order path threw");
    expect(result.refusals.join(" ")).toContain("insufficient buying power");
  });

  it("keeps the venue's own reason from a dispatch error's cause", async () => {
    const result = await attemptCycleOrder(async () => {
      throw new Error("execution was not accepted by the venue", {
        cause: new Error("order rejected: 模拟交易不支持止损限价单"),
      });
    });
    expect(result.ok).toBe(false);
    if (result.ok) {
      return;
    }
    expect(result.refusals.join(" ")).toContain("cause=");
    expect(result.refusals.join(" ")).toContain("止损限价单");
  });

  it("contains an order whose fill state never resolved", async () => {
    const result = await attemptCycleOrder(async () => {
      throw new Error("Alpaca order ord-77 was submitted but its fill state is unknown");
    });
    expect(result.ok).toBe(false);
    if (result.ok) {
      return;
    }
    // The order id must reach the operator: the order exists even though the receipt does not.
    expect(result.refusals.join(" ")).toContain("ord-77");
  });

  it("keeps a durable typed rejection as a contained refusal, not an uncertain book stop", async () => {
    const result = await attemptCycleOrder(async () => {
      throw new FinanceExecutionSafetyTerminalFailureError(
        "claim",
        "rejected",
        { phase: "execute", disposition: "definite_rejection", venueResponse: { httpStatus: 422 } },
        new Error("private response"),
      );
    });
    expect(result.ok).toBe(false);
    if (!result.ok) {
      expect("uncertain" in result).toBe(false);
    }
  });
});

const PAST = "2026-09-10T00:00:00Z";

function cycleReceipt(overrides: Partial<FinanceExecutionReceipt> = {}): FinanceExecutionReceipt {
  const quantity = overrides.quantity ?? 10;
  const fillPrice = overrides.fill?.fillPrice ?? 100;
  return {
    schemaVersion: FINANCE_EXECUTION_RECEIPT_SCHEMA,
    receiptId: "cycle-receipt-1",
    intentId: "cycle-intent-1",
    runAuthorizationId: "cycle-run",
    adapterId: "alpaca-venue",
    adapterKind: "venue",
    venue: "alpaca:paper",
    instrument: "SPY",
    side: "buy",
    orderType: "market",
    quantity,
    referencePrice: fillPrice,
    referencePriceAt: PAST,
    notional: fillPrice * quantity,
    fill: { filledQuantity: quantity, fillPrice, filledAt: PAST, venueRef: "alpaca:paper:ord-1" },
    executionAuthority: "declared_execution_adapter_required",
    recordedAt: PAST,
    ...overrides,
  };
}

const tempDirs: string[] = [];
afterEach(async () => {
  await Promise.all(tempDirs.splice(0).map((dir) => fs.rm(dir, { recursive: true, force: true })));
  vi.clearAllMocks();
});
async function storeDirectory(): Promise<string> {
  const directory = await fs.mkdtemp(path.join(os.tmpdir(), "finance-cycle-"));
  tempDirs.push(directory);
  return directory;
}

describe("venueReconciliationIssue", () => {
  it("says nothing when the venue and the ledger agree", () => {
    expect(
      venueReconciliationIssue({
        instrument: "SPY",
        openOrders: 0,
        venueQuantity: 10,
        ledgerQuantity: 10,
      }),
    ).toBeNull();
  });

  it("refuses when the venue already has an open order for the instrument", () => {
    // The duplicate by construction: the previous order is still working there.
    const issue = venueReconciliationIssue({
      instrument: "SPY",
      openOrders: 1,
      venueQuantity: 0,
      ledgerQuantity: 0,
    });
    expect(issue).toContain("open order");
  });

  it("refuses when the venue holds more than the ledger knows about", () => {
    // A fill the ledger missed. Buying again would over-size a position that is already there.
    const issue = venueReconciliationIssue({
      instrument: "SPY",
      openOrders: 0,
      venueQuantity: 10,
      ledgerQuantity: 0,
    });
    expect(issue).toContain("out of sync");
    expect(issue).toContain("10");
    expect(issue).toContain("0");
  });

  it("does not treat an unknown venue quantity as agreement", () => {
    // Absent is not zero: nothing was read for this instrument, so there is nothing to compare.
    expect(
      venueReconciliationIssue({ instrument: "SPY", openOrders: 0, ledgerQuantity: 10 }),
    ).toBeNull();
  });
});

describe("receiptsForVenue", () => {
  // Measured, not assumed: a `--venue paper --place` rehearsal writes fills the venue will
  // never hold, and reading them into an alpaca run made every instrument fail reconciliation
  // with "out of sync" — permanently, because nothing in the system can remove them.
  const simulated = cycleReceipt({ adapterKind: "paper", venue: "paper" });
  const atVenue = cycleReceipt({ adapterKind: "venue", venue: "alpaca:paper" });

  it("reads only simulated fills for a paper run", () => {
    const picked = receiptsForVenue([simulated, atVenue], "paper");
    expect(picked.map((item) => item.venue)).toEqual(["paper"]);
  });

  it("reads only venue fills for an alpaca run, so a rehearsal cannot brick it", () => {
    const picked = receiptsForVenue([simulated, atVenue], "alpaca");
    expect(picked.map((item) => item.venue)).toEqual(["alpaca:paper"]);
  });

  it("excludes a fill from a different venue even when it is a real one", () => {
    // Another broker's fill is not this account's book. Both are `adapterKind: "venue"`, so
    // the venue name is what separates them.
    const elsewhere = cycleReceipt({ adapterKind: "venue", venue: "ibkr:live" });
    expect(receiptsForVenue([elsewhere, atVenue], "alpaca").map((item) => item.venue)).toEqual([
      "alpaca:paper",
    ]);
  });
});

function position(overrides: Partial<FinancePosition> = {}): FinancePosition {
  return { instrument: "SPY", quantity: 10, averageCost: 100, realizedPnl: 0, ...overrides };
}

describe("currentWeightsFromPositions", () => {
  it("weights a priced position by its mark", () => {
    const { weights, unpriced } = currentWeightsFromPositions(
      [position({ markPrice: 500 })],
      100_000,
    );
    // 10 shares at 500 out of 100k.
    expect(weights.get("SPY")).toBeCloseTo(0.05, 6);
    expect(unpriced).toEqual([]);
  });

  it("reports a held position with no mark instead of calling it flat", () => {
    // The duplicate-order shape: the position is real, the price is missing, and a silent
    // zero weight here is what makes the cycle buy the same thing again tomorrow.
    const { weights, unpriced } = currentWeightsFromPositions([position({})], 100_000);
    expect(weights.has("SPY")).toBe(false);
    expect(unpriced).toEqual(["SPY"]);
  });

  it("drops a flat position into neither bucket", () => {
    const { weights, unpriced } = currentWeightsFromPositions([position({ quantity: 0 })], 100_000);
    expect(weights.has("SPY")).toBe(false);
    // A flat position must not be reported as unpriced: that would refuse trades forever.
    expect(unpriced).toEqual([]);
  });

  it("weights nothing when equity is unusable", () => {
    const { weights } = currentWeightsFromPositions([position({ markPrice: 500 })], 0);
    expect(weights.size).toBe(0);
  });
});

describe("recordCycleFill", () => {
  it("writes the fill to the ledger, so the next cycle does not buy the same thing again", async () => {
    const directory = await storeDirectory();
    const record = await recordCycleFill({ directory, receipt: cycleReceipt() });
    expect(record.recorded).toBe(true);
    expect(record.marked).toBe(true);
    expect(record.quantity).toBe(10);
    expect(record.notional).toBeCloseTo(1_000, 2);
    expect(record.committedNotional).toBeCloseTo(1_000, 2);

    // The property that matters: tomorrow's cycle reads current weights from this ledger,
    // and it needs a PRICE to do that. A receipt without a mark is a position the next run
    // cannot weight — which reads exactly like an empty book.
    const ledger = await readFinancePositionLedger(directory);
    expect(ledger.ledger.positions[0]).toMatchObject({
      instrument: "SPY",
      quantity: 10,
      markPrice: 100,
    });
  });

  it("weights the position it just recorded, so the next cycle sees it", async () => {
    const directory = await storeDirectory();
    await recordCycleFill({ directory, receipt: cycleReceipt() });
    const ledger = await readFinancePositionLedger(directory);
    const derived = currentWeightsFromPositions(ledger.ledger.positions, 100_000);
    // 10 shares at 100 out of 100k — without the mark this would be `unpriced` instead.
    expect(derived.unpriced).toEqual([]);
    expect(derived.weights.get("SPY")).toBeCloseTo(0.01, 6);
  });

  it("accumulates committed notional across the run", async () => {
    const directory = await storeDirectory();
    const first = await recordCycleFill({ directory, receipt: cycleReceipt() });
    const second = await recordCycleFill({
      directory,
      receipt: cycleReceipt({ receiptId: "cycle-receipt-2", intentId: "cycle-intent-2" }),
      committedNotional: first.committedNotional,
    });
    expect(second.committedNotional).toBeCloseTo(2_000, 2);
  });

  it("records nothing when the venue reported no fill, instead of inventing a position", async () => {
    const directory = await storeDirectory();
    const record = await recordCycleFill({
      directory,
      receipt: cycleReceipt({
        fill: { filledQuantity: 0, fillPrice: 0, filledAt: PAST, venueRef: "alpaca:paper:ord-2" },
      }),
    });
    expect(record.recorded).toBe(false);
    expect(record.quantity).toBe(0);
    expect(record.committedNotional).toBe(0);
    expect(record.refusal).toContain("no fill");
    // The venue reference survives so the order can be reconciled by hand.
    expect(record.refusal).toContain("ord-2");
    const ledger = await readFinancePositionLedger(directory);
    expect(ledger.ledger.positions).toHaveLength(0);
  });

  it("still counts committed money when the ledger write fails", async () => {
    const directory = await storeDirectory();
    await fs.writeFile(path.join(directory, "blocked"), "not a directory");
    const record = await recordCycleFill({
      directory: path.join(directory, "blocked"),
      receipt: cycleReceipt(),
      committedNotional: 500,
    });
    expect(record.recorded).toBe(false);
    // The order exists at the venue whether or not the write landed: under-counting here
    // would let the run exceed the instrument cap on money it has already spent.
    expect(record.committedNotional).toBeCloseTo(1_500, 2);
    expect(record.refusal).toContain("ledger write failed");
  });
});

describe("annualisedVol", () => {
  it("is undefined rather than zero when there is too little history", () => {
    expect(Number.isFinite(annualisedVol([1, 2, 3]))).toBe(false);
  });

  it("scales with the dispersion of returns", () => {
    const calm = Array.from({ length: 120 }, (_, index) => 100 + (index % 2) * 0.1);
    const wild = Array.from({ length: 120 }, (_, index) => 100 + (index % 2) * 10);
    expect(annualisedVol(wild)).toBeGreaterThan(annualisedVol(calm));
  });
});

describe("refreshFinanceEodBarsAndMarks", () => {
  const collectionRow = (
    date: string,
    close: number,
    providerName = "Alpaca",
    sourceUrlOrArtifact = "https://data.alpaca.markets/v2/stocks/SPY/bars?feed=iex",
  ) => ({
    providerName,
    sourceTimestamp: `${date}T20:00:00.000Z`,
    observedAt: `${date}T20:01:00.000Z`,
    sourceUrlOrArtifact,
    data: { date, open: close, high: close + 1, low: close - 1, close, volume: 1000 },
  });

  async function openPosition(directory: string, instrument = "SPY"): Promise<void> {
    await appendFinanceExecutionReceipt(directory, cycleReceipt({ instrument }));
    await appendFinancePositionMark(directory, {
      instrument,
      price: 680,
      at: "2026-09-16T20:00:00.000Z",
    });
  }

  it("files the newest completed session and re-prices an open position with its close", async () => {
    refreshAlpacaCollect.mockResolvedValueOnce([
      collectionRow("2026-09-17", 700),
      collectionRow("2026-09-18", 710),
      {
        ...collectionRow("2026-09-19", 900),
        data: { date: "2026-09-19", close: 900 },
      },
    ]);
    const directory = await storeDirectory();
    await openPosition(directory);
    const result = await refreshFinanceEodBarsAndMarks({
      directory,
      asOf: "2026-09-20T00:00:00.000Z",
      instruments: ["SPY"],
    });

    expect(result.barsFiled).toEqual([
      {
        instrument: "SPY",
        marketDate: "2026-09-18",
        providerName: "Alpaca",
        sourceObservedAt: "2026-09-18T20:01:00.000Z",
        barCount: 1,
        newBarCount: 1,
        appended: true,
      },
    ]);
    expect(result.marksFiled).toHaveLength(1);
    expect(result.marksFiled[0]).toEqual(
      expect.objectContaining({
        instrument: "SPY",
        price: 710,
        at: "2026-09-18T20:00:00.000Z",
        appended: true,
      }),
    );
    expect(result.dataIssues).toEqual([]);
    expect(result.unpricedHoldings).toEqual([]);
    expect(
      (
        await readFinanceBarLedger(directory, {
          instrument: "SPY",
          asOf: "2026-09-18T19:59:59.000Z",
        })
      ).bars,
    ).toEqual([]);
    expect(
      (
        await readFinanceBarLedger(directory, {
          instrument: "SPY",
          asOf: "2026-09-18T20:00:59.999Z",
        })
      ).bars,
    ).toEqual([]);
    expect(
      (
        await readFinanceBarLedger(directory, {
          instrument: "SPY",
          asOf: "2026-09-18T20:01:00.000Z",
        })
      ).bars,
    ).toEqual([expect.objectContaining({ date: "2026-09-18", close: 710 })]);
  });

  it("re-prices only the scoped account, never another venue's book", async () => {
    refreshAlpacaCollect.mockResolvedValueOnce([collectionRow("2026-09-18", 710)]);
    const directory = await storeDirectory();
    await openPosition(directory); // legacy Alpaca:paper SPY lot
    const result = await refreshFinanceEodBarsAndMarks({
      directory,
      asOf: "2026-09-20T00:00:00.000Z",
      instruments: ["SPY"],
      accountScope: { accountId: "moomoo-account", venue: "moomoo:paper" },
    });

    expect(result.marksFiled).toEqual([]);
    const ledger = await readFinancePositionLedger(directory);
    expect(
      ledger.marks.find(
        (mark) => mark.instrument === "SPY" && mark.at === "2026-09-18T20:00:00.000Z",
      ),
    ).toBeUndefined();
  });

  it("fails open when the source returns nothing, without touching marks", async () => {
    refreshAlpacaCollect.mockResolvedValueOnce([]);
    refreshChinaCollect.mockResolvedValueOnce([]);
    const directory = await storeDirectory();
    await openPosition(directory);
    const result = await refreshFinanceEodBarsAndMarks({
      directory,
      asOf: "2026-09-20T00:00:00.000Z",
      instruments: ["SPY"],
    });

    expect(result.barsFiled).toEqual([]);
    expect(result.marksFiled).toEqual([]);
    expect(result.unpricedHoldings).toEqual(["SPY"]);
    expect(result.dataIssues).toEqual([
      "SPY: no complete OHLC row from configured EOD sources (" +
        "alpaca_daily_history: returned 0 row(s), none usable as a complete OHLCV bar; " +
        "china_reachable_us_eod_history: returned 0 row(s), none usable as a complete OHLCV bar)",
    ]);
    expect(refreshAlpacaCollect).toHaveBeenCalledWith(
      expect.objectContaining({ instrument: "SPY", collection: "eod_history", limit: 1 }),
      expect.any(AbortSignal),
    );
  });

  it("names each provider's failure so a bar-less night run is attributable", async () => {
    refreshAlpacaCollect.mockRejectedValueOnce(new Error("alpaca 401 unauthorized"));
    refreshChinaCollect.mockRejectedValueOnce(new Error("sina timeout after 60s"));
    const directory = await storeDirectory();
    const result = await refreshFinanceEodBarsAndMarks({
      directory,
      asOf: "2026-09-20T00:00:00.000Z",
      instruments: ["SPY"],
    });

    expect(result.barsFiled).toEqual([]);
    expect(result.dataIssues).toEqual([
      "SPY: no complete OHLC row from configured EOD sources (" +
        "alpaca_daily_history: alpaca 401 unauthorized; " +
        "china_reachable_us_eod_history: sina timeout after 60s)",
    ]);
  });

  it("distinguishes a returned-but-unusable row from a provider outage", async () => {
    refreshAlpacaCollect.mockResolvedValueOnce([
      {
        ...collectionRow("2026-09-18", 710),
        data: { date: "2026-09-18", open: 710, high: 700, low: 720, close: 710 },
      },
    ]);
    refreshChinaCollect.mockRejectedValueOnce(new Error("network unreachable"));
    const directory = await storeDirectory();
    const result = await refreshFinanceEodBarsAndMarks({
      directory,
      asOf: "2026-09-20T00:00:00.000Z",
      instruments: ["SPY"],
    });

    expect(result.barsFiled).toEqual([]);
    expect(result.dataIssues).toEqual([
      "SPY: no complete OHLC row from configured EOD sources (" +
        "alpaca_daily_history: returned 1 row(s), none usable as a complete OHLCV bar; " +
        "china_reachable_us_eod_history: network unreachable)",
    ]);
  });

  it("falls back to the existing regional EOD source when Alpaca history is unavailable", async () => {
    refreshAlpacaCollect.mockRejectedValueOnce(new Error("provider unavailable"));
    refreshChinaCollect.mockResolvedValueOnce([
      collectionRow(
        "2026-09-18",
        710,
        "sina-us-eod-history",
        "https://stock.finance.sina.com.cn/usstock/api/jsonp_v2.php/var%20_lcx/US_MinKService.getDailyK?symbol=SPY&___qn=3",
      ),
    ]);
    const directory = await storeDirectory();
    const result = await refreshFinanceEodBarsAndMarks({
      directory,
      asOf: "2026-09-20T00:00:00.000Z",
      instruments: ["SPY"],
    });

    expect(result.barsFiled).toEqual([
      expect.objectContaining({
        instrument: "SPY",
        marketDate: "2026-09-18",
        providerName: "sina-us-eod-history",
      }),
    ]);
    expect(refreshAlpacaCollect).toHaveBeenCalledTimes(1);
    expect(refreshChinaCollect).toHaveBeenCalledTimes(1);
  });
});

describe("selectPendingAgentDecision", () => {
  const base = {
    schemaVersion: "lcx_finance_trade_journal_v1" as const,
    accountId: "acct-1",
    venue: "moomoo:paper",
    instrument: "SPY",
    side: "buy" as const,
    thesis: "agent thesis",
    quantity: 10,
    stopPrice: 700,
  };

  it("takes the latest entry per id and ignores a decision already resolved", () => {
    const entries = [
      {
        ...base,
        entryId: "decision-1",
        at: "2026-11-08T14:00:00.000Z",
        status: "proposed" as const,
      },
      { ...base, entryId: "decision-1", at: "2026-11-08T15:00:00.000Z", status: "filled" as const },
      {
        ...base,
        entryId: "decision-2",
        at: "2026-11-08T16:00:00.000Z",
        status: "proposed" as const,
      },
    ];
    expect(
      selectPendingAgentDecision({
        entries,
        asOf: "2026-11-08T17:00:00.000Z",
        instruments: ["SPY"],
      })?.entryId,
    ).toBe("decision-2");
    expect(
      selectPendingAgentDecision({
        entries: [entries[0], entries[1]],
        asOf: "2026-11-08T17:00:00.000Z",
        instruments: ["SPY"],
      }),
    ).toBeUndefined();
  });

  it("ignores stale, foreign and sizeless proposals", () => {
    const entries = [
      { ...base, entryId: "stale", at: "2026-11-07T10:00:00.000Z", status: "proposed" as const },
      {
        ...base,
        entryId: "foreign",
        instrument: "QQQ",
        at: "2026-11-08T16:00:00.000Z",
        status: "proposed" as const,
      },
      {
        ...base,
        entryId: "sizeless",
        quantity: undefined,
        at: "2026-11-08T16:00:00.000Z",
        status: "proposed" as const,
      },
    ];
    expect(
      selectPendingAgentDecision({
        entries,
        asOf: "2026-11-08T17:00:00.000Z",
        instruments: ["SPY"],
      }),
    ).toBeUndefined();
  });

  it("refuses a buy without a protective stop but allows a sell exit", () => {
    const entry = {
      ...base,
      entryId: "buy-no-stop",
      stopPrice: undefined,
      at: "2026-11-08T16:00:00.000Z",
      status: "proposed" as const,
    };
    const asOf = "2026-11-08T17:00:00.000Z";
    expect(
      selectPendingAgentDecision({ entries: [entry], asOf, instruments: ["SPY"] }),
    ).toBeUndefined();
    expect(
      selectPendingAgentDecision({
        entries: [{ ...entry, side: "sell" }],
        asOf,
        instruments: ["SPY"],
      })?.entryId,
    ).toBe("buy-no-stop");
  });
  it("honours a caller-supplied freshness window", () => {
    const entry = {
      ...base,
      entryId: "aged-decision",
      at: "2026-11-08T16:00:00.000Z",
      status: "proposed" as const,
    };
    const asOf = "2026-11-08T17:00:00.000Z";
    // One hour old: valid under the 24h default, stale under a 5-minute window.
    expect(
      selectPendingAgentDecision({ entries: [entry], asOf, instruments: ["SPY"] })?.entryId,
    ).toBe("aged-decision");
    expect(
      selectPendingAgentDecision({
        entries: [entry],
        asOf,
        instruments: ["SPY"],
        maxAgeMs: 5 * 60_000,
      }),
    ).toBeUndefined();
    // A fresh decision still passes the short window.
    expect(
      selectPendingAgentDecision({
        entries: [{ ...entry, at: "2026-11-08T16:58:00.000Z" }],
        asOf,
        instruments: ["SPY"],
        maxAgeMs: 5 * 60_000,
      })?.entryId,
    ).toBe("aged-decision");
  });
});
