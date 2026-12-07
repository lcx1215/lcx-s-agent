import { createHash } from "node:crypto";
import fs from "node:fs/promises";
import os from "node:os";
import path from "node:path";
import { afterEach, expect, it, vi } from "vitest";
import {
  AlpacaOrderUncertainError,
  clientOrderIdentity,
} from "./finance-alpaca-execution-adapter.js";
import {
  buildFinanceExecutionReceipt,
  createPaperExecutionAdapter,
  placeFinanceOrder,
  type FinanceOrderPlacementRequest,
} from "./finance-execution-adapter.js";
import { recoverConfirmedFinanceExecutions } from "./finance-execution-recovery.js";
import {
  createFinanceExecutionSafetyContext,
  financeExecutionGrossExposureIssue,
  FinanceExecutionSafetyFactsError,
  FinanceExecutionSafetyDispatchError,
  FinanceExecutionSafetyUncertainError,
  type FinanceExecutionSafetyContextInput,
  type FinanceExecutionSafetyFacts,
  readFinanceExecutionSafetyClaims,
  retireFinancePaperExecutionClaim,
  withFinanceExecutionSafety,
} from "./finance-execution-safety.js";
import { FinanceHttpBodyAbortError } from "./finance-http-body.js";
const directories: string[] = [];
afterEach(async () => {
  await Promise.all(
    directories.splice(0).map((directory) => fs.rm(directory, { recursive: true, force: true })),
  );
});
async function fixture() {
  const stateDir = await fs.mkdtemp(path.join(os.tmpdir(), "finance-safety-"));
  directories.push(stateDir);
  const at = new Date().toISOString();
  const expires = new Date(Date.now() + 60000).toISOString();
  const intent = {
    intentId: "one",
    runAuthorizationId: "run",
    instrument: "SPY",
    side: "buy" as const,
    orderType: "market" as const,
    quantity: 1,
    referencePrice: 100,
    referencePriceAt: at,
    rationale: "fixture",
  };
  const budget = {
    automation: "attended" as const,
    allowedInstruments: ["SPY"],
    maxOrderNotional: 1000,
    maxInstrumentNotional: 2000,
    maxOrdersPerRun: 5,
  };
  const adapter = createPaperExecutionAdapter({
    id: "paper",
    instruments: ["SPY"],
    slippageBps: 0,
  });
  const facts: FinanceExecutionSafetyFacts = {
    accountId: `account-${path.basename(stateDir)}`,
    adapterId: adapter.id,
    venue: adapter.venue,
    instrument: "SPY",
    snapshotId: "snapshot",
    source: "fixture",
    observedAt: at,
    expiresAt: expires,
    positionQuantity: 5,
    openOrderIds: [],
    unresolvedOrderIds: [],
    account: {
      status: "ACTIVE",
      tradingBlocked: false,
      equity: 10000,
      peakEquity: 10000,
      availableCash: 10000,
      currency: "USD",
      grossExposure: 500,
    },
    quote: { source: "fixture", price: 100, observedAt: at, expiresAt: expires, currency: "USD" },
    instrumentEvidence: {
      source: "fixture",
      observedAt: at,
      assetType: "spot_equity",
      fullyPaid: true,
      marginEnabled: false,
      hedged: false,
    },
  };
  const input: FinanceExecutionSafetyContextInput = {
    stateDir,
    accountId: `account-${path.basename(stateDir)}`,
    adapterId: adapter.id,
    venue: adapter.venue,
    intent,
    budget,
    policy: {
      planId: "authorization-plan",
      revision: "1",
      riskModel: "fully_funded_unhedged_spot",
      authorizedSide: "buy",
      authorizedQuantity: 5,
      expiresAt: expires,
      maxPortfolioDrawdownFraction: 0.2,
      maxGrossExposure: 3000,
      maxAccountAgeMs: 60000,
      maxQuoteAgeMs: 60000,
      maxInstrumentEvidenceAgeMs: 60000,
    },
    readFacts: async () => facts,
  };
  const request: FinanceOrderPlacementRequest = {
    mode: "live_execution",
    intent,
    budget,
    adapters: [adapter],
    executionAdapterId: adapter.id,
    committedInstrumentNotional: 0,
    ordersPlacedThisRun: 0,
  };
  return { input, request, facts, adapter };
}

it.each([
  { platform: "win32" as const, fileSyncFails: false, placed: true },
  { platform: "win32" as const, fileSyncFails: true, placed: false },
  { platform: "darwin" as const, fileSyncFails: false, placed: false },
])(
  "requires durable reservation with directory-open restrictions: $platform/$fileSyncFails",
  async ({ platform, fileSyncFails, placed }) => {
    const f = await fixture();
    const platformSpy = vi.spyOn(process, "platform", "get").mockReturnValue(platform);
    const open = fs.open.bind(fs);
    let synced = false;
    const openSpy = vi.spyOn(fs, "open").mockImplementation(async (...args) => {
      if (args[1] === "r" && !String(args[0]).endsWith(".jsonl")) {
        throw Object.assign(new Error("directory open unsupported"), { code: "EPERM" });
      }
      const handle = await open(...args);
      if (args[1] === "a") {
        const sync = handle.sync.bind(handle);
        vi.spyOn(handle, "sync").mockImplementation(async () => {
          if (fileSyncFails) {
            throw new Error("reservation file sync failed");
          }
          await sync();
          synced = true;
        });
      }
      return handle;
    });
    const execute = vi.fn(async (...args: Parameters<typeof f.adapter.execute>) => {
      expect(synced).toBe(true);
      return f.adapter.execute(...args);
    });
    try {
      const result = await placeFinanceOrder({
        ...f.request,
        adapters: [{ ...f.adapter, execute }],
        safetyContext: createFinanceExecutionSafetyContext(f.input),
      });
      expect(result.status).toBe(placed ? "placed" : "refused");
      expect(execute).toHaveBeenCalledTimes(placed ? 1 : 0);
      if (!placed) {
        expect(result.refusalReasons).toContain("execution_safety_reservation_unavailable");
      }
    } finally {
      openSpy.mockRestore();
      platformSpy.mockRestore();
    }
  },
);

it("funds a buy from buying power only when the policy authorizes margin", async () => {
  // Observed cash cannot fund the 100-unit buy; buying power can.
  const funded = await fixture();
  const fundedFacts = {
    ...funded.facts,
    account: { ...funded.facts.account, availableCash: 50, buyingPower: 10_000 },
  };
  const cashRefusal = await placeFinanceOrder({
    ...funded.request,
    safetyContext: createFinanceExecutionSafetyContext({
      ...funded.input,
      readFacts: async () => fundedFacts,
    }),
  });
  expect(cashRefusal.status).toBe("refused");
  expect(cashRefusal.refusalReasons).toContain(
    "execution_safety_funding_and_survival_facts_required",
  );

  // The same cash position is funded by the policy-bounded share of buying power.
  const margin = await fixture();
  const marginFacts = {
    ...margin.facts,
    account: { ...margin.facts.account, availableCash: 50, buyingPower: 10_000 },
    instrumentEvidence: { ...margin.facts.instrumentEvidence, marginEnabled: true },
  };
  const placed = await placeFinanceOrder({
    ...margin.request,
    safetyContext: createFinanceExecutionSafetyContext({
      ...margin.input,
      readFacts: async () => marginFacts,
      policy: {
        ...margin.input.policy,
        riskModel: "margin_unhedged_spot",
        buyingPowerUtilizationFraction: 1,
      },
    }),
  });
  expect(placed.status).toBe("placed");
});

it("refuses a margin buy when buying power is absent or its fraction is invalid", async () => {
  const missing = await fixture();
  const missingFacts = {
    ...missing.facts,
    account: { ...missing.facts.account, availableCash: 50 },
    instrumentEvidence: { ...missing.facts.instrumentEvidence, marginEnabled: true },
  };
  const noBuyingPower = await placeFinanceOrder({
    ...missing.request,
    safetyContext: createFinanceExecutionSafetyContext({
      ...missing.input,
      readFacts: async () => missingFacts,
      policy: {
        ...missing.input.policy,
        riskModel: "margin_unhedged_spot",
        buyingPowerUtilizationFraction: 1,
      },
    }),
  });
  expect(noBuyingPower.status).toBe("refused");
  expect(noBuyingPower.refusalReasons).toContain(
    "execution_safety_funding_and_survival_facts_required",
  );

  const over = await fixture();
  const overFacts = {
    ...over.facts,
    account: { ...over.facts.account, availableCash: 50, buyingPower: 10_000 },
    instrumentEvidence: { ...over.facts.instrumentEvidence, marginEnabled: true },
  };
  const overDeployed = await placeFinanceOrder({
    ...over.request,
    safetyContext: createFinanceExecutionSafetyContext({
      ...over.input,
      readFacts: async () => overFacts,
      policy: {
        ...over.input.policy,
        riskModel: "margin_unhedged_spot",
        buyingPowerUtilizationFraction: 1.5,
      },
    }),
  });
  expect(overDeployed.status).toBe("refused");
  expect(overDeployed.refusalReasons).toContain(
    "execution_safety_funding_and_survival_facts_required",
  );
});

it("scales the gross-exposure cap by live equity when a multiple is declared", async () => {
  // Fixed cap 100 with gross 500 + notional 100 => 600 > 100, refused.
  const fixed = await fixture();
  const fixedFacts = {
    ...fixed.facts,
    account: { ...fixed.facts.account, grossExposure: 500 },
  };
  const refused = await placeFinanceOrder({
    ...fixed.request,
    safetyContext: createFinanceExecutionSafetyContext({
      ...fixed.input,
      policy: { ...fixed.input.policy, maxGrossExposure: 100 },
      readFacts: async () => fixedFacts,
    }),
  });
  expect(refused.status).toBe("refused");
  expect(refused.refusalReasons).toContain("execution_safety_portfolio_exposure_exceeded");

  // 2 × equity 10,000 = 20,000, so the same 600 passes the gross gate.
  const scaled = await fixture();
  const scaledFacts = {
    ...scaled.facts,
    account: { ...scaled.facts.account, grossExposure: 500 },
  };
  const placed = await placeFinanceOrder({
    ...scaled.request,
    safetyContext: createFinanceExecutionSafetyContext({
      ...scaled.input,
      policy: {
        ...scaled.input.policy,
        maxGrossExposure: 100,
        maxGrossExposureEquityMultiple: 2,
      },
      readFacts: async () => scaledFacts,
    }),
  });
  expect(placed.status).toBe("placed");
});

it("opens a short only under explicit short authorization", async () => {
  const f = await fixture();
  const facts = {
    ...f.facts,
    positionQuantity: 0,
    account: { ...f.facts.account, availableCash: 50, buyingPower: 10_000 },
    instrumentEvidence: { ...f.facts.instrumentEvidence, marginEnabled: true },
  };
  const shortIntent = {
    ...f.input.intent,
    side: "sell" as const,
    positionEffect: "open" as const,
  };
  const marginPolicy = {
    ...f.input.policy,
    riskModel: "margin_unhedged_spot" as const,
    buyingPowerUtilizationFraction: 1,
    authorizedSide: "sell" as const,
  };

  const refused = await placeFinanceOrder({
    ...f.request,
    intent: shortIntent,
    safetyContext: createFinanceExecutionSafetyContext({
      ...f.input,
      intent: shortIntent,
      policy: marginPolicy,
      readFacts: async () => facts,
    }),
  });
  expect(refused.status).toBe("refused");
  expect(refused.refusalReasons).toContain("execution_safety_short_open_not_authorized");

  // A sell that would cross zero without the explicit open flag gets the legacy reason.
  const implicit = { ...f.input.intent, side: "sell" as const };
  const implicitRefused = await placeFinanceOrder({
    ...f.request,
    intent: implicit,
    safetyContext: createFinanceExecutionSafetyContext({
      ...f.input,
      intent: implicit,
      policy: marginPolicy,
      readFacts: async () => facts,
    }),
  });
  expect(implicitRefused.refusalReasons).toContain(
    "execution_safety_spot_cannot_open_or_cross_short",
  );

  const placed = await placeFinanceOrder({
    ...f.request,
    intent: shortIntent,
    safetyContext: createFinanceExecutionSafetyContext({
      ...f.input,
      intent: shortIntent,
      policy: { ...marginPolicy, shortAuthorized: true },
      readFacts: async () => facts,
    }),
  });
  expect(placed.status).toBe("placed");
});

it("covers a short as a reducing buy", async () => {
  const f = await fixture();
  const facts = {
    ...f.facts,
    positionQuantity: -1,
    reservedBuyQuantity: 0,
    account: { ...f.facts.account, availableCash: 50, buyingPower: 10_000 },
    instrumentEvidence: { ...f.facts.instrumentEvidence, marginEnabled: true },
  };
  const coverIntent = {
    ...f.input.intent,
    side: "buy" as const,
    positionEffect: "close" as const,
  };
  const placed = await placeFinanceOrder({
    ...f.request,
    intent: coverIntent,
    safetyContext: createFinanceExecutionSafetyContext({
      ...f.input,
      intent: coverIntent,
      policy: {
        ...f.input.policy,
        riskModel: "margin_unhedged_spot",
        buyingPowerUtilizationFraction: 1,
        shortAuthorized: true,
      },
      readFacts: async () => facts,
    }),
  });
  expect(placed.status).toBe("placed");
});

async function seedAlpacaPendingClaim(
  f: Awaited<ReturnType<typeof fixture>>,
  venue = "alpaca:paper",
) {
  const adapterId = "alpaca-venue-fixture";
  const intent = f.input.intent;
  const readFacts = async () => ({ ...f.facts, venue, adapterId });
  const input = { ...f.input, venue, adapterId, readFacts };
  await expect(
    withFinanceExecutionSafety({
      context: createFinanceExecutionSafetyContext(input),
      intent,
      budget: input.budget,
      adapterId,
      venue,
      adapterKind: "venue",
      execute: async () => {
        throw new Error("fixture submit remains unresolved");
      },
      buildReceipt: () => {
        throw new Error("fixture receipt must not be built");
      },
    }),
  ).rejects.toBeInstanceOf(FinanceExecutionSafetyUncertainError);
  const journalName = (await fs.readdir(input.stateDir)).find((name) => name.endsWith(".jsonl"))!;
  const journalPath = path.join(input.stateDir, journalName);
  const raw = await fs.readFile(journalPath, "utf8");
  const latest = JSON.parse(raw.trim().split("\n").at(-1)!);
  return { input, journalPath, raw, claim: latest as { id: string } };
}

function retirementParams(
  pending: Awaited<ReturnType<typeof seedAlpacaPendingClaim>>,
  expectedJournalHash = createHash("sha256").update(pending.raw).digest("hex"),
) {
  return {
    stateDir: pending.input.stateDir,
    accountId: pending.input.accountId,
    claimId: pending.claim.id,
    authorizationRef: "user-authorization-fixture",
    reason: "Explicitly retire one unresolved Paper claim after recorded broker observation.",
    brokerObservationRef: "sha256:" + "a".repeat(64),
    expectedJournalHash,
  };
}
it("requires genuine context for attended and internal paper; copied JSON cannot authorize", async () => {
  const f = await fixture();
  const execute = vi.fn(f.adapter.execute);
  f.request = { ...f.request, adapters: [{ ...f.adapter, execute }] };
  expect((await placeFinanceOrder(f.request)).status).toBe("refused");
  const context = createFinanceExecutionSafetyContext(f.input);
  expect(
    (await placeFinanceOrder({ ...f.request, safetyContext: JSON.parse(JSON.stringify(context)) }))
      .status,
  ).toBe("refused");
  expect(execute).not.toHaveBeenCalled();
});
it("allows a declared spot plan and durably consumes its intent once", async () => {
  const f = await fixture();
  expect(
    (
      await placeFinanceOrder({
        ...f.request,
        safetyContext: createFinanceExecutionSafetyContext(f.input),
      })
    ).status,
  ).toBe("placed");
  expect(
    (
      await placeFinanceOrder({
        ...f.request,
        safetyContext: createFinanceExecutionSafetyContext(f.input),
      })
    ).refusalReasons,
  ).toContain("execution_safety_intent_already_claimed");
  // The daily loss-halt gate also writes an `execution-safety-day-open-*.json` snapshot into
  // this same directory; `fs.readdir` order is filesystem-dependent, not alphabetical, so
  // `files[0]` picked that file on some runs instead of the journal. Select the journal by its
  // `.jsonl` suffix explicitly, as the other fixture helper above (line 425) already does.
  const files = await fs.readdir(f.input.stateDir);
  const journalName = files.find((name) => name.endsWith(".jsonl"))!;
  const journal = await fs.readFile(path.join(f.input.stateDir, journalName), "utf8");
  expect(journal).toContain('"status":"confirmed"');
  expect(journal).toContain('"binding"');
  expect(journal).toContain('"fill"');
});
it("tolerates a small broker clock skew on the venue quote but still refuses a genuinely future one", async () => {
  // The source gate (assertFreshQuote) already accepts a quote up to QUOTE_FORWARD_SKEW_TOLERANCE_MS
  // ahead of our clock (IEX runs a few seconds fast). The execution gate must apply the same
  // tolerance to the venue quote, or a quote accepted upstream is refused here. Account and
  // instrument-evidence timestamps are local and keep zero skew, so only the quote is skewed.
  const withinSkew = await fixture();
  const quoteAt = new Date(Date.now() + 1_500).toISOString();
  const skewIntent = { ...withinSkew.request.intent, referencePriceAt: quoteAt };
  const skewRequest = { ...withinSkew.request, intent: skewIntent };
  const skewContext = createFinanceExecutionSafetyContext({
    ...withinSkew.input,
    intent: skewIntent,
    readFacts: async () => ({
      ...withinSkew.facts,
      quote: { ...withinSkew.facts.quote, observedAt: quoteAt },
    }),
  });
  expect((await placeFinanceOrder({ ...skewRequest, safetyContext: skewContext })).status).toBe(
    "placed",
  );

  const beyond = await fixture();
  const futureAt = new Date(Date.now() + 30_000).toISOString();
  const futureIntent = { ...beyond.request.intent, referencePriceAt: futureAt };
  const futureRequest = { ...beyond.request, intent: futureIntent };
  const futureContext = createFinanceExecutionSafetyContext({
    ...beyond.input,
    intent: futureIntent,
    readFacts: async () => ({
      ...beyond.facts,
      quote: { ...beyond.facts.quote, observedAt: futureAt },
    }),
  });
  const refused = await placeFinanceOrder({ ...futureRequest, safetyContext: futureContext });
  expect(refused.status).toBe("refused");
  expect(refused.refusalReasons).toContain(
    "execution_safety_fresh_account_and_quote_facts_required",
  );
});
it("rechecks target-weight drift against the fresh locked position before dispatch", async () => {
  const f = await fixture();
  const intent = {
    ...f.request.intent,
    targetWeightAuthorization: {
      targetWeight: 0.1,
      driftBandFraction: 0.02,
      maxOrderNotional: 300,
    },
  };
  const freshFacts = { ...f.facts, positionQuantity: 9 };
  const context = createFinanceExecutionSafetyContext({
    ...f.input,
    intent,
    readFacts: async () => freshFacts,
  });
  const result = await placeFinanceOrder({ ...f.request, intent, safetyContext: context });
  expect(result.status).toBe("refused");
  expect(result.refusalReasons).toContain(
    "execution_safety_target_weight_drift_no_longer_authorizes_side",
  );
});
it("allows a rebalance only within the fresh drift band and controller notional cap", async () => {
  const f = await fixture();
  const intent = {
    ...f.request.intent,
    targetWeightAuthorization: {
      targetWeight: 0.1,
      driftBandFraction: 0.02,
      maxOrderNotional: 300,
    },
  };
  const context = createFinanceExecutionSafetyContext({ ...f.input, intent });
  const result = await placeFinanceOrder({ ...f.request, intent, safetyContext: context });
  expect(result.status).toBe("placed");
});
it("rejects a target-rebalance intent that exceeds its controller notional cap", async () => {
  const f = await fixture();
  const intent = {
    ...f.request.intent,
    quantity: 4,
    targetWeightAuthorization: {
      targetWeight: 0.5,
      driftBandFraction: 0.02,
      maxOrderNotional: 300,
    },
  };
  const context = createFinanceExecutionSafetyContext({
    ...f.input,
    intent,
    policy: { ...f.input.policy, authorizedQuantity: 4 },
  });
  const result = await placeFinanceOrder({ ...f.request, intent, safetyContext: context });
  expect(result.status).toBe("refused");
  expect(result.refusalReasons).toContain(
    "execution_safety_target_weight_drift_authorization_exceeded",
  );
});
it.each([
  "account",
  "currency",
  "hedged",
  "margin",
  "asset",
  "stale",
  "pending",
  "unknown",
  "cash",
  "gross",
  "limit",
])("refuses unsafe %s facts before dispatch", async (kind) => {
  const f = await fixture();
  const facts = {
    ...f.facts,
    account: { ...f.facts.account },
    quote: { ...f.facts.quote },
    instrumentEvidence: { ...f.facts.instrumentEvidence },
    openOrderIds: [...f.facts.openOrderIds],
    unresolvedOrderIds: [...f.facts.unresolvedOrderIds],
  };
  if (kind === "account") {
    facts.accountId = "other";
  }
  if (kind === "currency") {
    facts.quote.currency = "EUR";
  }
  if (kind === "hedged") {
    facts.instrumentEvidence.hedged = true;
  }
  if (kind === "margin") {
    facts.instrumentEvidence.marginEnabled = true;
  }
  if (kind === "asset") {
    Object.assign(facts.instrumentEvidence, { assetType: "option" });
  }
  if (kind === "stale") {
    facts.observedAt = "2020-01-01T00:00:00Z";
  }
  if (kind === "pending") {
    facts.openOrderIds = ["order"];
  }
  if (kind === "unknown") {
    facts.unresolvedOrderIds = ["unknown"];
  }
  if (kind === "cash") {
    facts.account.availableCash = 10;
  }
  if (kind === "gross") {
    facts.account.grossExposure = 3000;
  }
  let intent = f.request.intent;
  if (kind === "limit") {
    intent = { ...intent, orderType: "limit", limitPrice: 2000 };
    facts.account.availableCash = 1000;
  }
  const result = await placeFinanceOrder({
    ...f.request,
    intent,
    safetyContext: createFinanceExecutionSafetyContext({
      ...f.input,
      intent,
      readFacts: async () => facts,
    }),
  });
  expect(result.status).toBe("refused");
});
it("allows proven spot reduction but never crossing zero", async () => {
  const f = await fixture();
  const intent = { ...f.request.intent, side: "sell" as const };
  const input = {
    ...f.input,
    intent,
    policy: { ...f.input.policy, authorizedSide: "sell" as const },
  };
  expect(
    (
      await placeFinanceOrder({
        ...f.request,
        intent,
        safetyContext: createFinanceExecutionSafetyContext(input),
      })
    ).status,
  ).toBe("placed");
  const tooMuch = { ...intent, intentId: "too-much", quantity: 6 };
  expect(
    (
      await placeFinanceOrder({
        ...f.request,
        intent: tooMuch,
        safetyContext: createFinanceExecutionSafetyContext({
          ...input,
          intent: tooMuch,
          policy: { ...input.policy, authorizedQuantity: 6 },
        }),
      })
    ).status,
  ).toBe("refused");
});
it("keeps an Alpaca client-id lookup 404 unknown blocking and never retries automatically", async () => {
  const f = await fixture();
  const failing = {
    ...f.adapter,
    execute: async () => {
      throw new AlpacaOrderUncertainError(
        "client-order-id",
        undefined,
        new Error("client-order-id lookup returned 404"),
      );
    },
  };
  await expect(
    placeFinanceOrder({
      ...f.request,
      adapters: [failing],
      safetyContext: createFinanceExecutionSafetyContext(f.input),
    }),
  ).rejects.toBeInstanceOf(FinanceExecutionSafetyUncertainError);
  const journalFile = (await fs.readdir(f.input.stateDir)).find((name) => name.endsWith(".jsonl"))!;
  const journalPath = path.join(f.input.stateDir, journalFile);
  const legacyEntries = (await fs.readFile(journalPath, "utf8"))
    .trim()
    .split("\n")
    .map((line) => JSON.parse(line) as Record<string, unknown>);
  legacyEntries[legacyEntries.length - 1] = {
    ...legacyEntries.at(-1),
    status: "unknown",
    failure: {
      phase: "execute",
      disposition: "definite_rejection",
      venueResponse: { httpStatus: 422 },
    },
  };
  await fs.writeFile(
    journalPath,
    legacyEntries.map((entry) => JSON.stringify(entry)).join("\n") + "\n",
  );
  const intent = { ...f.request.intent, intentId: "new-id" };
  expect(
    (
      await placeFinanceOrder({
        ...f.request,
        intent,
        safetyContext: createFinanceExecutionSafetyContext({ ...f.input, intent }),
      })
    ).refusalReasons,
  ).toContain("execution_safety_account_requires_reconciliation");
  const entries = (await fs.readFile(journalPath, "utf8"))
    .trim()
    .split("\n")
    .map((line) => JSON.parse(line) as { status: string; failure?: unknown });
  expect(entries.at(-1)).toMatchObject({
    status: "unknown",
    failure: { phase: "execute", disposition: "definite_rejection" },
  });
});

it("keeps terminal claim snapshots ordered by their last durable append, even with equal timestamps", async () => {
  const f = await fixture();
  expect(
    (
      await placeFinanceOrder({
        ...f.request,
        safetyContext: createFinanceExecutionSafetyContext(f.input),
      })
    ).status,
  ).toBe("placed");
  const journalName = (await fs.readdir(f.input.stateDir)).find((name) => name.endsWith(".jsonl"))!;
  const journalPath = path.join(f.input.stateDir, journalName);
  const original = JSON.parse((await fs.readFile(journalPath, "utf8")).trim().split("\n").at(-1)!);
  const sameTime = original.at;
  const first = { ...original, id: "first-id", at: sameTime };
  const second = { ...original, id: "second-id", at: sameTime };
  await fs.writeFile(
    journalPath,
    [first, second, first].map((claim) => JSON.stringify(claim)).join("\n") + "\n",
  );
  const claims = await readFinanceExecutionSafetyClaims({
    stateDir: f.input.stateDir,
    accountId: f.input.accountId,
    venue: f.input.venue,
  });
  expect(claims.map((claim) => claim.id)).toEqual(["second-id", "first-id"]);
});

it("rejects terminal journal markers without matching typed proof or with a fill", async () => {
  const f = await fixture();
  expect(
    (
      await placeFinanceOrder({
        ...f.request,
        safetyContext: createFinanceExecutionSafetyContext(f.input),
      })
    ).status,
  ).toBe("placed");
  const journalName = (await fs.readdir(f.input.stateDir)).find((name) => name.endsWith(".jsonl"))!;
  const journalPath = path.join(f.input.stateDir, journalName);
  const confirmed = JSON.parse((await fs.readFile(journalPath, "utf8")).trim().split("\n").at(-1)!);
  const clean = { ...confirmed, status: "rejected" as const };
  delete clean.fill;
  delete clean.receipt;
  const invalidMarkers = [
    { ...clean, failure: undefined },
    { ...clean, failure: { phase: "not_started", disposition: "not_started" } },
    {
      ...clean,
      failure: {
        phase: "execute",
        disposition: "definite_rejection",
        venueResponse: { httpStatus: 422 },
      },
      fill: confirmed.fill,
    },
    {
      ...clean,
      failure: {
        phase: "execute",
        disposition: "definite_rejection",
        venueResponse: { httpStatus: 422 },
      },
      receipt: confirmed.receipt,
    },
    ...[408, 499].map((httpStatus) => ({
      ...clean,
      failure: {
        phase: "execute",
        disposition: "definite_rejection",
        venueResponse: { httpStatus },
      },
    })),
  ];
  for (const marker of invalidMarkers) {
    await fs.writeFile(journalPath, JSON.stringify(marker) + "\n");
    await expect(
      readFinanceExecutionSafetyClaims({
        stateDir: f.input.stateDir,
        accountId: f.input.accountId,
        venue: f.input.venue,
      }),
    ).rejects.toThrow("invalid execution safety journal");
  }
});

it("persists typed venue rejection as terminal and permits only a distinct later intent", async () => {
  expect(
    () =>
      new FinanceExecutionSafetyDispatchError({
        executionStage: "venue_response",
        httpStatus: 503,
      }),
  ).toThrow();
  expect(
    () => new FinanceExecutionSafetyDispatchError({ executionStage: "venue_response" }),
  ).toThrow();
  for (const httpStatus of [408, 499]) {
    expect(
      () =>
        new FinanceExecutionSafetyDispatchError({ executionStage: "venue_response", httpStatus }),
    ).toThrow();
  }
  const f = await fixture();
  const execute = vi.fn(async () => {
    throw new FinanceExecutionSafetyDispatchError({
      executionStage: "venue_response",
      httpStatus: 422,
      brokerCode: 1234,
      cause: new Error("secret broker response body"),
    });
  });
  await expect(
    placeFinanceOrder({
      ...f.request,
      adapters: [{ ...f.adapter, execute }],
      safetyContext: createFinanceExecutionSafetyContext(f.input),
    }),
  ).rejects.toMatchObject({
    status: "rejected",
    attempt: {
      phase: "execute",
      disposition: "definite_rejection",
      venueResponse: { httpStatus: 422, brokerCode: 1234 },
    },
  });
  expect(execute).toHaveBeenCalledTimes(1);
  const journal = (await fs.readdir(f.input.stateDir)).find((name) => name.endsWith(".jsonl"))!;
  const raw = await fs.readFile(path.join(f.input.stateDir, journal), "utf8");
  expect(raw).toContain('"status":"rejected"');
  expect(raw).toContain('"disposition":"definite_rejection"');
  expect(raw).toContain('"httpStatus":422');
  expect(raw).not.toContain("secret broker response body");
  const duplicate = await placeFinanceOrder({
    ...f.request,
    adapters: [{ ...f.adapter, execute: vi.fn() }],
    safetyContext: createFinanceExecutionSafetyContext(f.input),
  });
  expect(duplicate.refusalReasons).toContain("execution_safety_intent_already_claimed");
  await new Promise((resolve) => setTimeout(resolve, 3));
  const observedAt = new Date().toISOString();
  const lastClaimId = JSON.parse(raw.trim().split("\n").at(-1)!).id as string;
  const distinctIntent = {
    ...f.request.intent,
    intentId: "after-rejection",
    runAuthorizationId: "next-run-after-rejection",
    referencePriceAt: observedAt,
  };
  const next = await placeFinanceOrder({
    ...f.request,
    intent: distinctIntent,
    safetyContext: createFinanceExecutionSafetyContext({
      ...f.input,
      intent: distinctIntent,
      readFacts: async () => ({
        ...f.facts,
        snapshotId: "after-rejection",
        reconciledThroughClaimId: lastClaimId,
        observedAt,
        quote: { ...f.facts.quote, observedAt },
        instrumentEvidence: { ...f.facts.instrumentEvidence, observedAt },
      }),
    }),
  });
  expect(next).toMatchObject({ status: "placed" });
});

it("records typed pre-dispatch as terminal while retaining same-intent deduplication", async () => {
  const f = await fixture();
  const execute = vi.fn(async () => {
    throw new FinanceExecutionSafetyDispatchError({ executionStage: "pre_dispatch" });
  });
  const request = {
    ...f.request,
    adapters: [{ ...f.adapter, execute }],
    safetyContext: createFinanceExecutionSafetyContext(f.input),
  };
  await expect(placeFinanceOrder(request)).rejects.toMatchObject({
    status: "not_started",
    attempt: { phase: "not_started", disposition: "not_started" },
  });
  const retry = await placeFinanceOrder({
    ...request,
    safetyContext: createFinanceExecutionSafetyContext(f.input),
  });
  expect(retry.status).toBe("refused");
  expect(retry.refusalReasons).toContain("execution_safety_intent_already_claimed");
  expect(execute).toHaveBeenCalledTimes(1);
  await new Promise((resolve) => setTimeout(resolve, 3));
  const observedAt = new Date().toISOString();
  const journalFile = (await fs.readdir(f.input.stateDir)).find((name) => name.endsWith(".jsonl"))!;
  const lastClaimId = JSON.parse(
    (await fs.readFile(path.join(f.input.stateDir, journalFile), "utf8"))
      .trim()
      .split("\n")
      .at(-1)!,
  ).id as string;
  const distinctIntent = {
    ...f.request.intent,
    intentId: "after-predispatch",
    runAuthorizationId: "next-run-after-predispatch",
    referencePriceAt: observedAt,
  };
  const next = await placeFinanceOrder({
    ...f.request,
    intent: distinctIntent,
    safetyContext: createFinanceExecutionSafetyContext({
      ...f.input,
      intent: distinctIntent,
      readFacts: async () => ({
        ...f.facts,
        snapshotId: "after-predispatch",
        reconciledThroughClaimId: lastClaimId,
        observedAt,
        quote: { ...f.facts.quote, observedAt },
        instrumentEvidence: { ...f.facts.instrumentEvidence, observedAt },
      }),
    }),
  });
  expect(next).toMatchObject({ status: "placed" });
});

it("keeps the reservation blocking when appending a typed terminal marker fails", async () => {
  const f = await fixture();
  const execute = vi.fn(async () => {
    throw new FinanceExecutionSafetyDispatchError({
      executionStage: "venue_response",
      httpStatus: 422,
    });
  });
  const open = fs.open.bind(fs);
  let appendCalls = 0;
  const openSpy = vi.spyOn(fs, "open").mockImplementation(async (...args) => {
    if (args[1] === "a" && ++appendCalls === 2) {
      throw new Error("fixture terminal append failure");
    }
    return open(...args);
  });
  try {
    await expect(
      placeFinanceOrder({
        ...f.request,
        adapters: [{ ...f.adapter, execute }],
        safetyContext: createFinanceExecutionSafetyContext(f.input),
      }),
    ).rejects.toMatchObject({
      name: "FinanceExecutionSafetyUncertainError",
      attempt: { phase: "execute", disposition: "definite_rejection" },
    });
  } finally {
    openSpy.mockRestore();
  }
  expect(appendCalls).toBe(2);
  expect(execute).toHaveBeenCalledTimes(1);
  const journalName = (await fs.readdir(f.input.stateDir)).find((name) => name.endsWith(".jsonl"))!;
  const journal = (await fs.readFile(path.join(f.input.stateDir, journalName), "utf8"))
    .trim()
    .split("\n")
    .map((line) => JSON.parse(line) as { status: string });
  expect(journal.map((claim) => claim.status)).toEqual(["reserved"]);
  const intent = { ...f.request.intent, intentId: "blocked-after-marker-failure" };
  const retry = await placeFinanceOrder({
    ...f.request,
    intent,
    safetyContext: createFinanceExecutionSafetyContext({ ...f.input, intent }),
  });
  expect(retry.refusalReasons).toContain("execution_safety_account_requires_reconciliation");
  expect(execute).toHaveBeenCalledTimes(1);
});

it("retires only one explicitly authorized Paper unknown claim while preserving dedup and recovery semantics", async () => {
  const f = await fixture();
  const pending = await seedAlpacaPendingClaim(f);
  const args = retirementParams(pending);
  const retired = await retireFinancePaperExecutionClaim(args);
  expect(retired).toMatchObject({ retired: true, alreadyRetired: false });

  const claims = await readFinanceExecutionSafetyClaims({
    stateDir: args.stateDir,
    accountId: args.accountId,
    venue: "alpaca:paper",
  });
  expect(claims.at(-1)).toMatchObject({
    id: args.claimId,
    status: "operator_retired",
    notional: 100,
    operatorRetirement: {
      authorizedBy: "user",
      originalStatus: "unknown",
      authorizationRef: args.authorizationRef,
      brokerObservationRef: args.brokerObservationRef,
    },
  });
  expect(claims.at(-1)?.fill).toBeUndefined();
  expect(claims.at(-1)?.receipt).toBeUndefined();

  const recovery = await recoverConfirmedFinanceExecutions({
    safetyStateDir: args.stateDir,
    accountId: args.accountId,
    venue: "alpaca:paper",
    ledgerDir: path.join(args.stateDir, "ledger"),
    resolvePending: vi.fn(async () => undefined),
  });
  expect(recovery).toMatchObject({ replayed: [], pendingReconciliation: [], noFill: [] });
  expect(recovery.failures).toEqual([]);

  const sameIntent = await placeFinanceOrder({
    ...f.request,
    executionAdapterId: "alpaca-venue-fixture",
    adapters: [
      { ...f.adapter, id: "alpaca-venue-fixture", venue: "alpaca:paper", execute: vi.fn() },
    ],
    safetyContext: createFinanceExecutionSafetyContext({
      ...f.input,
      venue: "alpaca:paper",
      adapterId: "alpaca-venue-fixture",
      readFacts: async () => ({
        ...f.facts,
        venue: "alpaca:paper",
        adapterId: "alpaca-venue-fixture",
      }),
    }),
  });
  expect(sameIntent.refusalReasons).toContain("execution_safety_intent_already_claimed");
  expect(sameIntent.status).toBe("refused");

  await new Promise((resolve) => setTimeout(resolve, 3));
  const observedAt = new Date().toISOString();
  const newIntent = {
    ...f.input.intent,
    intentId: "after-operator-retirement",
    runAuthorizationId: "next-run-after-retirement",
    referencePriceAt: observedAt,
  };
  const execute = vi.fn(async () => ({
    filledQuantity: 1,
    fillPrice: 100,
    filledAt: observedAt,
    venueRef: "alpaca:paper:new-paper-order",
    terminalOrderIdentity: { orderId: "new-paper-order", terminal: true as const },
  }));
  const next = await placeFinanceOrder({
    ...f.request,
    intent: newIntent,
    executionAdapterId: "alpaca-venue-fixture",
    adapters: [{ ...f.adapter, id: "alpaca-venue-fixture", venue: "alpaca:paper", execute }],
    safetyContext: createFinanceExecutionSafetyContext({
      ...f.input,
      intent: newIntent,
      venue: "alpaca:paper",
      adapterId: "alpaca-venue-fixture",
      readFacts: async () => ({
        ...f.facts,
        venue: "alpaca:paper",
        adapterId: "alpaca-venue-fixture",
        snapshotId: "after-operator-retirement",
        reconciledThroughClaimId: args.claimId,
        observedAt,
        quote: { ...f.facts.quote, observedAt },
        instrumentEvidence: { ...f.facts.instrumentEvidence, observedAt },
      }),
    }),
  });
  expect(next.status).toBe("placed");
  expect(execute).toHaveBeenCalledTimes(1);
});

it("keeps retirement append-only, idempotent, CAS-protected, and fail-closed", async () => {
  const f = await fixture();
  const pending = await seedAlpacaPendingClaim(f);
  const args = retirementParams(pending);
  const first = await retireFinancePaperExecutionClaim(args);
  const afterFirst = await fs.readFile(pending.journalPath, "utf8");
  const repeated = await retireFinancePaperExecutionClaim({
    ...args,
    expectedJournalHash: first.journalHash,
  });
  expect(repeated.alreadyRetired).toBe(true);
  expect(await fs.readFile(pending.journalPath, "utf8")).toBe(afterFirst);
  await expect(retireFinancePaperExecutionClaim(args)).rejects.toThrow(
    "Paper execution retirement journal conflict",
  );

  const f2 = await fixture();
  const pending2 = await seedAlpacaPendingClaim(f2);
  const args2 = retirementParams(pending2);
  const open = fs.open.bind(fs);
  const openSpy = vi.spyOn(fs, "open").mockImplementation(async (...params) => {
    if (params[1] === "a") {
      throw new Error("fixture retirement append failure");
    }
    return open(...params);
  });
  try {
    await expect(retireFinancePaperExecutionClaim(args2)).rejects.toThrow(
      "fixture retirement append failure",
    );
  } finally {
    openSpy.mockRestore();
  }
  const unchanged = await readFinanceExecutionSafetyClaims({
    stateDir: args2.stateDir,
    accountId: args2.accountId,
    venue: "alpaca:paper",
  });
  expect(unchanged.at(-1)).toMatchObject({ id: args2.claimId, status: "unknown" });
  const stillBlocked = await placeFinanceOrder({
    ...f2.request,
    executionAdapterId: "alpaca-venue-fixture",
    adapters: [{ ...f2.adapter, id: "alpaca-venue-fixture", venue: "alpaca:paper" }],
    intent: { ...f2.request.intent, intentId: "after-failed-retirement" },
    safetyContext: createFinanceExecutionSafetyContext({
      ...f2.input,
      intent: { ...f2.request.intent, intentId: "after-failed-retirement" },
      venue: "alpaca:paper",
      adapterId: "alpaca-venue-fixture",
      readFacts: async () => ({
        ...f2.facts,
        venue: "alpaca:paper",
        adapterId: "alpaca-venue-fixture",
      }),
    }),
  });
  expect(stillBlocked.refusalReasons).toContain("execution_safety_account_requires_reconciliation");
});

it("refuses to retire live, confirmed, unbound, or malformed Paper claims", async () => {
  const f = await fixture();
  const live = await seedAlpacaPendingClaim(f, "alpaca:live");
  await expect(retireFinancePaperExecutionClaim(retirementParams(live))).rejects.toThrow(
    "Paper execution retirement claim not found",
  );

  const confirmedFixture = await fixture();
  const confirmedInput = {
    ...confirmedFixture.input,
    venue: "alpaca:paper",
    adapterId: "alpaca-venue-fixture",
    readFacts: async () => ({
      ...confirmedFixture.facts,
      venue: "alpaca:paper",
      adapterId: "alpaca-venue-fixture",
    }),
  };
  await withFinanceExecutionSafety({
    context: createFinanceExecutionSafetyContext(confirmedInput),
    intent: confirmedInput.intent,
    budget: confirmedInput.budget,
    adapterId: confirmedInput.adapterId,
    venue: confirmedInput.venue,
    adapterKind: "venue",
    execute: async () => ({
      filledQuantity: 1,
      fillPrice: 100,
      filledAt: new Date().toISOString(),
      venueRef: "alpaca:paper:confirmed-fixture",
      terminalOrderIdentity: { orderId: "confirmed-fixture", terminal: true },
    }),
    buildReceipt: (fill) =>
      buildFinanceExecutionReceipt({
        intent: confirmedInput.intent,
        adapter: { id: confirmedInput.adapterId, venue: confirmedInput.venue, kind: "venue" },
        fill,
        recordedAt: new Date().toISOString(),
        accountId: confirmedInput.accountId,
        identityVersion: "account-v1",
      }),
  });
  const confirmedFile = (await fs.readdir(confirmedInput.stateDir)).find((name) =>
    name.endsWith(".jsonl"),
  )!;
  const confirmedRaw = await fs.readFile(path.join(confirmedInput.stateDir, confirmedFile), "utf8");
  const confirmedRow = JSON.parse(confirmedRaw.trim().split("\n").at(-1)!) as {
    id: string;
  };
  await expect(
    retireFinancePaperExecutionClaim({
      ...retirementParams({
        input: confirmedInput,
        journalPath: path.join(confirmedInput.stateDir, confirmedFile),
        raw: confirmedRaw,
        claim: confirmedRow,
      }),
      claimId: confirmedRow.id,
    }),
  ).rejects.toThrow("Paper execution retirement claim is not eligible");

  const paper = await seedAlpacaPendingClaim(await fixture());
  const paperArgs = retirementParams(paper);
  const raw = await fs.readFile(paper.journalPath, "utf8");
  const lines = raw.trim().split("\n");
  const row = JSON.parse(lines.at(-1)!);
  row.status = "operator_retired";
  row.operatorRetirement = {
    authorizedBy: "user",
    authorizationRef: "fixture",
    reason: "fixture",
    brokerObservationRef: "bad-ref",
    retiredAt: new Date().toISOString(),
    originalStatus: "unknown",
  };
  lines[lines.length - 1] = JSON.stringify(row);
  await fs.writeFile(paper.journalPath, `${lines.join("\n")}\n`);
  const mutated = await fs.readFile(paper.journalPath, "utf8");
  const malformedArgs = retirementParams(
    { ...paper, raw: mutated },
    createHash("sha256").update(mutated).digest("hex"),
  );
  await expect(retireFinancePaperExecutionClaim(malformedArgs)).rejects.toThrow(
    "invalid execution safety journal",
  );
  await expect(
    retireFinancePaperExecutionClaim({ ...paperArgs, brokerObservationRef: "not-a-hash" }),
  ).rejects.toThrow("invalid Paper execution retirement proof");
});

it("refuses legacy pending rows with adapterKind before appending an operator retirement marker", async () => {
  const f = await fixture();
  const pending = await seedAlpacaPendingClaim(f);
  const rows = pending.raw.trim().split("\n");
  const claim = JSON.parse(rows.at(-1)!);
  claim.adapterKind = "venue";
  rows[rows.length - 1] = JSON.stringify(claim);
  const rawWithAdapterKind = `${rows.join("\n")}\n`;
  await fs.writeFile(pending.journalPath, rawWithAdapterKind);

  const parsed = await readFinanceExecutionSafetyClaims({
    stateDir: pending.input.stateDir,
    accountId: pending.input.accountId,
    venue: "alpaca:paper",
  });
  expect(parsed.at(-1)).toMatchObject({
    id: pending.claim.id,
    status: "unknown",
    adapterKind: "venue",
  });

  await expect(
    retireFinancePaperExecutionClaim(
      retirementParams(
        { ...pending, raw: rawWithAdapterKind },
        createHash("sha256").update(rawWithAdapterKind).digest("hex"),
      ),
    ),
  ).rejects.toThrow("Paper execution retirement claim is not eligible");
  expect(await fs.readFile(pending.journalPath, "utf8")).toBe(rawWithAdapterKind);
  expect(
    (
      await readFinanceExecutionSafetyClaims({
        stateDir: pending.input.stateDir,
        accountId: pending.input.accountId,
        venue: "alpaca:paper",
      })
    ).at(-1),
  ).toMatchObject({ id: pending.claim.id, status: "unknown", adapterKind: "venue" });
});

it.each(["ordinary", "dispatch_shaped", "pre_dispatch_shaped"] as const)(
  "keeps a receipt-stage error unresolved even if its type claims rejection (%s)",
  async (errorKind) => {
    const f = await fixture();
    await expect(
      withFinanceExecutionSafety({
        context: createFinanceExecutionSafetyContext(f.input),
        intent: f.input.intent,
        budget: f.input.budget,
        adapterId: f.input.adapterId,
        venue: f.input.venue,
        adapterKind: "paper",
        execute: (signal) => f.adapter.execute(f.input.intent, signal),
        buildReceipt: () => {
          throw errorKind === "dispatch_shaped"
            ? new FinanceExecutionSafetyDispatchError({
                executionStage: "venue_response",
                httpStatus: 422,
              })
            : errorKind === "pre_dispatch_shaped"
              ? new FinanceExecutionSafetyDispatchError({ executionStage: "pre_dispatch" })
              : new Error("secret receipt detail");
        },
      }),
    ).rejects.toMatchObject({ attempt: { phase: "receipt", disposition: "outcome_unresolved" } });
    const journal = (await fs.readdir(f.input.stateDir)).find((name) => name.endsWith(".jsonl"))!;
    const raw = await fs.readFile(path.join(f.input.stateDir, journal), "utf8");
    expect(raw).toContain('"phase":"receipt"');
    expect(raw).not.toContain("definite_rejection");
    expect(raw).not.toContain("secret receipt detail");
  },
);

it("serializes different issuers, cancels queued calls promptly, and never reuses stale position facts", async () => {
  const f = await fixture();
  let release!: () => void;
  let entered!: () => void;
  const started = new Promise<void>((r) => {
    entered = r;
  });
  const wait = new Promise<void>((r) => {
    release = r;
  });
  let active = 0;
  let max = 0;
  const adapter = {
    ...f.adapter,
    execute: async (intent: typeof f.request.intent, signal: AbortSignal) => {
      active++;
      max = Math.max(max, active);
      entered();
      await wait;
      active--;
      return f.adapter.execute(intent, signal);
    },
  };
  const first = placeFinanceOrder({
    ...f.request,
    adapters: [adapter],
    safetyContext: createFinanceExecutionSafetyContext(f.input),
  });
  await started;
  const controller = new AbortController();
  const secondIntent = { ...f.request.intent, intentId: "two" };
  const second = placeFinanceOrder({
    ...f.request,
    intent: secondIntent,
    signal: controller.signal,
    adapters: [adapter],
    safetyContext: createFinanceExecutionSafetyContext({ ...f.input, intent: secondIntent }),
  });
  await new Promise((resolve) => setTimeout(resolve, 20));
  controller.abort();
  expect((await second).status).toBe("refused");
  const thirdIntent = { ...f.request.intent, intentId: "three" };
  const third = placeFinanceOrder({
    ...f.request,
    intent: thirdIntent,
    adapters: [adapter],
    safetyContext: createFinanceExecutionSafetyContext({ ...f.input, intent: thirdIntent }),
  });
  release();
  expect((await first).status).toBe("placed");
  expect((await third).refusalReasons).toContain("execution_safety_snapshot_precedes_last_claim");
  expect(max).toBe(1);
});
it("snapshots caller intent before facts await so mutations cannot alter the submitted order", async () => {
  const f = await fixture();
  let release!: () => void;
  let entered!: () => void;
  const started = new Promise<void>((r) => {
    entered = r;
  });
  const wait = new Promise<void>((r) => {
    release = r;
  });
  const input = {
    ...f.input,
    readFacts: async () => {
      entered();
      await wait;
      return f.facts;
    },
  };
  const context = createFinanceExecutionSafetyContext(input);
  const promise = placeFinanceOrder({ ...f.request, safetyContext: context });
  await started;
  Object.assign(f.request.intent, { quantity: 9000 });
  release();
  const result = await promise;
  expect(result.receipt?.quantity).toBe(1);
});

it("refuses splitting one account across safety roots", async () => {
  const f = await fixture();
  await placeFinanceOrder({
    ...f.request,
    safetyContext: createFinanceExecutionSafetyContext(f.input),
  });
  const other = await fs.mkdtemp(path.join(os.tmpdir(), "finance-safety-other-"));
  directories.push(other);
  const result = await placeFinanceOrder({
    ...f.request,
    safetyContext: createFinanceExecutionSafetyContext({ ...f.input, stateDir: other }),
  });
  expect(result.refusalReasons).toContain("execution_safety_account_root_conflict");
});
it("includes existing holdings in instrument limits even in a new run", async () => {
  const f = await fixture();
  const budget = { ...f.request.budget, maxInstrumentNotional: 550 };
  expect(
    (
      await placeFinanceOrder({
        ...f.request,
        budget,
        safetyContext: createFinanceExecutionSafetyContext({ ...f.input, budget }),
      })
    ).refusalReasons,
  ).toContain("execution_safety_durable_budget_exceeded");
});
it.each([2, 3])(
  "executes only the remaining held-position headroom (%i shares)",
  async (quantity) => {
    const f = await fixture();
    const intent = { ...f.input.intent, quantity };
    const facts = { ...f.facts, positionQuantity: 18 };
    const input = { ...f.input, intent, readFacts: async () => facts };
    const result = await placeFinanceOrder({
      ...f.request,
      intent,
      committedInstrumentNotional: 0,
      safetyContext: createFinanceExecutionSafetyContext(input),
    });
    if (quantity === 2) {
      expect(result.receipt?.fill).toMatchObject({ filledQuantity: 2, fillPrice: 100 });
      expect(result.refusalReasons).toEqual([]);
      const claims = await readFinanceExecutionSafetyClaims(input);
      expect(claims.some((claim) => claim.status === "confirmed")).toBe(true);
    } else {
      expect(result.receipt).toBeUndefined();
      expect(result.refusalReasons).toContain("execution_safety_durable_budget_exceeded");
      expect(await readFinanceExecutionSafetyClaims(input)).toEqual([]);
    }
  },
);
it("binds actual adapter identity and execute reference before an await", async () => {
  const f = await fixture();
  let release!: () => void;
  let entered!: () => void;
  const wait = new Promise<void>((r) => {
    release = r;
  });
  const started = new Promise<void>((r) => {
    entered = r;
  });
  const adapter = { ...f.adapter };
  const original = adapter.execute;
  const pending = placeFinanceOrder({
    ...f.request,
    adapters: [adapter],
    safetyContext: createFinanceExecutionSafetyContext({
      ...f.input,
      readFacts: async () => {
        entered();
        await wait;
        return f.facts;
      },
    }),
  });
  await started;
  adapter.id = "swapped";
  adapter.venue = "swapped";
  adapter.execute = async () => {
    throw new Error("mutated");
  };
  release();
  const result = await pending;
  expect(result.status).toBe("placed");
  expect(result.receipt?.adapterId).toBe(f.adapter.id);
  expect(result.receipt?.venue).toBe(f.adapter.venue);
  expect(original).not.toBe(adapter.execute);
});
it("bounds an uncooperative facts reader and forwards cancellation", async () => {
  const f = await fixture();
  const controller = new AbortController();
  let entered!: () => void;
  const started = new Promise<void>((r) => {
    entered = r;
  });
  let observed: AbortSignal | undefined;
  const pending = placeFinanceOrder({
    ...f.request,
    signal: controller.signal,
    safetyContext: createFinanceExecutionSafetyContext({
      ...f.input,
      readFacts: async (signal) => {
        observed = signal;
        entered();
        return new Promise(() => {});
      },
    }),
  });
  await started;
  controller.abort();
  expect((await pending).status).toBe("refused");
  expect(observed?.aborted).toBe(true);
});

it.each(["account-expiry", "quote-expiry", "account-age", "quote-age", "instrument-age"])(
  "does not dispatch when %s elapses during durable reservation sync",
  async (kind) => {
    const f = await fixture();
    const initial = Date.now();
    const shortExpiry = new Date(initial + 1000).toISOString();
    const facts = {
      ...f.facts,
      expiresAt: kind === "account-expiry" ? shortExpiry : f.facts.expiresAt,
      quote: {
        ...f.facts.quote,
        expiresAt: kind === "quote-expiry" ? shortExpiry : f.facts.quote.expiresAt,
      },
    };
    const policy = { ...f.input.policy };
    if (kind === "account-age") {
      policy.maxAccountAgeMs = 1000;
    }
    if (kind === "quote-age") {
      policy.maxQuoteAgeMs = 1000;
    }
    if (kind === "instrument-age") {
      policy.maxInstrumentEvidenceAgeMs = 1000;
    }
    const execute = vi.fn(f.adapter.execute);
    const open = fs.open.bind(fs);
    const clock = vi.spyOn(Date, "now").mockReturnValue(initial);
    const openSpy = vi.spyOn(fs, "open").mockImplementation(async (...args) => {
      const handle = await open(...args);
      if (args[1] === "a") {
        const sync = handle.sync.bind(handle);
        vi.spyOn(handle, "sync").mockImplementation(async () => {
          await sync();
          clock.mockReturnValue(initial + 2000);
        });
      }
      return handle;
    });
    try {
      await expect(
        placeFinanceOrder({
          ...f.request,
          adapters: [{ ...f.adapter, execute }],
          safetyContext: createFinanceExecutionSafetyContext({
            ...f.input,
            policy,
            readFacts: async () => facts,
          }),
        }),
      ).rejects.toMatchObject({ status: "not_started" });
      expect(execute).not.toHaveBeenCalled();
      const journal = (await fs.readdir(f.input.stateDir)).find((name) => name.endsWith(".jsonl"))!;
      const entries = (await fs.readFile(path.join(f.input.stateDir, journal), "utf8"))
        .trim()
        .split("\n")
        .map((line) => JSON.parse(line) as { status: string });
      expect(entries.map((entry) => entry.status)).toEqual(["reserved", "not_started"]);
      expect(entries.at(-1)).toMatchObject({
        failure: { phase: "not_started", disposition: "not_started" },
      });
    } finally {
      openSpy.mockRestore();
      clock.mockRestore();
    }
    if (kind === "account-expiry") {
      await new Promise((resolve) => setTimeout(resolve, 2));
      const observedAt = new Date().toISOString();
      const journalName = (await fs.readdir(f.input.stateDir)).find((name) =>
        name.endsWith(".jsonl"),
      )!;
      const lastClaimId = JSON.parse(
        (await fs.readFile(path.join(f.input.stateDir, journalName), "utf8"))
          .trim()
          .split("\n")
          .at(-1)!,
      ).id as string;
      const intent = {
        ...f.request.intent,
        intentId: "fresh-after-facts-refusal",
        referencePriceAt: observedAt,
      };
      const next = await placeFinanceOrder({
        ...f.request,
        intent,
        safetyContext: createFinanceExecutionSafetyContext({
          ...f.input,
          intent,
          readFacts: async () => ({
            ...f.facts,
            snapshotId: "fresh-after-facts-refusal",
            reconciledThroughClaimId: lastClaimId,
            observedAt,
            quote: { ...f.facts.quote, observedAt },
            instrumentEvidence: { ...f.facts.instrumentEvidence, observedAt },
          }),
        }),
      });
      expect(next.status).toBe("placed");
    }
  },
);

it.each([0, 4, 5])(
  "does not sell inventory reserved by a protective stop: %s",
  async (reserved) => {
    const f = await fixture();
    const intent = { ...f.input.intent, side: "sell" as const, quantity: 2 };
    const input = {
      ...f.input,
      intent,
      policy: { ...f.input.policy, authorizedSide: "sell" as const },
      readFacts: async () => ({ ...f.facts, reservedSellQuantity: reserved }),
    };
    const result = await placeFinanceOrder({
      ...f.request,
      intent,
      safetyContext: createFinanceExecutionSafetyContext(input),
    });
    expect(result.status).toBe(reserved > 3 ? "refused" : "placed");
  },
);

it("passes a protected reduction plan only to its declared capable paper venue and journals it", async () => {
  const f = await fixture();
  const intent = { ...f.input.intent, side: "sell" as const, quantity: 2 };
  const protection = [
    {
      id: "old-stop-limit",
      quantity: 5,
      stopPrice: 90,
      orderType: "stop_limit" as const,
      limitPrice: 89,
    },
  ];
  const execute = vi.fn(async () => ({
    filledQuantity: 2,
    fillPrice: 100,
    filledAt: new Date().toISOString(),
    venueRef: "alpaca:paper:sale",
    terminalOrderIdentity: { orderId: "sale", terminal: true as const },
  }));
  const adapter = {
    ...f.adapter,
    kind: "venue" as const,
    venue: "alpaca:paper",
    supportsProtectedReduction: true,
    execute,
  };
  const input = {
    ...f.input,
    venue: adapter.venue,
    intent,
    policy: { ...f.input.policy, authorizedSide: "sell" as const },
    readFacts: async () => ({
      ...f.facts,
      venue: adapter.venue,
      reservedSellQuantity: 5,
      protectiveOrders: protection,
    }),
  };
  const result = await placeFinanceOrder({
    ...f.request,
    adapters: [adapter],
    intent,
    safetyContext: createFinanceExecutionSafetyContext(input),
  });
  expect(result.status).toBe("placed");
  expect(execute).toHaveBeenCalledWith(
    intent,
    expect.any(AbortSignal),
    expect.objectContaining({ protectiveOrders: protection }),
  );
  const { readFinanceExecutionSafetyClaims } = await import("./finance-execution-safety.js");
  const claims = await readFinanceExecutionSafetyClaims({
    stateDir: input.stateDir,
    accountId: input.accountId,
    venue: adapter.venue,
  });
  expect(claims[0].binding?.protectiveOrders).toEqual(protection);
});

it("passes a protected reduction plan to any venue whose adapter declares the capability", async () => {
  const f = await fixture();
  const intent = { ...f.input.intent, side: "sell" as const, quantity: 2 };
  const protection = [{ id: "old-stop", quantity: 5, stopPrice: 90, orderType: "stop" as const }];
  const execute = vi.fn(async () => ({
    filledQuantity: 2,
    fillPrice: 100,
    filledAt: new Date().toISOString(),
    venueRef: "moomoo:paper:sale",
    terminalOrderIdentity: { orderId: "sale", terminal: true as const },
  }));
  const adapter = {
    ...f.adapter,
    kind: "venue" as const,
    venue: "moomoo:paper",
    supportsProtectedReduction: true,
    execute,
  };
  const input = {
    ...f.input,
    venue: adapter.venue,
    intent,
    policy: { ...f.input.policy, authorizedSide: "sell" as const },
    readFacts: async () => ({
      ...f.facts,
      venue: adapter.venue,
      reservedSellQuantity: 5,
      protectiveOrders: protection,
    }),
  };
  const result = await placeFinanceOrder({
    ...f.request,
    adapters: [adapter],
    intent,
    safetyContext: createFinanceExecutionSafetyContext(input),
  });
  expect(result.status).toBe("placed");
  expect(execute).toHaveBeenCalledOnce();
});

it.each([
  {
    name: "several stops covering the whole position",
    protectiveOrders: [
      { id: "stop-4", quantity: 4, stopPrice: 90 },
      { id: "stop-1", quantity: 1, stopPrice: 95 },
    ],
    expected: "placed" as const,
  },
  {
    name: "stops covering only part of the position",
    protectiveOrders: [{ id: "stop-4", quantity: 4, stopPrice: 90 }],
    expected: "refused" as const,
  },
  {
    name: "duplicate stop identities covering the position",
    protectiveOrders: [
      { id: "stop-4", quantity: 4, stopPrice: 90 },
      { id: "stop-4", quantity: 1, stopPrice: 95 },
    ],
    expected: "refused" as const,
  },
])("sells inventory held by $name: $expected", async ({ protectiveOrders, expected }) => {
  const f = await fixture();
  const intent = { ...f.input.intent, side: "sell" as const, quantity: 5 };
  const execute = vi.fn(async () => ({
    filledQuantity: 5,
    fillPrice: 100,
    filledAt: new Date().toISOString(),
    venueRef: "alpaca:paper:sale",
    terminalOrderIdentity: { orderId: "sale", terminal: true as const },
  }));
  const adapter = {
    ...f.adapter,
    kind: "venue" as const,
    venue: "alpaca:paper",
    supportsProtectedReduction: true,
    execute,
  };
  const result = await placeFinanceOrder({
    ...f.request,
    adapters: [adapter],
    intent,
    safetyContext: createFinanceExecutionSafetyContext({
      ...f.input,
      venue: adapter.venue,
      intent,
      policy: { ...f.input.policy, authorizedSide: "sell" as const },
      readFacts: async () => ({
        ...f.facts,
        venue: adapter.venue,
        reservedSellQuantity: 5,
        protectiveOrders,
      }),
    }),
  });
  expect(result.status).toBe(expected);
  if (expected === "refused") {
    expect(result).toMatchObject({
      refusalReasons: [
        "execution_safety_protection_change_requires_terminal_cancel_and_fresh_position",
      ],
    });
  }
  expect(execute).toHaveBeenCalledTimes(expected === "placed" ? 1 : 0);
});

it.each([
  {
    name: "buy-to-cover stops covering the whole short",
    protectiveBuyOrders: [
      { id: "cover-4", quantity: 4, stopPrice: 110 },
      { id: "cover-1", quantity: 1, stopPrice: 105 },
    ],
    reservedBuyQuantity: 5,
    expected: "placed" as const,
  },
  {
    name: "buy-to-cover stops covering only part of the short",
    protectiveBuyOrders: [{ id: "cover-4", quantity: 4, stopPrice: 110 }],
    reservedBuyQuantity: 5,
    expected: "refused" as const,
  },
  {
    name: "duplicate buy-to-cover identities covering the short",
    protectiveBuyOrders: [
      { id: "cover-4", quantity: 4, stopPrice: 110 },
      { id: "cover-4", quantity: 1, stopPrice: 105 },
    ],
    reservedBuyQuantity: 5,
    expected: "refused" as const,
  },
])(
  "covers a short held by $name: $expected",
  async ({ protectiveBuyOrders, reservedBuyQuantity, expected }) => {
    const f = await fixture();
    const facts = {
      ...f.facts,
      positionQuantity: -5,
      reservedBuyQuantity,
      protectiveBuyOrders,
      account: { ...f.facts.account, availableCash: 50, buyingPower: 10_000 },
      instrumentEvidence: { ...f.facts.instrumentEvidence, marginEnabled: true },
    };
    const intent = {
      ...f.input.intent,
      side: "buy" as const,
      positionEffect: "close" as const,
      quantity: 5,
    };
    const execute = vi.fn(async () => ({
      filledQuantity: 5,
      fillPrice: 100,
      filledAt: new Date().toISOString(),
      venueRef: "alpaca:paper:cover",
      terminalOrderIdentity: { orderId: "cover", terminal: true as const },
    }));
    const adapter = {
      ...f.adapter,
      kind: "venue" as const,
      venue: "alpaca:paper",
      supportsProtectedReduction: true,
      execute,
    };
    const result = await placeFinanceOrder({
      ...f.request,
      adapters: [adapter],
      intent,
      safetyContext: createFinanceExecutionSafetyContext({
        ...f.input,
        venue: adapter.venue,
        intent,
        policy: {
          ...f.input.policy,
          riskModel: "margin_unhedged_spot",
          buyingPowerUtilizationFraction: 1,
          shortAuthorized: true,
        },
        readFacts: async () => ({ ...facts, venue: adapter.venue }),
      }),
    });
    expect(result.status).toBe(expected);
    if (expected === "refused") {
      expect(result).toMatchObject({
        refusalReasons: [
          "execution_safety_protection_change_requires_terminal_cancel_and_fresh_position",
        ],
      });
    }
    expect(execute).toHaveBeenCalledTimes(expected === "placed" ? 1 : 0);
  },
);

it.each(["cash", "exposure", "drawdown", "quarantine", "missing_policy", "missing_scope"])(
  "enforces %s in the shared exit when historical differences are isolated",
  async (scenario) => {
    const f = await fixture();
    const execute = vi.fn(f.adapter.execute);
    const reconciliation = {
      status: "restricted" as const,
      historyStatus: "unresolved" as const,
      quarantinedInstruments: scenario === "quarantine" ? ["SPY"] : ["BTC/USD"],
      uncertaintyReserve: 2,
      reasons: ["synthetic"],
    };
    const account = {
      ...f.facts.account,
      ...(scenario === "cash" ? { availableCash: 101 } : {}),
      ...(scenario === "drawdown" ? { equity: 8001 } : {}),
    };
    const input = {
      ...f.input,
      policy: {
        ...f.input.policy,
        maxGrossExposure: scenario === "exposure" ? 601 : f.input.policy.maxGrossExposure,
        quantityDifferenceIsolation:
          scenario === "missing_policy"
            ? undefined
            : { instruments: ["SPY", "BTC/USD"], maxUnexplainedNotional: 10 },
      },
      readFacts: async () => ({
        ...f.facts,
        account,
        reconciliation: scenario === "missing_scope" ? undefined : reconciliation,
      }),
    };
    const result = await placeFinanceOrder({
      ...f.request,
      adapters: [{ ...f.adapter, execute }],
      safetyContext: createFinanceExecutionSafetyContext(input),
    });
    expect(result.status).toBe("refused");
    expect(execute).not.toHaveBeenCalled();
  },
);

it("persists the actual restricted scope without changing native cash or equity facts", async () => {
  const f = await fixture();
  const reconciliation = {
    status: "restricted" as const,
    historyStatus: "unresolved" as const,
    quarantinedInstruments: ["BTC/USD"],
    uncertaintyReserve: 2,
    reasons: ["synthetic"],
  };
  const execute = vi.fn(f.adapter.execute);
  const input = {
    ...f.input,
    policy: {
      ...f.input.policy,
      quantityDifferenceIsolation: { instruments: ["BTC/USD"], maxUnexplainedNotional: 10 },
    },
    readFacts: async () => ({ ...f.facts, reconciliation }),
  };
  expect(
    (
      await placeFinanceOrder({
        ...f.request,
        adapters: [{ ...f.adapter, execute }],
        safetyContext: createFinanceExecutionSafetyContext(input),
      })
    ).status,
  ).toBe("placed");
  expect(execute).toHaveBeenCalledWith(
    expect.anything(),
    expect.any(AbortSignal),
    expect.objectContaining({ account: f.facts.account, reconciliation }),
  );
  const { readFinanceExecutionSafetyClaims } = await import("./finance-execution-safety.js");
  const claims = await readFinanceExecutionSafetyClaims({
    stateDir: f.input.stateDir,
    accountId: f.input.accountId,
    venue: f.input.venue,
  });
  expect(claims[0].binding?.reconciliation).toEqual(reconciliation);
});

it("persists classified controller failures without dispatching or leaking exception text", async () => {
  const f = await fixture();
  const { FinanceExecutionSafetyFactsError } = await import("./finance-execution-safety.js");
  const execute = vi.fn(f.adapter.execute);
  for (const [error, expected, failure] of [
    [
      new FinanceExecutionSafetyFactsError("cash_changed"),
      "execution_safety_cash_changed",
      { stage: "facts", category: "cash_changed", operation: "read_account_safety_facts" },
    ],
    [
      new FinanceExecutionSafetyFactsError("account_snapshot_unavailable", {
        reason: "alpaca_safety_quote_expired",
        stage: "quote_binding",
      }),
      "execution_safety_account_snapshot_unavailable:alpaca_safety_quote_expired:quote_binding",
      {
        stage: "facts",
        category: "account_snapshot_unavailable",
        operation: "read_account_safety_facts",
        provider: { reason: "alpaca_safety_quote_expired", stage: "quote_binding" },
      },
    ],
    [
      new Error("secret token must not be stored"),
      "execution_safety_facts_unavailable",
      { stage: "facts", category: "unexpected", operation: "read_account_safety_facts" },
    ],
  ] as const) {
    const result = await placeFinanceOrder({
      ...f.request,
      adapters: [{ ...f.adapter, execute }],
      safetyContext: createFinanceExecutionSafetyContext({
        ...f.input,
        readFacts: async () => {
          throw error;
        },
      }),
    });
    expect(result.status).toBe("refused");
    expect(result.refusalReasons).toContain(expected);
    expect(result.safetyFailure).toEqual(failure);
    expect(JSON.stringify(result)).not.toContain("secret token");
  }
  expect(execute).not.toHaveBeenCalled();
});

it("classifies state-root failures without storing raw filesystem errors", async () => {
  const f = await fixture();
  const blockedStateDir = `${f.input.stateDir}-file`;
  await fs.writeFile(blockedStateDir, "not a directory");
  directories.push(blockedStateDir);
  const result = await placeFinanceOrder({
    ...f.request,
    safetyContext: createFinanceExecutionSafetyContext({
      ...f.input,
      stateDir: blockedStateDir,
    }),
  });

  expect(result.status).toBe("refused");
  expect(result.refusalReasons).toContain("execution_safety_state_unavailable");
  expect(result.safetyFailure).toEqual({
    stage: "state",
    category: "unexpected",
    operation: "create_state_directory",
  });
  expect(JSON.stringify(result)).not.toMatch(/EEXIST|not a directory|blockedStateDir/u);
});

it("rejects unsafe runtime safety-failure classifications", () => {
  expect(
    () =>
      new FinanceExecutionSafetyFactsError("cash_changed", {
        reason: "secret" as never,
      }),
  ).toThrow("invalid finance execution safety failure classification");

  const withUnknownFields = new FinanceExecutionSafetyFactsError("cash_changed", {
    reason: "alpaca_safety_facts_inconsistent",
    stage: "account_arithmetic",
    extra: "secret provider detail",
  } as never);
  expect(withUnknownFields.provider).toEqual({
    reason: "alpaca_safety_facts_inconsistent",
    stage: "account_arithmetic",
  });
  expect(JSON.stringify(withUnknownFields.provider)).not.toContain("secret provider detail");
});

it.each([
  { gross: 500, notional: 500, reserve: 0, limit: 1000, reducing: false, issue: null },
  {
    gross: 500,
    notional: 500,
    reserve: 1,
    limit: 1000,
    reducing: false,
    issue: "execution_safety_portfolio_exposure_exceeded",
  },
  { gross: 1100, notional: 100, reserve: 0, limit: 1000, reducing: true, issue: null },
  { gross: 0, notional: 0, reserve: 0, limit: 1000, reducing: false, issue: null },
  {
    gross: -1,
    notional: 100,
    reserve: 0,
    limit: 1000,
    reducing: false,
    issue: "execution_safety_portfolio_exposure_required",
  },
  {
    gross: Number.NaN,
    notional: 100,
    reserve: 0,
    limit: 1000,
    reducing: true,
    issue: "execution_safety_portfolio_exposure_required",
  },
  {
    gross: 0,
    notional: 100,
    reserve: 0,
    limit: 0,
    reducing: true,
    issue: "execution_safety_portfolio_exposure_required",
  },
])(
  "preserves canonical gross-capacity boundaries (%j)",
  ({ gross, notional, reserve, limit, reducing, issue }) => {
    expect(
      financeExecutionGrossExposureIssue({
        grossExposure: gross,
        maxGrossExposure: limit,
        notional,
        uncertaintyReserve: reserve,
        reducing,
      }),
    ).toBe(issue);
  },
);

it("persists protected reduction observations without retiring uncertainty or copying raw errors", async () => {
  const { FinanceProtectedReductionError } = await import("./finance-protection-coordination.js");
  const f = await fixture();
  const diagnostic = {
    stage: "verify_position" as const,
    cancellationConfirmed: true,
    sellExecutionEntered: false,
    protectionRestored: false,
  };
  const execute = vi.fn(async () => {
    throw new FinanceProtectedReductionError(
      "private transport detail",
      new Error("private credential detail"),
      diagnostic,
    );
  });
  const failing = { ...f.adapter, execute };
  await expect(
    placeFinanceOrder({
      ...f.request,
      adapters: [failing],
      safetyContext: createFinanceExecutionSafetyContext(f.input),
    }),
  ).rejects.toMatchObject({
    attempt: {
      phase: "execute",
      disposition: "outcome_unresolved",
      protectedReduction: diagnostic,
    },
  });
  const claims = await readFinanceExecutionSafetyClaims({
    stateDir: f.input.stateDir,
    accountId: f.input.accountId,
    venue: f.input.venue,
  });
  expect(claims.at(-1)).toMatchObject({
    status: "unknown",
    failure: { protectedReduction: diagnostic },
  });
  expect(JSON.stringify(claims)).not.toContain("private");
  const retried = await placeFinanceOrder({
    ...f.request,
    adapters: [failing],
    safetyContext: createFinanceExecutionSafetyContext(f.input),
  });
  expect(retried.status).toBe("refused");
  expect(execute).toHaveBeenCalledTimes(1);
});

it.each(["transport", "cancelled"])(
  "retains safe protected failure cause through journal and original outcome: %s",
  async (kind) => {
    const { FinanceProtectedReductionError } = await import("./finance-protection-coordination.js");
    const { FinanceHttpBodyAbortError } = await import("./finance-http-body.js");
    const { appendFinanceIntradayOutcome } = await import("./finance-intraday-control-ledger.js");
    const f = await fixture();
    const root =
      kind === "transport"
        ? Object.assign(new Error("private key and URL"), { code: "ECONNRESET" })
        : new FinanceHttpBodyAbortError("confirmed");
    const diagnostic = {
      stage: "execute_sell" as const,
      cancellationConfirmed: true,
      sellExecutionEntered: true,
      protectionRestored: false,
    };
    const failing = {
      ...f.adapter,
      execute: vi.fn(async () => {
        throw new FinanceProtectedReductionError(
          "private headers",
          new Error("private wrapper", { cause: root }),
          diagnostic,
        );
      }),
    };
    const error = await placeFinanceOrder({
      ...f.request,
      adapters: [failing],
      safetyContext: createFinanceExecutionSafetyContext(f.input),
    }).catch((error: unknown) => error);
    expect(error).toMatchObject({
      attempt: {
        disposition: "outcome_unresolved",
        protectedReduction: {
          readFailure:
            kind === "transport"
              ? { code: "ECONNRESET" }
              : { code: "transport_cause_unavailable", cleanupStatus: "confirmed" },
          ...(kind === "cancelled" ? { cancelled: true } : {}),
        },
      },
    });
    if (!(error instanceof Error) || !("attempt" in error)) {
      throw new Error("typed failure missing");
    }
    const outcome = await appendFinanceIntradayOutcome(f.input.stateDir, {
      signalId: "failure-diagnostic-fixture",
      status: "uncertain",
      reasons: ["execution_outcome_unresolved"],
      executionSafetyFailure: {
        stage: "execution",
        category: "unexpected",
        operation: "execute_order",
        attempt:
          error.attempt as import("./finance-execution-safety.js").FinanceExecutionSafetyAttempt,
      },
    });
    const claims = await readFinanceExecutionSafetyClaims({
      stateDir: f.input.stateDir,
      accountId: f.input.accountId,
      venue: f.input.venue,
    });
    expect(claims.at(-1)?.status).toBe("unknown");
    expect(JSON.stringify({ claims, outcome })).not.toContain("private");
  },
);

it("reads a growing recovery journal beyond 16 MiB without losing an old unresolved claim", async () => {
  const f = await fixture();
  await placeFinanceOrder({
    ...f.request,
    safetyContext: createFinanceExecutionSafetyContext(f.input),
  });
  const journalName = (await fs.readdir(f.input.stateDir)).find((name) => name.endsWith(".jsonl"))!;
  const journalPath = path.join(f.input.stateDir, journalName);
  const terminal = JSON.parse((await fs.readFile(journalPath, "utf8")).trim().split("\n").at(-1)!);
  const pending = {
    id: "old-unresolved",
    run: "old-run",
    instrument: "SPY",
    notional: 100,
    snapshotId: "old-snapshot",
    at: terminal.at,
    status: "unknown",
  };
  const line = JSON.stringify(terminal) + "\n";
  const copies = Math.ceil((17 * 1024 * 1024) / Buffer.byteLength(line));
  await fs.writeFile(journalPath, JSON.stringify(pending) + "\n" + line.repeat(copies));
  const claims = await readFinanceExecutionSafetyClaims({
    stateDir: f.input.stateDir,
    accountId: f.input.accountId,
    venue: f.input.venue,
  });
  expect(claims.map((claim) => claim.id)).toEqual([pending.id, terminal.id]);
  expect(claims[0].status).toBe("unknown");
  expect(claims[1].receipt).toEqual(terminal.receipt);
  const execute = vi.fn(f.adapter.execute);
  const next = await placeFinanceOrder({
    ...f.request,
    adapters: [{ ...f.adapter, execute }],
    safetyContext: createFinanceExecutionSafetyContext(f.input),
  });
  expect(next.refusalReasons).toContain("execution_safety_account_requires_reconciliation");
  expect(execute).not.toHaveBeenCalled();
});

it("validates retirement against earlier state across recovery read chunks", async () => {
  const f = await fixture();
  const pending = await seedAlpacaPendingClaim(f);
  const args = retirementParams(pending);
  await retireFinancePaperExecutionClaim(args);
  const rows = (await fs.readFile(pending.journalPath, "utf8")).trim().split("\n");
  const marker = rows.pop()!;
  await fs.writeFile(pending.journalPath, rows.join("\n") + "\n".repeat(70000) + marker + "\n");
  const claims = await readFinanceExecutionSafetyClaims({
    stateDir: args.stateDir,
    accountId: args.accountId,
    venue: "alpaca:paper",
  });
  expect(claims.at(-1)?.status).toBe("operator_retired");
  await fs.writeFile(pending.journalPath, "\n".repeat(70000) + marker + "\n");
  await expect(
    readFinanceExecutionSafetyClaims({
      stateDir: args.stateDir,
      accountId: args.accountId,
      venue: "alpaca:paper",
    }),
  ).rejects.toThrow("invalid execution safety journal");
});

it.each(["unicode", "oversized", "partial"] as const)(
  "preserves bounded record and snapshot semantics (%s)",
  async (mode) => {
    const f = await fixture();
    const pending = await seedAlpacaPendingClaim(f);
    const base = JSON.parse(pending.raw.trim().split("\n").at(-1)!);
    const claim = {
      ...base,
      snapshotId: mode === "oversized" ? "x".repeat(16 * 1024 * 1024) : "连续状态".repeat(20000),
    };
    await fs.writeFile(
      pending.journalPath,
      JSON.stringify(claim) + (mode === "partial" ? "" : "\n"),
    );
    const read = readFinanceExecutionSafetyClaims({
      stateDir: pending.input.stateDir,
      accountId: pending.input.accountId,
      venue: pending.input.venue,
    });
    if (mode === "unicode") {
      expect((await read)[0].snapshotId).toBe(claim.snapshotId);
    } else {
      await expect(read).rejects.toThrow(
        mode === "partial"
          ? "incomplete execution safety journal snapshot"
          : "execution safety journal record too large",
      );
    }
  },
);

it.each(["append", "truncate"] as const)(
  "keeps the captured recovery prefix stable during %s",
  async (mode) => {
    const f = await fixture();
    const pending = await seedAlpacaPendingClaim(f);
    const open = fs.open.bind(fs);
    const spy = vi.spyOn(fs, "open").mockImplementation(async (...args) => {
      const handle = await open(...args);
      if (
        typeof args[0] === "string" &&
        path.basename(args[0]) === path.basename(pending.journalPath) &&
        args[1] === "r"
      ) {
        const snapshot = await handle.stat();
        vi.spyOn(handle, "stat").mockImplementationOnce(async () => {
          if (mode === "append") {
            await fs.appendFile(pending.journalPath, '{"incomplete":');
          } else {
            await fs.truncate(pending.journalPath, 0);
          }
          return snapshot;
        });
      }
      return handle;
    });
    try {
      const read = readFinanceExecutionSafetyClaims({
        stateDir: pending.input.stateDir,
        accountId: pending.input.accountId,
        venue: pending.input.venue,
      });
      if (mode === "append") {
        expect((await read).at(-1)?.id).toBe(pending.claim.id);
      } else {
        await expect(read).rejects.toThrow("incomplete execution safety journal snapshot");
      }
    } finally {
      spy.mockRestore();
    }
    if (mode === "append") {
      await expect(
        readFinanceExecutionSafetyClaims({
          stateDir: pending.input.stateDir,
          accountId: pending.input.accountId,
          venue: pending.input.venue,
        }),
      ).rejects.toThrow("incomplete execution safety journal snapshot");
    }
  },
);

it("distinguishes daily continuation from retry while consuming prior fills at the locked gate", async () => {
  const f = await fixture();
  let held = f.facts.positionQuantity;
  const brokerIds = new Set<string>();
  const attempt = async (day: string, reconciled = true) => {
    const intent = {
      ...f.request.intent,
      intentId: "intent:daily_cycle:2026-08-31:SPY",
      runAuthorizationId: `daily-cycle:${day}`,
      targetWeightAuthorization: {
        targetWeight: 0.1,
        driftBandFraction: 0.02,
        maxOrderNotional: 100,
      },
    };
    brokerIds.add(clientOrderIdentity("paper", intent));
    const claims = await readFinanceExecutionSafetyClaims({
      stateDir: f.input.stateDir,
      accountId: f.input.accountId,
      venue: f.input.venue,
    });
    const safetyContext = createFinanceExecutionSafetyContext({
      ...f.input,
      intent,
      readFacts: async () => ({
        ...f.facts,
        reconciledThroughClaimId: reconciled ? claims.at(-1)?.id : undefined,
        snapshotId: `snapshot:${day}:${held}`,
        observedAt: new Date().toISOString(),
        positionQuantity: held,
        account: {
          ...f.facts.account,
          grossExposure: held * 100,
          availableCash: 10_500 - held * 100,
        },
      }),
    });
    const result = await placeFinanceOrder({ ...f.request, intent, safetyContext });
    if (result.status === "placed") {
      held += result.receipt!.fill.filledQuantity;
    }
    return result;
  };
  expect((await attempt("2026-09-21")).status).toBe("placed");
  expect((await attempt("2026-09-21")).refusalReasons).toContain(
    "execution_safety_intent_already_claimed",
  );
  expect((await attempt("2026-09-22", false)).refusalReasons).toContain(
    "execution_safety_snapshot_precedes_last_claim",
  );
  const next = await attempt("2026-09-22");
  expect(next.status, JSON.stringify(next)).toBe("placed");
  expect((await attempt("2026-09-23")).status).toBe("placed");
  expect(held).toBe(8);
  expect((await attempt("2026-09-24")).refusalReasons).toContain(
    "execution_safety_target_weight_drift_no_longer_authorizes_side",
  );
  expect(held).toBe(8);
  expect(brokerIds.size).toBe(4);
});

it("holds the execution lock and reserved claim until cancelled adapter cleanup settles", async () => {
  const f = await fixture();
  const caller = new AbortController();
  let entered!: () => void;
  let finishCleanup!: () => void;
  const started = new Promise<void>((resolve) => {
    entered = resolve;
  });
  const cleanup = new Promise<void>((resolve) => {
    finishCleanup = resolve;
  });
  const cleanupError = new FinanceHttpBodyAbortError("confirmed");
  const execute = vi.fn(async () => {
    entered();
    await cleanup;
    throw new AlpacaOrderUncertainError("fixture-client", undefined, cleanupError);
  });
  const adapter = { ...f.adapter, execute };
  let settled = false;
  const pending = placeFinanceOrder({
    ...f.request,
    signal: caller.signal,
    adapters: [adapter],
    safetyContext: createFinanceExecutionSafetyContext(f.input),
  }).catch((error: unknown) => {
    settled = true;
    return error;
  });
  await started;
  const lockName = (await fs.readdir(f.input.stateDir)).find((name) => name.endsWith(".lock"));
  expect(lockName).toBeDefined();
  caller.abort();
  const secondIntent = { ...f.request.intent, intentId: "after-cancel" };
  let secondSettled = false;
  const second = placeFinanceOrder({
    ...f.request,
    intent: secondIntent,
    adapters: [adapter],
    safetyContext: createFinanceExecutionSafetyContext({ ...f.input, intent: secondIntent }),
  }).then((result) => {
    secondSettled = true;
    return result;
  });
  await new Promise((resolve) => setTimeout(resolve, 20));
  expect(settled).toBe(false);
  expect(secondSettled).toBe(false);
  await expect(fs.stat(path.join(f.input.stateDir, lockName!))).resolves.toBeDefined();
  const claims = () =>
    readFinanceExecutionSafetyClaims({
      stateDir: f.input.stateDir,
      accountId: f.input.accountId,
      venue: f.input.venue,
    });
  expect((await claims()).at(-1)?.status).toBe("reserved");
  finishCleanup();
  expect(await pending).toMatchObject({
    code: "finance_execution_safety_unknown",
    cause: { code: "alpaca_order_uncertain", cause: cleanupError },
    attempt: { phase: "execute", disposition: "outcome_unresolved" },
  });
  expect((await second).refusalReasons).toContain(
    "execution_safety_account_requires_reconciliation",
  );
  expect((await claims()).at(-1)?.status).toBe("unknown");
  expect(execute).toHaveBeenCalledOnce();
  await expect(fs.stat(path.join(f.input.stateDir, lockName!))).rejects.toMatchObject({
    code: "ENOENT",
  });
});

it("retires a moomoo simulation claim without inventing a fill and still refuses a live venue", async () => {
  const f = await fixture();
  const pending = await seedAlpacaPendingClaim(f, "moomoo:paper");
  const args = { ...retirementParams(pending), venue: "moomoo:paper" };
  expect(await retireFinancePaperExecutionClaim(args)).toMatchObject({
    retired: true,
    alreadyRetired: false,
  });
  const claims = await readFinanceExecutionSafetyClaims({
    stateDir: args.stateDir,
    accountId: args.accountId,
    venue: "moomoo:paper",
  });
  expect(claims.at(-1)).toMatchObject({
    status: "operator_retired",
    operatorRetirement: { authorizedBy: "user", originalStatus: "unknown" },
  });
  expect(claims.at(-1)?.fill).toBeUndefined();
  expect(claims.at(-1)?.receipt).toBeUndefined();
  await expect(retireFinancePaperExecutionClaim({ ...args, venue: "moomoo:live" })).rejects.toThrow(
    /simulation venue/,
  );
});

it("records an allowlisted errorKind when a venue fill has no terminal order identity", async () => {
  const f = await fixture();
  const adapterId = "venue-identity-fixture";
  const venue = "moomoo:paper";
  const input = {
    ...f.input,
    venue,
    adapterId,
    readFacts: async () => ({ ...f.facts, venue, adapterId }),
  };
  const error = await withFinanceExecutionSafety({
    context: createFinanceExecutionSafetyContext(input),
    intent: f.input.intent,
    budget: input.budget,
    adapterId,
    venue,
    adapterKind: "venue",
    execute: async () => ({
      filledQuantity: 1,
      fillPrice: 100,
      filledAt: new Date().toISOString(),
      venueRef: "venue:no-terminal-identity",
    }),
    buildReceipt: () => {
      throw new Error("receipt must not be built without terminal identity");
    },
  }).catch((error: unknown) => error);
  // The venue identity error is wrapped by UncertainError; its allowlisted kind must survive
  // in the attempt that reaches both the thrown error and the durable claim.
  expect(error).toMatchObject({
    attempt: { errorKind: "venue_identity_unobserved", disposition: "outcome_unresolved" },
  });
  if (!(error instanceof Error) || !("attempt" in error)) {
    throw new Error("typed failure missing");
  }
  const journalName = (await fs.readdir(input.stateDir)).find((name) => name.endsWith(".jsonl"))!;
  const raw = await fs.readFile(path.join(input.stateDir, journalName), "utf8");
  const claim = JSON.parse(raw.trim().split("\n").at(-1)!) as {
    status: string;
    failure?: { errorKind?: string };
  };
  expect(claim.status).toBe("unknown");
  expect(claim.failure?.errorKind).toBe("venue_identity_unobserved");
  expect(raw).not.toContain("receipt must not be built");
});

it("surface a bounded known cause code from an uncertain dispatch, dropping vendor prose", async () => {
  const { FinanceExecutionSafetyUncertainError } = await import("./finance-execution-safety.js");
  const named = new FinanceExecutionSafetyUncertainError(
    "claim-1",
    new Error("moomoo rejected order: MOOMOO_ORDER_REJECTED_NO_FILL and a long private detail"),
  );
  expect(named.causeDiagnostic).toBe("MOOMOO_ORDER_REJECTED_NO_FILL");

  const network = new FinanceExecutionSafetyUncertainError(
    "claim-2",
    Object.assign(new Error("socket reset"), { code: "ECONNRESET" }),
  );
  // No known code in the message -> no arbitrary prose leaks into the log.
  expect(network.causeDiagnostic).toBe("");

  const codeInMessage = new FinanceExecutionSafetyUncertainError("claim-3", "net ETIMEDOUT here");
  expect(codeInMessage.causeDiagnostic).toBe("ETIMEDOUT");
});

it("refuses new risk while the operator halt file is present", async () => {
  const f = await fixture();
  await fs.writeFile(
    path.join(f.input.stateDir, "execution-halt.json"),
    JSON.stringify({ reason: "operator test halt" }),
  );
  const result = await placeFinanceOrder({
    ...f.request,
    safetyContext: createFinanceExecutionSafetyContext(f.input),
  });
  expect(result.status).toBe("refused");
  expect(result.refusalReasons).toContain("execution_safety_operator_halt_present");
});

it("still allows a reducing sell while the operator halt file is present", async () => {
  const f = await fixture();
  await fs.writeFile(path.join(f.input.stateDir, "execution-halt.json"), "{}");
  const intent = { ...f.input.intent, side: "sell" as const, quantity: 5 };
  const adapter = {
    ...f.adapter,
    kind: "venue" as const,
    venue: "alpaca:paper",
    supportsProtectedReduction: true,
    execute: async () => ({
      filledQuantity: 5,
      fillPrice: 100,
      filledAt: new Date().toISOString(),
      venueRef: "alpaca:paper:halt-sale",
      terminalOrderIdentity: { orderId: "halt-sale", terminal: true as const },
    }),
  };
  const result = await placeFinanceOrder({
    ...f.request,
    adapters: [adapter],
    intent,
    safetyContext: createFinanceExecutionSafetyContext({
      ...f.input,
      venue: adapter.venue,
      intent,
      policy: { ...f.input.policy, authorizedSide: "sell" as const },
      readFacts: async () => ({
        ...f.facts,
        venue: adapter.venue,
        reservedSellQuantity: 5,
        protectiveOrders: [],
      }),
    }),
  });
  expect(result.refusalReasons).not.toContain("execution_safety_operator_halt_present");
});
