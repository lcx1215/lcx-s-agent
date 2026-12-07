import { describe, expect, it } from "vitest";
import {
  compileExecutionIntent,
  type FinanceResearchConclusion,
} from "./finance-intent-compiler.js";
import { normalizeUsEquityProtectionPrices } from "./finance-us-equity-price-normalization.js";

const market = { referencePrice: 100, referencePriceAt: "2026-09-20T00:00:00.000Z" };
const equity = 100_000;

const equityConclusion: FinanceResearchConclusion = {
  conclusionId: "c1",
  instrument: "AAPL",
  direction: "buy",
  conviction: 0.8,
  thesis: "earnings revision cycle turning",
  assetClass: "us_equity",
  invalidationPrice: 95,
};

const valueConclusion: FinanceResearchConclusion = {
  conclusionId: "c2",
  instrument: "BRK.B",
  direction: "buy",
  conviction: 0.7,
  thesis: "intrinsic value well above price",
  assetClass: "us_equity",
  horizonDays: 900,
  invalidationCondition: "book value stops compounding",
};

describe("compileExecutionIntent", () => {
  it("refuses when the conclusion names no instrument", () => {
    const result = compileExecutionIntent({
      conclusion: { ...equityConclusion, instrument: undefined },
      market,
      equity,
      runAuthorizationId: "auth-1",
    });
    expect(result.ok).toBe(false);
    if (!result.ok) {
      expect(result.refusals.join()).toMatch(/names no instrument/);
    }
  });

  it("refuses a hold or an avoid, because neither is an order", () => {
    for (const direction of ["hold", "avoid", undefined] as const) {
      const result = compileExecutionIntent({
        conclusion: { ...equityConclusion, direction },
        market,
        equity,
        runAuthorizationId: "auth-1",
      });
      expect(result.ok).toBe(false);
    }
  });

  it("refuses when conviction is missing rather than assuming it is high", () => {
    const result = compileExecutionIntent({
      conclusion: { ...equityConclusion, conviction: undefined },
      market,
      equity,
      runAuthorizationId: "auth-1",
    });
    expect(result.ok).toBe(false);
    if (!result.ok) {
      expect(result.refusals.join()).toMatch(/no conviction/);
    }
  });

  it("refuses conviction below the class floor", () => {
    const result = compileExecutionIntent({
      conclusion: { ...equityConclusion, conviction: 0.4 },
      market,
      equity,
      runAuthorizationId: "auth-1",
    });
    expect(result.ok).toBe(false);
    if (!result.ok) {
      expect(result.refusals.join()).toMatch(/below the .* floor/);
    }
  });

  it("sizes from the stop distance for a stop-driven class", () => {
    const result = compileExecutionIntent({
      conclusion: equityConclusion,
      market,
      equity,
      runAuthorizationId: "auth-1",
    });
    expect(result.ok).toBe(true);
    if (result.ok) {
      // 1% of 100k = 1000 risked, stop distance 5 -> 200 shares.
      expect(result.intent.quantity).toBe(200);
      expect(result.intent.side).toBe("buy");
      expect(result.intent.instrument).toBe("AAPL");
    }
  });

  it("shrinks the planned risk fraction by a trusted multiplier and refuses a widening one", () => {
    const base = { conclusion: equityConclusion, market, equity, runAuthorizationId: "auth-1" };
    const shrunk = compileExecutionIntent({ ...base, riskFractionMultiplier: 0.5 });
    expect(shrunk.ok).toBe(true);
    if (shrunk.ok) {
      // Half the 1% risk budget: 500 risked over a 5-point stop -> 100 shares.
      expect(shrunk.intent.quantity).toBe(100);
    }
    expect(compileExecutionIntent({ ...base, riskFractionMultiplier: 1.5 })).toMatchObject({
      ok: false,
      refusals: ["refuse: risk fraction multiplier must be finite and within (0, 1]"],
    });
    expect(compileExecutionIntent({ ...base, riskFractionMultiplier: 0 })).toMatchObject({
      ok: false,
    });
  });

  it("uses a host-judged proposed risk fraction and clamps it to the class maximum", () => {
    const base = { conclusion: equityConclusion, market, equity, runAuthorizationId: "auth-1" };
    const proposed = compileExecutionIntent({ ...base, riskFractionOverride: 0.005 });
    expect(proposed.ok).toBe(true);
    if (proposed.ok) {
      // 0.5% of 100k = 500 risked over a 5-point stop -> 100 shares.
      expect(proposed.intent.quantity).toBe(100);
      expect(proposed.notes.join()).toContain("proposed 0.50%");
    }
    const clamped = compileExecutionIntent({ ...base, riskFractionOverride: 0.05 });
    expect(clamped.ok).toBe(true);
    if (clamped.ok) {
      // The class maximum is 1%, so a 5% proposal cannot widen the order.
      expect(clamped.intent.quantity).toBe(200);
      expect(clamped.notes.join()).toContain("clamped to the class maximum");
    }
    expect(compileExecutionIntent({ ...base, riskFractionOverride: 0 })).toMatchObject({
      ok: false,
      refusals: ["refuse: proposed risk fraction must be finite and within (0, 1]"],
    });
  });

  it.each(["entry", "authorization"] as const)(
    "retains the %s sizing explanation when whole-share quantity rounds to zero",
    (bound) => {
      const result = compileExecutionIntent({
        conclusion: equityConclusion,
        market,
        equity,
        runAuthorizationId: "auth-1",
        ...(bound === "entry" ? { maxEntryNotional: 99 } : { maxAuthorizedNotional: 99 }),
      });
      expect(result).toMatchObject({
        ok: false,
        refusals: ["refuse: computed size rounds to zero; refusing rather than trading a token"],
        notes: [
          "sized from stop distance 5.0000 at 1.00% planned risk; costs excluded and gap loss is not capped",
          bound === "entry"
            ? "entry size reduced from 200 to 0 within supplied notional headroom 99"
            : "order size reduced from 200 to 0 within controller authorization 99",
        ],
      });
      expect(result).not.toHaveProperty("intent");
    },
  );

  it("shrinks a valid entry to supplied headroom instead of discarding it", () => {
    const base = { conclusion: equityConclusion, market, equity, runAuthorizationId: "auth-1" };
    const result = compileExecutionIntent({
      ...base,
      maxEntryNotional: market.referencePrice * 3.5,
    });
    expect(result.ok).toBe(true);
    if (result.ok) {
      expect(result.intent.quantity).toBe(3);
      expect(result.notes.join()).toContain("entry size reduced");
    }
    expect(compileExecutionIntent({ ...base, maxEntryNotional: 0 }).ok).toBe(false);
    expect(compileExecutionIntent({ ...base, maxEntryNotional: NaN }).ok).toBe(false);
  });

  it("caps controller-authorized notional for buys and sells", () => {
    const buy = compileExecutionIntent({
      conclusion: equityConclusion,
      market,
      equity,
      runAuthorizationId: "auth-1",
      maxAuthorizedNotional: 350,
    });
    const sell = compileExecutionIntent({
      conclusion: { ...equityConclusion, direction: "sell", invalidationPrice: 105 },
      market,
      equity,
      runAuthorizationId: "auth-1",
      maxAuthorizedNotional: 350,
    });
    expect(buy.ok && buy.intent.quantity).toBe(3);
    expect(sell.ok && sell.intent.quantity).toBe(3);
  });
  it("uses a trusted exact quantity when closing an observed position", () => {
    const result = compileExecutionIntent({
      conclusion: { ...equityConclusion, direction: "sell", invalidationPrice: undefined },
      market,
      equity,
      runAuthorizationId: "intraday-paper-session",
      quantityOverride: 17.5,
      maxEntryNotional: 0,
    });
    expect(result.ok).toBe(true);
    if (result.ok) {
      expect(result.intent).toMatchObject({ side: "sell", quantity: 17.5 });
      expect(result.notes.join()).toMatch(/exact-quantity override/);
    }
  });

  it("sizes an OCC option in contracts (100-share multiplier), not underlying shares", () => {
    const optionConclusion: FinanceResearchConclusion = {
      ...equityConclusion,
      instrument: "AAPL261218C00150000",
      assetClass: "us_option",
      invalidationPrice: 2.5,
    };
    const optionMarket = { referencePrice: 5, referencePriceAt: "2026-09-20T00:00:00.000Z" };
    const riskSized = compileExecutionIntent({
      conclusion: optionConclusion,
      market: optionMarket,
      equity,
      runAuthorizationId: "auth-1",
    });
    // Class A risks 1% ($1,000) over a $2.50 stop distance = 400 underlying units = 4 contracts.
    expect(riskSized.ok && riskSized.intent.quantity).toBe(4);
    const capped = compileExecutionIntent({
      conclusion: optionConclusion,
      market: optionMarket,
      equity,
      runAuthorizationId: "auth-1",
      maxAuthorizedNotional: 1_000,
    });
    // $1,000 / ($5 premium x 100) = 2 contracts.
    expect(capped.ok && capped.intent.quantity).toBe(2);
  });

  it("refuses a stop-driven class that gives no stop", () => {
    const result = compileExecutionIntent({
      conclusion: { ...equityConclusion, invalidationPrice: undefined },
      market,
      equity,
      runAuthorizationId: "auth-1",
    });
    expect(result.ok).toBe(false);
    if (!result.ok) {
      expect(result.refusals.join()).toMatch(/sizes from a price stop/);
    }
  });

  it("accepts a value conclusion without a price stop, given an invalidation condition", () => {
    const result = compileExecutionIntent({
      conclusion: valueConclusion,
      market,
      equity,
      runAuthorizationId: "auth-1",
    });
    expect(result.ok).toBe(true);
    if (result.ok) {
      // Class C risks 3% of equity with no price stop: 3000 / 100 = 30 shares.
      expect(result.intent.quantity).toBe(30);
    }
  });

  it("refuses a value conclusion that states no invalidation condition", () => {
    const result = compileExecutionIntent({
      conclusion: { ...valueConclusion, invalidationCondition: undefined },
      market,
      equity,
      runAuthorizationId: "auth-1",
    });
    expect(result.ok).toBe(false);
    if (!result.ok) {
      expect(result.refusals.join()).toMatch(/invalidation condition/);
    }
  });

  it("refuses adding to a losing position in the same direction", () => {
    const result = compileExecutionIntent({
      conclusion: equityConclusion,
      market,
      equity,
      runAuthorizationId: "auth-1",
      existingPosition: { quantity: 100, unrealizedFraction: -0.2 },
    });
    expect(result.ok).toBe(false);
    if (!result.ok) {
      expect(result.refusals.join()).toMatch(/averaging down/);
    }
  });

  it("allows a pre-budgeted scale-in while retaining the normal sizing rules", () => {
    const result = compileExecutionIntent({
      conclusion: equityConclusion,
      market,
      equity,
      runAuthorizationId: "auth-1",
      existingPosition: { quantity: 100, unrealizedFraction: -0.2 },
      plannedScaleIn: true,
    });
    expect(result.ok).toBe(true);
    if (result.ok) {
      expect(result.notes.join(" ")).toContain("planned scale-in");
    }
  });

  it("still lets a value strategy build a position when nothing is underwater", () => {
    // The point of testing the boundary from both sides: class C must be able to
    // add over time, or the rule meant to stop averaging down would freeze it.
    const result = compileExecutionIntent({
      conclusion: valueConclusion,
      market,
      equity,
      runAuthorizationId: "auth-1",
      existingPosition: { quantity: 10, unrealizedFraction: 0.05 },
    });
    expect(result.ok).toBe(true);
  });

  it("refuses an unauthorized run", () => {
    const result = compileExecutionIntent({
      conclusion: equityConclusion,
      market,
      equity,
      runAuthorizationId: "",
    });
    expect(result.ok).toBe(false);
    if (!result.ok) {
      expect(result.refusals.join()).toMatch(/no run authorization/);
    }
  });

  it("refuses a price with no timestamp", () => {
    const result = compileExecutionIntent({
      conclusion: equityConclusion,
      market: { referencePrice: 100, referencePriceAt: "" },
      equity,
      runAuthorizationId: "auth-1",
    });
    expect(result.ok).toBe(false);
    if (!result.ok) {
      expect(result.refusals.join()).toMatch(/no timestamp/);
    }
  });

  it("attaches the stop it sized from, so the order is not left bare", () => {
    // The gate is satisfied by a stop price; if the intent does not carry it,
    // the position is sized from protection it never receives.
    const result = compileExecutionIntent({
      conclusion: equityConclusion,
      market,
      equity,
      runAuthorizationId: "auth-1",
    });
    expect(result.ok).toBe(true);
    if (result.ok) {
      expect(result.intent.stopPrice).toBe(95);
    }
  });

  it("keeps generic prices unchanged and binds pre-normalized provenance without creating a target leg", () => {
    const conclusion = { ...equityConclusion, invalidationPrice: 95.004, targetPrice: 110.006 };
    const generic = compileExecutionIntent({
      conclusion,
      market,
      equity,
      runAuthorizationId: "auth-1",
    });
    expect(generic.ok).toBe(true);
    if (generic.ok) {
      expect(generic.intent.stopPrice).toBe(95.004);
      expect(generic.intent.priceNormalization).toBeUndefined();
    }

    const normalized = normalizeUsEquityProtectionPrices({
      instrument: "AAPL",
      assetClass: "us_equity",
      side: "buy",
      entryPrice: 100,
      stopPrice: 95.004,
      targetPrice: 110.006,
    });
    expect(normalized.ok).toBe(true);
    if (!normalized.ok) {
      return;
    }
    const bound = compileExecutionIntent({
      conclusion: {
        ...conclusion,
        invalidationPrice: normalized.stopPrice,
        targetPrice: normalized.targetPrice,
        priceNormalization: normalized.provenance,
      },
      market,
      equity,
      runAuthorizationId: "auth-1",
    });
    expect(bound.ok).toBe(true);
    if (bound.ok) {
      expect(bound.intent.stopPrice).toBe(normalized.stopPrice);
      expect(bound.intent.priceNormalization).toEqual(normalized.provenance);
      expect(bound.intent).not.toHaveProperty("targetPrice");
    }
  });

  it("leaves the stop off when the class uses a condition instead of a price", () => {
    const result = compileExecutionIntent({
      conclusion: valueConclusion,
      market,
      equity,
      runAuthorizationId: "auth-1",
    });
    if (result.ok) {
      expect(result.intent.stopPrice).toBeUndefined();
    }
  });

  it("reports every refusal at once", () => {
    const result = compileExecutionIntent({
      conclusion: { conclusionId: "c3" },
      market: { referencePrice: 0, referencePriceAt: "" },
      equity: 0,
      runAuthorizationId: "",
    });
    expect(result.ok).toBe(false);
    if (!result.ok) {
      expect(result.refusals.length).toBeGreaterThanOrEqual(4);
    }
  });
});

/**
 * The stop's side, the target's side, and which classes may carry a price stop.
 *
 * `Math.abs` in the sizing distance erases the sign, so a stop on the wrong side of the entry -- one
 * that is already breached -- used to size and emit an order. Measured at a reference price of 100: a
 * long with a stop at 110 compiled to qty=100 with a "sized from stop distance 10" note, and a short
 * with a stop at 90 did the same. `targetPrice` was worse: it was declared as "used only to check
 * reward against risk", asked for by the research prompt, parsed by the intake, and read by nothing.
 */
describe("coherence of the stop and the target", () => {
  const refusalFor = (conclusion: FinanceResearchConclusion): string => {
    const result = compileExecutionIntent({
      conclusion,
      market,
      equity,
      runAuthorizationId: "auth-1",
    });
    return result.ok ? "" : result.refusals.join("; ");
  };

  it("refuses a long whose stop sits above the entry", () => {
    expect(refusalFor({ ...equityConclusion, invalidationPrice: 110 })).toMatch(
      /on the wrong side; the stop is already breached/,
    );
  });

  it("refuses a short whose stop sits below the entry", () => {
    expect(refusalFor({ ...equityConclusion, direction: "sell", invalidationPrice: 90 })).toMatch(
      /on the wrong side; the stop is already breached/,
    );
  });

  it("still accepts the stop on the correct side of each direction", () => {
    expect(refusalFor({ ...equityConclusion, invalidationPrice: 95 })).toBe("");
    expect(refusalFor({ ...equityConclusion, direction: "sell", invalidationPrice: 105 })).toBe("");
  });

  it("still refuses a stop that sits exactly on the entry, for its own reason", () => {
    expect(refusalFor({ ...equityConclusion, invalidationPrice: 100 })).toMatch(
      /stop distance is zero/,
    );
  });

  it("refuses a target on the wrong side of the entry", () => {
    expect(refusalFor({ ...equityConclusion, targetPrice: 90 })).toMatch(
      /target at 90 is on the wrong side/,
    );
    expect(
      refusalFor({
        ...equityConclusion,
        direction: "sell",
        invalidationPrice: 105,
        targetPrice: 110,
      }),
    ).toMatch(/target at 110 is on the wrong side/);
  });

  it("accepts a target on the correct side, and does not police the reward/risk ratio", () => {
    // A target nearer than the stop is a strategy judgement, not an incoherence, so it compiles.
    expect(refusalFor({ ...equityConclusion, targetPrice: 101 })).toBe("");
    expect(refusalFor({ ...equityConclusion, targetPrice: 130 })).toBe("");
  });

  it("does not carry a price stop for a condition-driven class, and says so", () => {
    const result = compileExecutionIntent({
      conclusion: { ...valueConclusion, invalidationPrice: 95 },
      market,
      equity,
      runAuthorizationId: "auth-1",
    });
    expect(result.ok).toBe(true);
    if (result.ok) {
      expect(result.intent.stopPrice).toBeUndefined();
      expect(result.notes.join(" ")).toMatch(/not carried as a stop price/);
    }
  });
});
