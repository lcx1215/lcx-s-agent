import { beforeEach, afterEach, describe, expect, it, vi } from "vitest";
vi.mock("./finance-credential-env.js", () => ({
  resolveFinanceCredentialEnv: () => ({
    ALPACA_API_KEY_ID: process.env.ALPACA_API_KEY_ID,
    ALPACA_API_SECRET_KEY: process.env.ALPACA_API_SECRET_KEY,
  }),
}));
beforeEach(() => {
  vi.stubEnv("ALPACA_API_KEY_ID", "PKFIXTURE_ONLY");
  vi.stubEnv("ALPACA_API_SECRET_KEY", "FIXTURE_ONLY");
});
import {
  createAlpacaExecutionAdapter,
  readAlpacaPaperTerminalOrder,
  recoverAlpacaPaperProtectedReduction,
  clientOrderIdentity,
  AlpacaOrderUncertainError,
  AlpacaOrderRejectedError,
  type AlpacaExecutionAdapterOptions,
} from "./finance-alpaca-execution-adapter.js";
import type { FinanceExecutionIntent } from "./finance-execution-adapter.js";

const PAPER = "PKTESTKEYID0000000000";
const LIVE = "AKTESTKEYID0000000000";
const SECRET = "secretsecretsecretsecretsecret00";

const baseIntent: FinanceExecutionIntent = {
  intentId: "intent-1",
  instrument: "AAPL",
  side: "buy",
  orderType: "market",
  quantity: 1,
  referencePrice: 100,
  referencePriceAt: "2026-09-20T00:00:00.000Z",
  runAuthorizationId: "auth-1",
  rationale: "adapter test",
};

function transport(body: unknown, status = 200) {
  const calls: string[] = [];
  const fn = async (url: string) => {
    calls.push(url);
    return { status, body: JSON.stringify(body) };
  };
  return { fn, calls };
}

/** Captures what was actually sent, because the defect lives in the payload, not the URL. */
function capturingTransport(orderId: string) {
  const bodies: Record<string, unknown>[] = [];
  const fn = async (_url: string, init?: { body: string }) => {
    bodies.push(JSON.parse(init?.body ?? "{}") as Record<string, unknown>);
    return { status: 200, body: JSON.stringify({ id: orderId, status: "new", filled_qty: "0" }) };
  };
  return { fn, bodies };
}

afterEach(() => {
  vi.unstubAllEnvs();
});

function stubCredentials(keyId: string) {
  vi.stubEnv("ALPACA_API_KEY_ID", keyId);
  vi.stubEnv("ALPACA_API_SECRET_KEY", SECRET);
}

describe("createAlpacaExecutionAdapter", () => {
  it("keeps legacy rejection construction unclassified instead of inferring venue evidence", () => {
    expect(new AlpacaOrderRejectedError("free text")).toMatchObject({
      executionStage: "unclassified",
      message: "execution dispatch failed",
    });
  });

  it("marks a received ordinary venue rejection with numeric diagnostics only", async () => {
    stubCredentials(PAPER);
    const t = transport({ message: "secret raw response", code: 40310000 }, 422);
    const adapter = createAlpacaExecutionAdapter({ instruments: ["AAPL"], postJson: t.fn });
    await expect(adapter.execute(baseIntent, new AbortController().signal)).rejects.toMatchObject({
      name: "AlpacaOrderRejectedError",
      executionStage: "venue_response",
      httpStatus: 422,
      brokerCode: 40310000,
      message: "execution dispatch failed",
    });
    expect(t.calls).toHaveLength(1);
  });

  it("defaults to the paper host", async () => {
    stubCredentials(PAPER);
    const t = transport({ id: "ord-1", status: "new", filled_qty: "0" });
    const adapter = createAlpacaExecutionAdapter({ instruments: ["AAPL"], postJson: t.fn });
    expect(adapter.venue).toBe("alpaca:paper");
    expect(adapter.kind).toBe("venue");
    await adapter.execute(baseIntent, new AbortController().signal);
    expect(t.calls).toHaveLength(1);
    expect(t.calls[0]).toContain("paper-api.alpaca.markets");
  });

  it("refuses a live order when the key is a paper key, without calling the venue", async () => {
    stubCredentials(PAPER);
    const t = transport({ id: "ord-1" });
    const adapter = createAlpacaExecutionAdapter({
      instruments: ["AAPL"],
      mode: "live",
      postJson: t.fn,
    });
    await expect(adapter.execute(baseIntent, new AbortController().signal)).rejects.toThrow(
      /paper key/,
    );
    expect(t.calls).toHaveLength(0);
  });

  it("refuses a paper order when the key is a live key", async () => {
    stubCredentials(LIVE);
    const t = transport({ id: "ord-1" });
    const adapter = createAlpacaExecutionAdapter({ instruments: ["AAPL"], postJson: t.fn });
    await expect(adapter.execute(baseIntent, new AbortController().signal)).rejects.toThrow(
      /live key/,
    );
    expect(t.calls).toHaveLength(0);
  });

  it("uses the live host when explicitly asked with a live key", async () => {
    stubCredentials(LIVE);
    const t = transport({ id: "ord-2", filled_qty: "1", filled_avg_price: "100.5" });
    const adapter = createAlpacaExecutionAdapter({
      instruments: ["AAPL"],
      mode: "live",
      postJson: t.fn,
    });
    const fill = await adapter.execute(baseIntent, new AbortController().signal);
    expect(t.calls[0]).toContain("https://api.alpaca.markets");
    expect(fill.filledQuantity).toBe(1);
    expect(fill.fillPrice).toBe(100.5);
    expect(fill.venueRef).toContain("alpaca:live:ord-2");
  });

  it("reports zero filled instead of inventing a fill for an unfilled order", async () => {
    stubCredentials(PAPER);
    const t = transport({ id: "ord-3", status: "accepted" });
    const adapter = createAlpacaExecutionAdapter({ instruments: ["AAPL"], postJson: t.fn });
    const fill = await adapter.execute(baseIntent, new AbortController().signal);
    expect(fill.filledQuantity).toBe(0);
    expect(fill.fillPrice).toBe(0);
    expect(fill.venueRef).toContain("alpaca:paper:ord-3");
  });

  it("refuses an instrument it was not declared for", async () => {
    stubCredentials(PAPER);
    const t = transport({ id: "ord-4" });
    const adapter = createAlpacaExecutionAdapter({ instruments: ["AAPL"], postJson: t.fn });
    await expect(
      adapter.execute({ ...baseIntent, instrument: "MSFT" }, new AbortController().signal),
    ).rejects.toThrow(/not declared for instrument MSFT/);
    expect(t.calls).toHaveLength(0);
  });

  it("refuses a limit order without a limit price", async () => {
    stubCredentials(PAPER);
    const t = transport({ id: "ord-5" });
    const adapter = createAlpacaExecutionAdapter({ instruments: ["AAPL"], postJson: t.fn });
    await expect(
      adapter.execute(
        { ...baseIntent, orderType: "limit", limitPrice: undefined },
        new AbortController().signal,
      ),
    ).rejects.toThrow(/limit order requires limitPrice/);
    expect(t.calls).toHaveLength(0);
  });

  it("refuses to place an order without a write transport", async () => {
    stubCredentials(PAPER);
    const adapter = createAlpacaExecutionAdapter({ instruments: ["AAPL"] });
    await expect(adapter.execute(baseIntent, new AbortController().signal)).rejects.toThrow(
      /requires a postJson transport/,
    );
  });

  it("reports the real fill when the order fills asynchronously", async () => {
    stubCredentials(PAPER);
    // Submit says filled_qty 0 (the observed behaviour); the fill appears later.
    const t = transport({ id: "ord-9", status: "accepted", filled_qty: "0" });
    let polls = 0;
    const statusFetch = async () => {
      polls += 1;
      return {
        status: 200,
        body: JSON.stringify(
          polls < 2
            ? { id: "ord-9", status: "new", filled_qty: "0" }
            : {
                id: "ord-9",
                status: "filled",
                updated_at: "2026-09-20T00:00:00.000Z",
                filled_qty: "1",
                filled_avg_price: "101.25",
              },
        ),
      };
    };
    const adapter = createAlpacaExecutionAdapter({
      instruments: ["AAPL"],
      postJson: t.fn,
      statusFetch,
      fillPoll: { timeoutMs: 3000, intervalMs: 10 },
    });
    const fill = await adapter.execute(baseIntent, new AbortController().signal);
    expect(fill.filledQuantity).toBe(1);
    expect(fill.fillPrice).toBe(101.25);
    expect(polls).toBeGreaterThanOrEqual(2);
  });

  it("refuses to report a fill when the state is still unknown at the deadline", async () => {
    stubCredentials(PAPER);
    const t = transport({ id: "ord-10", status: "new", filled_qty: "0" });
    const statusFetch = async () => ({
      status: 200,
      body: JSON.stringify({ id: "ord-10", status: "new", filled_qty: "0" }),
    });
    const adapter = createAlpacaExecutionAdapter({
      instruments: ["AAPL"],
      postJson: t.fn,
      statusFetch,
      fillPoll: { timeoutMs: 60, intervalMs: 10 },
    });
    // The order id must survive the error: the caller needs it to reconcile.
    await expect(adapter.execute(baseIntent, new AbortController().signal)).rejects.toThrow(
      /ord-10.*refusing to report a fill/,
    );
  });

  it("protects a buy with the stop as an oto, not a bracket", async () => {
    // Measured against the venue, not assumed: sending `order_class: "bracket"` with only a
    // `stop_loss` comes back `http 422: bracket orders require take_profit.limit_price`. A
    // take-profit is a price target the rule never declares, so the entry is sent as `oto` —
    // fill it, then place the stop — and nothing is invented to satisfy the venue.
    stubCredentials(PAPER);
    const t = capturingTransport("ord-12");
    const adapter = createAlpacaExecutionAdapter({ instruments: ["AAPL"], postJson: t.fn });
    await adapter.execute({ ...baseIntent, stopPrice: 90 }, new AbortController().signal);
    expect(t.bodies[0]?.order_class).toBe("oto");
    expect(t.bodies[0]?.stop_loss).toEqual({ stop_price: "90" });
    expect(t.bodies[0]?.take_profit).toBeUndefined();

    const blockedPost = vi.fn();
    const blocked = createAlpacaExecutionAdapter({ instruments: ["AAPL"], postJson: blockedPost });
    await expect(
      blocked.execute({ ...baseIntent, stopPrice: 90.001 }, new AbortController().signal),
    ).rejects.toMatchObject({ executionStage: "pre_dispatch" });
    expect(blockedPost).not.toHaveBeenCalled();
  });

  it("refuses Alpaca OTO stops less than one cent below the market, but accepts one cent", async () => {
    for (const [referencePrice, stopPrice] of [
      [1, 0.995],
      [100.005, 100],
    ] as const) {
      const blockedPost = vi.fn();
      const blocked = createAlpacaExecutionAdapter({
        instruments: ["AAPL"],
        postJson: blockedPost,
      });
      await expect(
        blocked.execute({ ...baseIntent, referencePrice, stopPrice }, new AbortController().signal),
      ).rejects.toMatchObject({ executionStage: "pre_dispatch" });
      expect(blockedPost).not.toHaveBeenCalled();
    }

    stubCredentials(PAPER);
    const t = capturingTransport("ord-12-cent");
    const adapter = createAlpacaExecutionAdapter({ instruments: ["AAPL"], postJson: t.fn });
    await adapter.execute(
      { ...baseIntent, referencePrice: 100.01, stopPrice: 100 },
      new AbortController().signal,
    );
    expect(t.bodies[0]?.stop_loss).toEqual({ stop_price: "100" });
  });

  it("sends a sell as a plain order, because a stop below the market would be rejected", async () => {
    stubCredentials(PAPER);
    const t = capturingTransport("ord-13");
    const adapter = createAlpacaExecutionAdapter({ instruments: ["AAPL"], postJson: t.fn });
    // Same stop, selling side: the venue requires a sell's stop_loss ABOVE the market, so a
    // bracket here is a guaranteed 422 — and the exit path is the one that must never fail.
    await adapter.execute(
      { ...baseIntent, side: "sell", stopPrice: 90 },
      new AbortController().signal,
    );
    expect(t.bodies[0]?.order_class).toBeUndefined();
    expect(t.bodies[0]?.stop_loss).toBeUndefined();
    expect(t.bodies[0]?.side).toBe("sell");

    const offGridAuditStop = capturingTransport("ord-13-off-grid-audit");
    const auditStopAdapter = createAlpacaExecutionAdapter({
      instruments: ["AAPL"],
      postJson: offGridAuditStop.fn,
    });
    await auditStopAdapter.execute(
      { ...baseIntent, side: "sell", stopPrice: 90.001 },
      new AbortController().signal,
    );
    expect(offGridAuditStop.bodies[0]).toMatchObject({ side: "sell", qty: "1" });
    expect(offGridAuditStop.bodies[0]?.stop_loss).toBeUndefined();
    expect(offGridAuditStop.bodies[0]?.order_class).toBeUndefined();
  });

  it("reports zero for an order that reaches a terminal unfilled state", async () => {
    stubCredentials(PAPER);
    const t = transport({ id: "ord-11", status: "new", filled_qty: "0" });
    const statusFetch = async () => ({
      status: 200,
      body: JSON.stringify({
        id: "ord-11",
        status: "expired",
        updated_at: "2026-09-20T00:00:00.000Z",
        filled_qty: "0",
      }),
    });
    const adapter = createAlpacaExecutionAdapter({
      instruments: ["AAPL"],
      postJson: t.fn,
      statusFetch,
      fillPoll: { timeoutMs: 3000, intervalMs: 10 },
    });
    const fill = await adapter.execute(baseIntent, new AbortController().signal);
    expect(fill.filledQuantity).toBe(0);
    expect(fill.fillPrice).toBe(0);
  });
});

/**
 * The empty allowlist and a non-finite poll bound.
 *
 * The shared contract declares `instruments` as "Empty accepts nothing" and `admitsInstrument`
 * implements that, but this adapter read an empty list as "any": measured, `instruments: []` placed
 * an order for AAPL while `instruments: ["AAPL"]` refused MSFT. `placeFinanceOrder` masks it by
 * refusing first, and both real callers pass a caller-supplied list straight through.
 *
 * `fillPoll.timeoutMs: NaN` removed the deadline rather than shortening it (`Date.now() >= NaN` is
 * false forever), so the poll loop never reached its "unknown fill state" exit: with a status endpoint
 * that never turns terminal, `timeoutMs: 1` threw the intended error while `NaN` polled past 40
 * requests with no end.
 */
describe("an empty allowlist and a non-finite poll bound", () => {
  it("refuses an empty instrument list rather than reading it as any", async () => {
    stubCredentials(PAPER);
    const t = transport({ id: "ord-20" });
    const adapter = createAlpacaExecutionAdapter({ instruments: [], postJson: t.fn });
    await expect(adapter.execute(baseIntent, new AbortController().signal)).rejects.toThrow(
      /not declared for instrument AAPL/,
    );
    expect(t.calls).toHaveLength(0);
  });

  it("refuses a non-finite poll bound before polling the venue at all", async () => {
    stubCredentials(PAPER);
    const t = transport({ id: "ord-21", status: "new", filled_qty: "0" });
    let polls = 0;
    const statusFetch = async () => {
      polls += 1;
      return {
        status: 200,
        body: JSON.stringify({ id: "ord-21", status: "new", filled_qty: "0" }),
      };
    };
    for (const timeoutMs of [Number.NaN, Number.POSITIVE_INFINITY]) {
      const adapter = createAlpacaExecutionAdapter({
        instruments: ["AAPL"],
        postJson: t.fn,
        fillPoll: { timeoutMs, intervalMs: 1 },
        statusFetch,
      });
      await expect(adapter.execute(baseIntent, new AbortController().signal)).rejects.toThrow(
        /fillPoll requires a finite non-negative/,
      );
    }
    expect(polls).toBe(0);
  });

  it("still polls, and still gives up, with a finite bound", async () => {
    stubCredentials(PAPER);
    const t = transport({ id: "ord-22", status: "new", filled_qty: "0" });
    const adapter = createAlpacaExecutionAdapter({
      instruments: ["AAPL"],
      postJson: t.fn,
      fillPoll: { timeoutMs: 20, intervalMs: 1 },
      statusFetch: async () => ({
        status: 200,
        body: JSON.stringify({ id: "ord-22", status: "new", filled_qty: "0" }),
      }),
    });
    await expect(adapter.execute(baseIntent, new AbortController().signal)).rejects.toThrow(
      /fill state is unknown/,
    );
  });
});

describe("submission identity and terminal fill safety", () => {
  it.each(["SPY", "BTC/USD", "ETH/USD"])(
    "recovers a lost response and duplicate submission for %s with one venue identity",
    async (instrument) => {
      const intent = { ...baseIntent, instrument };
      let stored: Record<string, unknown> | undefined;
      let created = 0;
      const ids: string[] = [];
      const adapter = createAlpacaExecutionAdapter({
        instruments: [instrument],
        postJson: async (_url, init) => {
          const body = JSON.parse(init.body);
          ids.push(body.client_order_id);
          if (!stored) {
            created++;
            stored = {
              ...body,
              id: "venue-one",
              status: "filled",
              filled_qty: body.qty,
              filled_avg_price: "100",
              filled_at: "2026-09-20T00:00:00Z",
            };
            throw new Error("response lost");
          }
          return {
            status: 422,
            body: JSON.stringify({ message: "client_order_id must be unique" }),
          };
        },
        statusFetch: async (url) => {
          expect(url).toContain("orders:by_client_order_id?client_order_id=");
          return { status: 200, body: JSON.stringify(stored) };
        },
      });
      const first = await adapter.execute(intent, new AbortController().signal);
      const second = await adapter.execute(intent, new AbortController().signal);
      expect(created).toBe(1);
      expect(ids[0]).toBe(ids[1]);
      expect(second).toEqual(first);
      expect(first.terminalOrderIdentity).toEqual({ orderId: "venue-one", terminal: true });
    },
  );
  it.each([408, 409, 499])(
    "resolves ambiguous submit status %s through exact client identity without a second POST",
    async (status) => {
      stubCredentials(PAPER);
      let submitted: Record<string, unknown> = {};
      let postCalls = 0;
      let byClientIdCalls = 0;
      const recovered = () => ({
        ...submitted,
        id: "recovered-terminal",
        status: "filled",
        filled_qty: "1",
        filled_avg_price: "100",
        filled_at: "2026-09-20T00:00:00Z",
      });
      const adapter = createAlpacaExecutionAdapter({
        instruments: ["AAPL"],
        fillPoll: { timeoutMs: 100, intervalMs: 0 },
        postJson: async (_url, init) => {
          postCalls += 1;
          submitted = JSON.parse(init.body);
          return { status, body: JSON.stringify({ message: "request outcome ambiguous" }) };
        },
        statusFetch: async (url) => {
          if (url.includes("orders:by_client_order_id")) {
            byClientIdCalls += 1;
            expect(url).toContain(encodeURIComponent(String(submitted.client_order_id)));
            return { status: 200, body: JSON.stringify(recovered()) };
          }
          expect(url).toContain("/v2/orders/recovered-terminal");
          return { status: 200, body: JSON.stringify(recovered()) };
        },
      });
      const fill = await adapter.execute(baseIntent, new AbortController().signal);
      expect(fill.terminalOrderIdentity).toEqual({ orderId: "recovered-terminal", terminal: true });
      expect(fill.filledQuantity).toBe(1);
      expect(postCalls).toBe(1);
      expect(byClientIdCalls).toBe(1);
    },
  );
  it.each([408, 409, 499])(
    "keeps ambiguous submit status %s unresolved when exact client lookup is missing",
    async (status) => {
      stubCredentials(PAPER);
      let submitted: Record<string, unknown> = {};
      let postCalls = 0;
      let lookupCalls = 0;
      const adapter = createAlpacaExecutionAdapter({
        instruments: ["AAPL"],
        postJson: async (_url, init) => {
          postCalls += 1;
          submitted = JSON.parse(init.body);
          return { status, body: JSON.stringify({ message: "request outcome ambiguous" }) };
        },
        statusFetch: async (url) => {
          lookupCalls += 1;
          expect(url).toContain("orders:by_client_order_id");
          expect(url).toContain(encodeURIComponent(String(submitted.client_order_id)));
          return { status: 404, body: JSON.stringify({ message: "not found" }) };
        },
      });
      await expect(
        adapter.execute(baseIntent, new AbortController().signal),
      ).rejects.toBeInstanceOf(AlpacaOrderUncertainError);
      expect(postCalls).toBe(1);
      expect(lookupCalls).toBe(1);
    },
  );
  it("does not reconcile a conflicting intent against an old client order", async () => {
    const adapter = createAlpacaExecutionAdapter({
      instruments: ["AAPL"],
      postJson: async () => {
        throw new Error("lost");
      },
      statusFetch: async () => ({
        status: 200,
        body: JSON.stringify({
          id: "other",
          client_order_id: "wrong",
          symbol: "AAPL",
          side: "buy",
          qty: "1",
          type: "market",
        }),
      }),
    });
    await expect(adapter.execute(baseIntent, new AbortController().signal)).rejects.toBeInstanceOf(
      AlpacaOrderUncertainError,
    );
  });
  it.each(["filled", "canceled"])(
    "waits through partial fills until %s and keeps venue event time",
    async (status) => {
      let calls = 0;
      const adapter = createAlpacaExecutionAdapter({
        instruments: ["AAPL"],
        postJson: transport({ id: "partial" }).fn,
        fillPoll: { timeoutMs: 500, intervalMs: 0 },
        statusFetch: async () => ({
          status: 200,
          body: JSON.stringify(
            ++calls === 1
              ? {
                  id: "partial",
                  status: "partially_filled",
                  filled_qty: "0.25",
                  filled_avg_price: "100",
                }
              : {
                  id: "partial",
                  status,
                  filled_qty: status === "filled" ? "1" : "0.25",
                  filled_avg_price: "101",
                  updated_at: "2026-09-20T01:00:00Z",
                },
          ),
        }),
      });
      const result = await adapter.execute(baseIntent, new AbortController().signal);
      expect(calls).toBe(2);
      expect(result.filledQuantity).toBe(status === "filled" ? 1 : 0.25);
      expect(result.filledAt).toBe("2026-09-20T01:00:00.000Z");
    },
  );
  it("invalid poll settings never submit an order", async () => {
    const postJson = vi.fn(transport({ id: "never" }).fn);
    const adapter = createAlpacaExecutionAdapter({
      instruments: ["AAPL"],
      postJson,
      fillPoll: { timeoutMs: NaN },
    });
    await expect(adapter.execute(baseIntent, new AbortController().signal)).rejects.toThrow(
      "finite",
    );
    expect(postJson).not.toHaveBeenCalled();
  });
  it("bounds an uncooperative status read and preserves submitted identity", async () => {
    const adapter = createAlpacaExecutionAdapter({
      instruments: ["AAPL"],
      postJson: transport({ id: "hanging" }).fn,
      fillPoll: { timeoutMs: 20, intervalMs: 0 },
      statusFetch: () => new Promise(() => {}),
    });
    await expect(adapter.execute(baseIntent, new AbortController().signal)).rejects.toMatchObject({
      code: "alpaca_order_uncertain",
      orderId: "hanging",
      clientOrderId: expect.stringMatching(/^lcx-/),
    });
  });
  it("pre-cancelled execution sends no order", async () => {
    const postJson = vi.fn(transport({ id: "never" }).fn);
    const adapter = createAlpacaExecutionAdapter({ instruments: ["AAPL"], postJson });
    await expect(
      adapter.execute(baseIntent, AbortSignal.abort(new Error("cancelled"))),
    ).rejects.toThrow("cancelled");
    expect(postJson).not.toHaveBeenCalled();
  });
});

it.each(["BTC/USD", "ETH/USD"])(
  "uses crypto GTC and refuses unsupported protection/TIF for %s",
  async (instrument) => {
    const postJson = vi.fn<NonNullable<AlpacaExecutionAdapterOptions["postJson"]>>(
      async (_url, init) => {
        expect(JSON.parse(init.body).time_in_force).toBe("gtc");
        return {
          status: 200,
          body: JSON.stringify({ id: "crypto", status: "new", filled_qty: "0" }),
        };
      },
    );
    const intent = { ...baseIntent, instrument };
    await createAlpacaExecutionAdapter({ instruments: [instrument], postJson }).execute(
      intent,
      new AbortController().signal,
    );
    expect(postJson).toHaveBeenCalledTimes(1);
    postJson.mockClear();
    for (const timeInForce of ["day", "fok"] as const) {
      await expect(
        createAlpacaExecutionAdapter({ instruments: [instrument], postJson, timeInForce }).execute(
          intent,
          new AbortController().signal,
        ),
      ).rejects.toThrow("gtc or ioc");
    }
    await expect(
      createAlpacaExecutionAdapter({ instruments: [instrument], postJson }).execute(
        { ...intent, stopPrice: 90 },
        new AbortController().signal,
      ),
    ).rejects.toThrow("refusing unprotected entry");
    expect(postJson).not.toHaveBeenCalled();
  },
);

it.each(["BTC/USD", "ETH/USD"])(
  "submits an explicit GTC stop-limit protection after a confirmed crypto fill for %s",
  async (instrument) => {
    stubCredentials(PAPER);
    const bodies: Record<string, unknown>[] = [];
    const postJson = vi.fn<NonNullable<AlpacaExecutionAdapterOptions["postJson"]>>(
      async (_url, init) => {
        const body = JSON.parse(init.body) as Record<string, unknown>;
        bodies.push(body);
        return body.type === "stop_limit"
          ? {
              status: 200,
              body: JSON.stringify({
                ...body,
                id: "crypto-protection",
                status: "new",
              }),
            }
          : {
              status: 200,
              body: JSON.stringify({ id: "crypto-entry", status: "accepted", filled_qty: "0" }),
            };
      },
    );
    const statusFetch = async (url: string) => {
      expect(url).toContain("/v2/orders/crypto-entry");
      return {
        status: 200,
        body: JSON.stringify({
          id: "crypto-entry",
          status: "filled",
          filled_qty: "1",
          filled_avg_price: "100",
          filled_at: "2026-09-20T00:00:00.000Z",
        }),
      };
    };
    const fill = await createAlpacaExecutionAdapter({
      instruments: [instrument],
      postJson,
      statusFetch,
      fillPoll: { timeoutMs: 100, intervalMs: 0 },
    }).execute(
      {
        ...baseIntent,
        instrument,
        stopPrice: 90,
        protectionLimitPrice: 89,
      },
      new AbortController().signal,
    );

    expect(postJson).toHaveBeenCalledTimes(2);
    expect(bodies[0]).toMatchObject({
      symbol: instrument,
      side: "buy",
      type: "market",
      time_in_force: "gtc",
    });
    expect(bodies[0]?.order_class).toBeUndefined();
    expect(bodies[1]).toMatchObject({
      symbol: instrument,
      qty: "1",
      side: "sell",
      type: "stop_limit",
      time_in_force: "gtc",
      stop_price: "90",
      limit_price: "89",
    });
    expect(fill.protectionOrder).toMatchObject({
      orderId: "crypto-protection",
      orderType: "stop_limit",
      quantity: 1,
      stopPrice: 90,
      limitPrice: 89,
      status: "new",
      venueRef: "alpaca:paper:crypto-protection",
    });
  },
);

async function protectedCryptoFixture(instrument = "BTC/USD") {
  stubCredentials(PAPER);
  const intent = { ...baseIntent, instrument, stopPrice: 90, protectionLimitPrice: 89 };
  const orders = new Map<string, Record<string, unknown>>();
  const postJson = vi.fn<NonNullable<AlpacaExecutionAdapterOptions["postJson"]>>(
    async (_url, init) => {
      const body = JSON.parse(init.body) as Record<string, unknown>;
      if (orders.has(String(body.client_order_id))) {
        return { status: 422, body: JSON.stringify({ message: "client_order_id must be unique" }) };
      }
      const entry = body.side === "buy";
      const order = {
        ...body,
        id: entry ? "crypto-entry" : "crypto-stop",
        order_class: "simple",
        status: entry ? "filled" : "new",
        filled_qty: entry ? "1" : "0",
        filled_avg_price: entry ? "100" : null,
        filled_at: entry ? "2026-09-20T00:00:00Z" : null,
        updated_at: "2026-09-20T00:00:00Z",
      };
      orders.set(String(body.client_order_id), order);
      return { status: 200, body: JSON.stringify(order) };
    },
  );
  const read = vi.fn<NonNullable<AlpacaExecutionAdapterOptions["statusFetch"]>>(async (url) => {
    const parsed = new URL(url);
    if (parsed.pathname === "/v2/account") {
      return { status: 200, body: JSON.stringify({ id: "account" }) };
    }
    const order =
      parsed.pathname === "/v2/orders:by_client_order_id"
        ? orders.get(parsed.searchParams.get("client_order_id")!)
        : [...orders.values()].find((order) => parsed.pathname.endsWith("/" + order.id));
    return { status: order ? 200 : 404, body: JSON.stringify(order ?? {}) };
  });
  const adapter = () =>
    createAlpacaExecutionAdapter({
      instruments: [instrument],
      postJson,
      statusFetch: read,
      fillPoll: { timeoutMs: 1000, intervalMs: 0 },
    });
  const reconcile = () =>
    readAlpacaPaperTerminalOrder({
      accountId: "account",
      intent,
      credentials: { keyId: PAPER, secret: SECRET },
      read,
      signal: AbortSignal.timeout(1000),
    });
  return { intent, orders, postJson, read, adapter, reconcile };
}

it.each(["BTC/USD", "ETH/USD"])(
  "rechecks a protected crypto fill read-only and preserves both original venue identities: %s",
  async (instrument) => {
    const f = await protectedCryptoFixture(instrument);
    const filled = await f.adapter().execute(f.intent, AbortSignal.timeout(1000));
    f.postJson.mockClear();
    f.read.mockClear();
    const recovered = await f.reconcile();
    expect(recovered).toEqual(filled);
    expect((await f.reconcile())?.protectionOrder?.orderId).toBe("crypto-stop");
    expect(f.postJson).not.toHaveBeenCalled();
    expect(f.read.mock.calls.map(([url]) => new URL(url).pathname)).toEqual([
      "/v2/account",
      "/v2/orders:by_client_order_id",
      "/v2/orders:by_client_order_id",
      "/v2/account",
      "/v2/orders:by_client_order_id",
      "/v2/orders:by_client_order_id",
    ]);
  },
);

it.each(["entry", "protection"])(
  "recovers a protected crypto %s POST response without another entry or protection order",
  async (lost) => {
    const f = await protectedCryptoFixture();
    const original = f.postJson.getMockImplementation()!;
    f.postJson.mockImplementation(async (url, init) => {
      const body = JSON.parse(init.body) as Record<string, unknown>;
      const response = await original(url, init);
      if ((lost === "entry") === (body.side === "buy")) {
        throw new Error("lost response");
      }
      return response;
    });
    const fill = await f.adapter().execute(f.intent, AbortSignal.timeout(1000));
    expect(fill.protectionOrder?.orderId).toBe("crypto-stop");
    expect(f.orders.size).toBe(2);
    expect(f.postJson).toHaveBeenCalledTimes(2);
    const posts = f.postJson.mock.calls.length;
    expect(await f.reconcile()).toEqual(fill);
    expect(f.postJson).toHaveBeenCalledTimes(posts);
  },
);

it.each([
  { client_order_id: "another-protection" },
  { symbol: "ETHUSD" },
  { side: "buy" },
  { qty: "2" },
  { type: "stop" },
  { time_in_force: "day" },
  { stop_price: "91" },
  { limit_price: "88" },
  { id: "crypto-entry" },
  { order_class: "oto" },
  { status: "pending_new" },
  { status: "unknown" },
  { status: "canceled" },
  { status: "expired" },
  { status: "rejected" },
  { filled_qty: undefined },
  { filled_qty: "NaN" },
  { status: "filled", filled_qty: "0" },
  { status: "filled", filled_qty: "2" },
  { status: "filled", filled_qty: "1", filled_avg_price: null },
])(
  "keeps crypto protection drift or uncertain state unresolved with zero writes: %j",
  async (drift) => {
    const f = await protectedCryptoFixture();
    await f.adapter().execute(f.intent, AbortSignal.timeout(1000));
    const stop = [...f.orders.values()].find((order) => order.id === "crypto-stop")!;
    Object.assign(stop, drift);
    f.postJson.mockClear();
    await expect(f.reconcile()).rejects.toMatchObject({ code: "alpaca_protection_uncertain" });
    expect(f.postJson).not.toHaveBeenCalled();
  },
);

it("does not repost a missing crypto protection and rejects account and entry identity drift", async () => {
  const f = await protectedCryptoFixture();
  await f.adapter().execute(f.intent, AbortSignal.timeout(1000));
  f.postJson.mockClear();
  const stopKey = [...f.orders.entries()].find(([, order]) => order.id === "crypto-stop")![0];
  f.orders.delete(stopKey);
  await expect(f.reconcile()).rejects.toMatchObject({ code: "alpaca_protection_uncertain" });
  expect(f.postJson).not.toHaveBeenCalled();
  const original = f.read.getMockImplementation()!;
  f.read.mockImplementation((url, init) =>
    url.endsWith("/account")
      ? Promise.resolve({ status: 200, body: JSON.stringify({ id: "other-account" }) })
      : original(url, init),
  );
  await expect(f.reconcile()).rejects.toThrow("account mismatch");
  f.read.mockImplementation(original);
  const entry = [...f.orders.values()].find((order) => order.id === "crypto-entry")!;
  entry.client_order_id = "different-intent";
  await expect(f.reconcile()).rejects.toThrow("does not match authorized intent");
  expect(f.postJson).not.toHaveBeenCalled();
});

it.each([
  { symbol: "ETH/USD" },
  { side: "sell" },
  { qty: "2" },
  { type: "limit" },
  { time_in_force: "day" },
  { order_class: "oto" },
  { order_class: undefined },
])(
  "refuses a mismatched protected crypto entry before looking up or writing a stop: %j",
  async (drift) => {
    const f = await protectedCryptoFixture();
    await f.adapter().execute(f.intent, AbortSignal.timeout(1000));
    Object.assign([...f.orders.values()].find((order) => order.id === "crypto-entry")!, drift);
    f.postJson.mockClear();
    f.read.mockClear();
    await expect(f.reconcile()).rejects.toThrow("does not match authorized intent");
    expect(f.read).toHaveBeenCalledTimes(2);
    expect(f.postJson).not.toHaveBeenCalled();
  },
);

it("normalizes broker crypto symbols through the existing canonical owner without widening stock OTO", async () => {
  const f = await protectedCryptoFixture();
  await f.adapter().execute(f.intent, AbortSignal.timeout(1000));
  for (const order of f.orders.values()) {
    order.symbol = "BTCUSD";
  }
  f.postJson.mockClear();
  expect((await f.reconcile())?.protectionOrder?.orderId).toBe("crypto-stop");
  const stock = { ...f.intent, instrument: "AAPL" };
  await expect(
    readAlpacaPaperTerminalOrder({
      accountId: "account",
      intent: stock,
      credentials: { keyId: PAPER, secret: SECRET },
      read: async (url) =>
        url.endsWith("/account")
          ? { status: 200, body: JSON.stringify({ id: "account" }) }
          : {
              status: 200,
              body: JSON.stringify({
                ...[...f.orders.values()].find((order) => order.id === "crypto-entry"),
                symbol: "AAPL",
                order_class: "simple",
                legs: [{ stop_price: "90" }],
              }),
            },
      signal: AbortSignal.timeout(1000),
    }),
  ).rejects.toThrow("does not match authorized intent");
  expect(f.postJson).not.toHaveBeenCalled();
});

it("reuses both original crypto orders after adapter recreation", async () => {
  const f = await protectedCryptoFixture();
  const first = await f.adapter().execute(f.intent, AbortSignal.timeout(1000));
  const restarted = await f.adapter().execute(f.intent, AbortSignal.timeout(1000));
  expect(restarted).toEqual(first);
  expect(f.orders.size).toBe(2);
  expect(f.postJson.mock.calls.map(([, init]) => JSON.parse(init.body).client_order_id)).toEqual([
    ...f.orders.keys(),
    ...f.orders.keys(),
  ]);
});

it("keeps an unavailable crypto protection read unresolved without a new POST", async () => {
  const f = await protectedCryptoFixture();
  await f.adapter().execute(f.intent, AbortSignal.timeout(1000));
  const original = f.read.getMockImplementation()!;
  const stopKey = [...f.orders.entries()].find(([, order]) => order.id === "crypto-stop")![0];
  f.read.mockImplementation((url, init) =>
    url.includes(encodeURIComponent(stopKey))
      ? Promise.resolve({ status: 503, body: "{}" })
      : original(url, init),
  );
  f.postJson.mockClear();
  await expect(f.reconcile()).rejects.toMatchObject({ code: "alpaca_protection_uncertain" });
  expect(f.postJson).not.toHaveBeenCalled();
});

it.each(["new", "partially_filled", "filled"])(
  "retains the observed crypto protection status without inventing or reposting an exit: %s",
  async (status) => {
    const f = await protectedCryptoFixture();
    await f.adapter().execute(f.intent, AbortSignal.timeout(1000));
    const stop = [...f.orders.values()].find((order) => order.id === "crypto-stop")!;
    Object.assign(stop, {
      status,
      filled_qty: status === "new" ? "0" : status === "filled" ? "1" : "0.25",
      filled_avg_price: status === "new" ? null : "89",
      filled_at: "2026-09-20T00:00:01Z",
    });
    f.postJson.mockClear();
    const recovered = await f.reconcile();
    expect(recovered?.filledQuantity).toBe(1);
    expect(recovered?.protectionOrder).toMatchObject({
      orderId: "crypto-stop",
      quantity: 1,
      status,
    });
    expect(f.postJson).not.toHaveBeenCalled();
  },
);

it.each([0, 0.4])(
  "recovers the actual terminal crypto entry fill of %s with protection only for positive fills",
  async (quantity) => {
    const f = await protectedCryptoFixture();
    await f.adapter().execute(f.intent, AbortSignal.timeout(1000));
    const entry = [...f.orders.values()].find((order) => order.id === "crypto-entry")!;
    Object.assign(entry, {
      status: "canceled",
      filled_qty: String(quantity),
      filled_avg_price: quantity ? "100" : null,
    });
    const stopKey = [...f.orders.entries()].find(([, order]) => order.id === "crypto-stop")![0];
    if (quantity) {
      f.orders.get(stopKey)!.qty = String(quantity);
    } else {
      f.orders.delete(stopKey);
    }
    f.postJson.mockClear();
    f.read.mockClear();
    const recovered = await f.reconcile();
    expect(recovered?.filledQuantity).toBe(quantity);
    expect(recovered?.protectionOrder?.quantity).toBe(quantity || undefined);
    expect(f.read).toHaveBeenCalledTimes(quantity ? 3 : 2);
    expect(f.postJson).not.toHaveBeenCalled();
  },
);

it.each(["BTC/USD", "ETH/USD"])(
  "refuses a crypto protected entry without an explicit protection limit for %s",
  async (instrument) => {
    stubCredentials(PAPER);
    const postJson = vi.fn<NonNullable<AlpacaExecutionAdapterOptions["postJson"]>>(async () => ({
      status: 200,
      body: JSON.stringify({ id: "must-not-submit", status: "new", filled_qty: "0" }),
    }));
    await expect(
      createAlpacaExecutionAdapter({ instruments: [instrument], postJson }).execute(
        { ...baseIntent, instrument, stopPrice: 90 },
        new AbortController().signal,
      ),
    ).rejects.toThrow("explicit stop-limit protection limitPrice");
    expect(postJson).not.toHaveBeenCalled();
  },
);

it("refuses a crypto protected entry when the caller disables fill polling", async () => {
  stubCredentials(PAPER);
  const postJson = vi.fn<NonNullable<AlpacaExecutionAdapterOptions["postJson"]>>(async () => ({
    status: 200,
    body: JSON.stringify({ id: "must-not-submit", status: "new", filled_qty: "0" }),
  }));
  await expect(
    createAlpacaExecutionAdapter({ instruments: ["BTC/USD"], postJson }).execute(
      { ...baseIntent, instrument: "BTC/USD", stopPrice: 90, protectionLimitPrice: 89 },
      new AbortController().signal,
    ),
  ).rejects.toThrow("requires confirmed fill polling");
  expect(postJson).not.toHaveBeenCalled();
});

it.each([null, "", " ", false, undefined, "broken", {}])(
  "rejects malformed terminal quantity %s as uncertain",
  async (filled_qty) => {
    for (const status of ["canceled", "expired", "rejected"]) {
      const adapter = createAlpacaExecutionAdapter({
        instruments: ["AAPL"],
        postJson: transport({
          id: "bad-fill",
          status,
          filled_qty,
          updated_at: "2026-09-20T00:00:00Z",
        }).fn,
      });
      await expect(
        adapter.execute(baseIntent, new AbortController().signal),
      ).rejects.toBeInstanceOf(AlpacaOrderUncertainError);
    }
  },
);

it.each([undefined, "other-order"])(
  "rejects terminal polling without the submitted identity: %s",
  async (id) => {
    const adapter = createAlpacaExecutionAdapter({
      instruments: ["AAPL"],
      postJson: transport({ id: "original" }).fn,
      fillPoll: { timeoutMs: 1000, intervalMs: 0 },
      statusFetch: async () => ({
        status: 200,
        body: JSON.stringify({
          id,
          status: "filled",
          filled_qty: "1",
          filled_avg_price: "100",
          filled_at: "2026-09-20T00:00:00Z",
        }),
      }),
    });
    await expect(adapter.execute(baseIntent, new AbortController().signal)).rejects.toBeInstanceOf(
      AlpacaOrderUncertainError,
    );
  },
);
it.each(["filled", "new", "missing", "wrong-account", "wrong-symbol"])(
  "restart reconciliation is GET-only and account-bound: %s",
  async (scenario) => {
    let submitted: Record<string, unknown> = {};
    const adapter = createAlpacaExecutionAdapter({
      instruments: ["AAPL"],
      postJson: async (_url, init) => {
        submitted = JSON.parse(init.body);
        return {
          status: 200,
          body: JSON.stringify({ id: "original", status: "new", filled_qty: "0" }),
        };
      },
    });
    await adapter.execute(baseIntent, new AbortController().signal);
    const urls: string[] = [];
    const pending = readAlpacaPaperTerminalOrder({
      accountId: "account",
      intent: baseIntent,
      credentials: { keyId: PAPER, secret: SECRET },
      signal: new AbortController().signal,
      read: async (url) => {
        urls.push(url);
        if (url.endsWith("/account")) {
          return {
            status: 200,
            body: JSON.stringify({ id: scenario === "wrong-account" ? "other" : "account" }),
          };
        }
        expect(url).toContain(encodeURIComponent(String(submitted.client_order_id)));
        return {
          status: scenario === "missing" ? 404 : 200,
          body: JSON.stringify({
            ...submitted,
            id: "original",
            symbol: scenario === "wrong-symbol" ? "MSFT" : "AAPL",
            status: scenario === "new" ? "new" : "filled",
            filled_qty: "1",
            filled_avg_price: "100",
            filled_at: "2026-09-20T00:00:00Z",
          }),
        };
      },
    });
    if (scenario.startsWith("wrong")) {
      await expect(pending).rejects.toThrow();
    } else if (scenario === "filled") {
      expect((await pending)?.terminalOrderIdentity?.orderId).toBe("original");
    } else {
      expect(await pending).toBeUndefined();
    }
    expect(urls.every((url) => url.startsWith("https://paper-api.alpaca.markets/"))).toBe(true);
    if (scenario === "wrong-account") {
      expect(urls).toHaveLength(1);
    }
  },
);
it("restores a remaining stop idempotently after a lost response", async () => {
  const { restoreAlpacaPaperProtection } = await import("./finance-alpaca-execution-adapter.js");
  let stored: Record<string, unknown> | undefined;
  let posts = 0;
  const options = {
    intent: { ...baseIntent, side: "sell" as const },
    quantity: 1,
    stopPrice: 90,
    headers: {},
    signal: AbortSignal.timeout(1000),
    read: async () => ({ status: stored ? 200 : 404, body: JSON.stringify(stored ?? {}) }),
    postJson: async (_url: string, init: { body: string }) => {
      posts++;
      stored = { ...JSON.parse(init.body), id: "remaining-stop", status: "new", filled_qty: "0" };
      throw new Error("response lost");
    },
  };
  await restoreAlpacaPaperProtection(options);
  await restoreAlpacaPaperProtection(options);
  expect(posts).toBe(1);
  expect(stored?.qty).toBe("1");
});
it("bounds pending protection queries and resumes by the same order identity without posting", async () => {
  const { restoreAlpacaPaperProtection } = await import("./finance-alpaca-execution-adapter.js");
  const controller = new AbortController();
  let status = "accepted";
  const read = vi.fn(async (url: string) => ({
    status: 200,
    body: JSON.stringify({
      id: "pending-stop",
      client_order_id: new URL(url).searchParams.get("client_order_id"),
      symbol: baseIntent.instrument,
      side: "sell",
      type: "stop",
      time_in_force: "gtc",
      qty: "1",
      stop_price: "90",
      filled_qty: "0",
      status,
    }),
  }));
  const postJson = vi.fn(async () => ({ status: 200, body: "{}" }));
  const options = {
    intent: { ...baseIntent, side: "sell" as const },
    quantity: 1,
    stopPrice: 90,
    headers: {},
    signal: AbortSignal.any([controller.signal, AbortSignal.timeout(12000)]),
    read,
    postJson,
  };
  try {
    const pending = restoreAlpacaPaperProtection(options).then(
      () => undefined,
      (error: unknown) => error,
    );
    expect(await pending).toMatchObject({
      message: "remaining protection awaiting working confirmation",
    });
    expect(read).toHaveBeenCalledTimes(9);
    expect(postJson).not.toHaveBeenCalled();
    status = "new";
    await restoreAlpacaPaperProtection(options);
    expect(read).toHaveBeenCalledTimes(10);
    expect(new Set(read.mock.calls.map(([url]) => url)).size).toBe(1);
    expect(postJson).not.toHaveBeenCalled();
  } finally {
    controller.abort();
  }
}, 15000);
it("waits for a matching pending-new protection to become working without posting", async () => {
  const { restoreAlpacaPaperProtection } = await import("./finance-alpaca-execution-adapter.js");
  let reads = 0;
  const postJson = vi.fn(async () => ({ status: 200, body: "{}" }));
  await restoreAlpacaPaperProtection({
    intent: { ...baseIntent, side: "sell" },
    quantity: 1,
    stopPrice: 90,
    headers: {},
    signal: AbortSignal.timeout(1000),
    read: async (url) => ({
      status: 200,
      body: JSON.stringify({
        id: "transitioning-stop",
        client_order_id: new URL(url).searchParams.get("client_order_id"),
        symbol: baseIntent.instrument,
        side: "sell",
        type: "stop",
        time_in_force: "gtc",
        qty: "1",
        stop_price: "90",
        filled_qty: "0",
        status: ++reads === 1 ? "pending_new" : "new",
      }),
    }),
    postJson,
  });
  expect(reads).toBe(2);
  expect(postJson).not.toHaveBeenCalled();
});
it("rejects a mismatched pending protection before polling", async () => {
  const { restoreAlpacaPaperProtection } = await import("./finance-alpaca-execution-adapter.js");
  const read = vi.fn(async () => ({
    status: 200,
    body: JSON.stringify({ id: "wrong-stop", status: "accepted", symbol: "WRONG" }),
  }));
  const postJson = vi.fn(async () => ({ status: 200, body: "{}" }));
  await expect(
    restoreAlpacaPaperProtection({
      intent: { ...baseIntent, side: "sell" },
      quantity: 1,
      stopPrice: 90,
      headers: {},
      signal: AbortSignal.timeout(1000),
      read,
      postJson,
    }),
  ).rejects.toThrow("remaining protection identity or state mismatch");
  expect(read).toHaveBeenCalledOnce();
  expect(postJson).not.toHaveBeenCalled();
});
it("restores stop-limit type and price idempotently after a lost response", async () => {
  const { restoreAlpacaPaperProtection } = await import("./finance-alpaca-execution-adapter.js");
  let stored: Record<string, unknown> | undefined;
  let posted: Record<string, unknown> | undefined;
  let posts = 0;
  const options = {
    intent: { ...baseIntent, instrument: "BTC/USD", side: "sell" as const },
    quantity: 0.5,
    stopPrice: 90,
    orderType: "stop_limit" as const,
    limitPrice: 89,
    headers: {},
    signal: AbortSignal.timeout(1000),
    read: async () => ({ status: stored ? 200 : 404, body: JSON.stringify(stored ?? {}) }),
    postJson: async (_url: string, init: { body: string }) => {
      posts++;
      posted = JSON.parse(init.body) as Record<string, unknown>;
      stored = { ...posted, id: "remaining-limit", status: "new", filled_qty: "0" };
      throw new Error("response lost");
    },
  };
  await restoreAlpacaPaperProtection(options);
  await restoreAlpacaPaperProtection(options);
  expect(posts).toBe(1);
  expect(posted).toMatchObject({
    symbol: "BTC/USD",
    side: "sell",
    type: "stop_limit",
    qty: "0.5",
    stop_price: "90",
    limit_price: "89",
  });
  expect(stored?.id).toBe("remaining-limit");
});
it("rejects a stop-limit lost-response lookup with a different limit price", async () => {
  const { restoreAlpacaPaperProtection } = await import("./finance-alpaca-execution-adapter.js");
  let stored: Record<string, unknown> | undefined;
  const options = {
    intent: { ...baseIntent, instrument: "BTC/USD", side: "sell" as const },
    quantity: 0.5,
    stopPrice: 90,
    orderType: "stop_limit" as const,
    limitPrice: 89,
    headers: {},
    signal: AbortSignal.timeout(1000),
    read: async () => ({ status: stored ? 200 : 404, body: JSON.stringify(stored ?? {}) }),
    postJson: async (_url: string, init: { body: string }) => {
      stored = {
        ...JSON.parse(init.body),
        id: "wrong-limit",
        limit_price: "88",
        status: "new",
        filled_qty: "0",
      };
      throw new Error("response lost");
    },
  };
  await expect(restoreAlpacaPaperProtection(options)).rejects.toThrow(
    "remaining protection identity or state mismatch",
  );
});
it.each([
  { orderType: "stop_limit" as const },
  { orderType: "stop_limit" as const, limitPrice: 0 },
  { orderType: "stop_limit" as const, limitPrice: Number.NaN },
  { orderType: "stop_limit" as const, limitPrice: 91 },
  { orderType: "stop" as const, limitPrice: 89 },
])("refuses invalid protection restoration intent: %j", async (protection) => {
  const { restoreAlpacaPaperProtection } = await import("./finance-alpaca-execution-adapter.js");
  const postJson = vi.fn(async () => ({ status: 200, body: "{}" }));
  await expect(
    restoreAlpacaPaperProtection({
      intent: { ...baseIntent, side: "sell" },
      quantity: 1,
      stopPrice: 90,
      headers: {},
      signal: AbortSignal.timeout(1000),
      read: async () => ({ status: 404, body: "{}" }),
      postJson,
      ...protection,
    }),
  ).rejects.toThrow("invalid protective order restoration intent");
  expect(postJson).not.toHaveBeenCalled();
});
it.each([
  {
    label: "legacy stop",
    instrument: "AAPL",
    assetType: "spot_equity" as const,
    orderType: "stop" as const,
    limitPrice: undefined,
    readPositionDelayMs: 0,
    fillTimeoutMs: 1000,
    quoteLeaseMs: 60000,
    expiresBeforeSell: false,
  },
  {
    label: "BTC/USD stop-limit",
    instrument: "BTC/USD",
    assetType: "spot_crypto" as const,
    orderType: "stop_limit" as const,
    limitPrice: 89,
    readPositionDelayMs: 0,
    fillTimeoutMs: 1000,
    quoteLeaseMs: 60000,
    expiresBeforeSell: false,
  },
  {
    label: "slow position verification after canceled stop",
    instrument: "AAPL",
    assetType: "spot_equity" as const,
    orderType: "stop" as const,
    limitPrice: undefined,
    readPositionDelayMs: 150,
    fillTimeoutMs: 100,
    quoteLeaseMs: 60000,
    expiresBeforeSell: false,
  },
  {
    label: "quote expires during canceled-stop verification",
    instrument: "AAPL",
    assetType: "spot_equity" as const,
    orderType: "stop" as const,
    limitPrice: undefined,
    readPositionDelayMs: 150,
    fillTimeoutMs: 100,
    quoteLeaseMs: 100,
    expiresBeforeSell: true,
  },
])(
  "coordinates a protected partial exit through Alpaca ($label)",
  async ({
    instrument,
    assetType,
    orderType,
    limitPrice,
    readPositionDelayMs,
    fillTimeoutMs,
    quoteLeaseMs,
    expiresBeforeSell,
  }) => {
    const now = new Date().toISOString(),
      expires = new Date(Date.now() + 60000).toISOString(),
      quoteExpires = new Date(Date.now() + quoteLeaseMs).toISOString();
    let canceled = false,
      position = 2;
    const sent: Record<string, unknown>[] = [];
    const adapter = createAlpacaExecutionAdapter({
      instruments: [instrument],
      fillPoll: { timeoutMs: fillTimeoutMs, intervalMs: 0 },
      cancelOrder: async (url) => {
        expect(url).toContain("/orders/old-stop");
        canceled = true;
        return { status: 204, body: "" };
      },
      postJson: async (_url, init) => {
        const body = JSON.parse(init.body) as Record<string, unknown>;
        sent.push(body);
        if (body.type === "market") {
          position = 1;
          return {
            status: 200,
            body: JSON.stringify({ id: "sale", status: "new", filled_qty: "0" }),
          };
        }
        return {
          status: 200,
          body: JSON.stringify({ ...body, id: "remaining", status: "new", filled_qty: "0" }),
        };
      },
      statusFetch: async (url) => {
        if (url.endsWith("/account")) {
          return { status: 200, body: JSON.stringify({ id: "account" }) };
        }
        if (url.includes("/positions/")) {
          if (position === 2 && readPositionDelayMs) {
            await new Promise((resolve) => setTimeout(resolve, readPositionDelayMs));
          }
          return {
            status: 200,
            body: JSON.stringify({ symbol: instrument, side: "long", qty: String(position) }),
          };
        }
        if (url.includes("by_client_order_id")) {
          return { status: 404, body: "{}" };
        }
        if (url.endsWith("/old-stop")) {
          return {
            status: 200,
            body: JSON.stringify({
              id: "old-stop",
              symbol: instrument,
              qty: "2",
              filled_qty: "0",
              stop_price: "90",
              type: orderType,
              ...(limitPrice === undefined ? {} : { limit_price: String(limitPrice) }),
              side: "sell",
              time_in_force: "gtc",
              status: canceled ? "canceled" : "new",
            }),
          };
        }
        return {
          status: 200,
          body: JSON.stringify({
            id: "sale",
            status: "filled",
            filled_qty: "1",
            filled_avg_price: "100",
            filled_at: now,
          }),
        };
      },
    });
    const pending = adapter.execute(
      { ...baseIntent, instrument, side: "sell" },
      AbortSignal.timeout(1000),
      {
        accountId: "account",
        adapterId: "alpaca-venue",
        venue: "alpaca:paper",
        instrument,
        snapshotId: "snapshot",
        source: "fixture",
        observedAt: now,
        expiresAt: expires,
        positionQuantity: 2,
        reservedSellQuantity: 2,
        protectiveOrders: [
          {
            id: "old-stop",
            quantity: 2,
            stopPrice: 90,
            orderType,
            ...(limitPrice === undefined ? {} : { limitPrice }),
          },
        ],
        openOrderIds: [],
        unresolvedOrderIds: [],
        instrumentEvidence: {
          source: "fixture",
          observedAt: now,
          assetType,
          fullyPaid: true,
          marginEnabled: false,
          hedged: false,
        },
        account: {
          status: "ACTIVE",
          tradingBlocked: false,
          equity: 1000,
          availableCash: 800,
          peakEquity: 1000,
          currency: "USD",
          grossExposure: 200,
        },
        quote: {
          source: "fixture",
          price: 100,
          observedAt: now,
          expiresAt: quoteExpires,
          currency: "USD",
        },
      },
    );
    if (expiresBeforeSell) {
      await expect(pending).rejects.toBeInstanceOf(AlpacaOrderRejectedError);
      expect(sent.map((body) => [body.type, body.qty])).toEqual([[orderType, "2"]]);
      expect(position).toBe(2);
      return;
    }
    const fill = await pending;
    expect(fill.filledQuantity).toBe(1);
    expect(sent.map((body) => [body.type, body.qty])).toEqual([
      ["market", "1"],
      [orderType, "1"],
    ]);
    if (orderType === "stop_limit") {
      expect(sent[1]).toMatchObject({ symbol: "BTC/USD", stop_price: "90", limit_price: "89" });
    }
    expect(canceled).toBe(true);
  },
);

it("checks the credential account against controller facts before sending a normal order", async () => {
  const postJson = vi.fn(async () => ({ status: 200, body: "{}" }));
  const statusFetch = vi.fn(async () => ({
    status: 200,
    body: JSON.stringify({ id: "wrong-account" }),
  }));
  const adapter = createAlpacaExecutionAdapter({ instruments: ["AAPL"], postJson, statusFetch });
  const at = new Date().toISOString();
  const expiresAt = new Date(Date.now() + 60000).toISOString();
  await expect(
    adapter.execute(baseIntent, AbortSignal.timeout(1000), {
      accountId: "authorized-account",
      adapterId: "alpaca-venue",
      venue: "alpaca:paper",
      instrument: "AAPL",
      instrumentEvidence: {
        source: "fixture",
        observedAt: at,
        assetType: "spot_equity",
        fullyPaid: true,
        marginEnabled: false,
        hedged: false,
      },
      snapshotId: "fixture",
      source: "fixture",
      observedAt: at,
      expiresAt,
      positionQuantity: 0,
      openOrderIds: [],
      unresolvedOrderIds: [],
      account: {
        status: "ACTIVE",
        tradingBlocked: false,
        equity: 1000,
        availableCash: 1000,
        peakEquity: 1000,
        currency: "USD",
        grossExposure: 0,
      },
      quote: { source: "fixture", price: 100, observedAt: at, expiresAt, currency: "USD" },
    }),
  ).rejects.toThrow("execution account differs");
  expect(postJson).not.toHaveBeenCalled();
  expect(statusFetch).toHaveBeenCalledOnce();
});

it.each([{ qty: true }, { stop_price: true }, { filled_qty: false }])(
  "refuses malformed numeric fields in a protection restoration response: %j",
  async (patch) => {
    const { restoreAlpacaPaperProtection } = await import("./finance-alpaca-execution-adapter.js");
    await expect(
      restoreAlpacaPaperProtection({
        intent: { ...baseIntent, side: "sell" },
        quantity: 1,
        stopPrice: 1,
        orderType: "stop_limit",
        limitPrice: 1,
        headers: {},
        signal: AbortSignal.timeout(1000),
        read: async () => ({ status: 404, body: "{}" }),
        postJson: async (_url, init) => ({
          status: 200,
          body: JSON.stringify({
            ...JSON.parse(init.body),
            id: "restored",
            status: "new",
            filled_qty: "0",
            ...patch,
          }),
        }),
      }),
    ).rejects.toThrow("remaining protection identity or state mismatch");
  },
);

it("bounds noncooperative write cancellation and preserves unknown cleanup without retrying", async () => {
  vi.useFakeTimers();
  try {
    const postJson = vi.fn(() => new Promise<{ status: number; body: string }>(() => {}));
    const statusFetch = vi.fn();
    const adapter = createAlpacaExecutionAdapter({ instruments: ["AAPL"], postJson, statusFetch });
    const caller = new AbortController();
    const pending = adapter.execute(baseIntent, caller.signal);
    let settled = false;
    const check = expect(pending).rejects.toMatchObject({
      code: "alpaca_order_uncertain",
      cause: { cleanupStatus: "unconfirmed" },
    });
    void pending.catch(() => {
      settled = true;
    });
    await vi.advanceTimersByTimeAsync(0);
    caller.abort();
    await vi.advanceTimersByTimeAsync(1599);
    expect(settled).toBe(false);
    await vi.advanceTimersByTimeAsync(1);
    await check;
    expect(settled).toBe(true);
    expect(postJson).toHaveBeenCalledOnce();
    expect(statusFetch).not.toHaveBeenCalled();
  } finally {
    vi.useRealTimers();
  }
});

it("recovers a partial short cover against the broker's signed short quantity", async () => {
  const intent: FinanceExecutionIntent = {
    intentId: "short-cover-recovery",
    instrument: "GLD",
    side: "buy",
    positionEffect: "close",
    orderType: "market",
    quantity: 68,
    referencePrice: 380,
    referencePriceAt: "2026-10-28T17:44:00.000Z",
    runAuthorizationId: "test-run",
    rationale: "synthetic short cover",
  };
  const clientId = clientOrderIdentity("paper", intent);
  const protectionClientId = `${clientId}-protect`;
  const read = vi.fn(async (url: string) => {
    const parsed = new URL(url);
    if (parsed.pathname === "/v2/account") {
      return { status: 200, body: JSON.stringify({ id: "account" }) };
    }
    if (parsed.pathname === "/v2/orders:by_client_order_id") {
      if (parsed.searchParams.get("client_order_id") === protectionClientId) {
        return {
          status: 200,
          body: JSON.stringify({
            id: "restored-cover-stop",
            client_order_id: protectionClientId,
            symbol: "GLD",
            side: "buy",
            type: "stop",
            time_in_force: "gtc",
            status: "new",
            qty: "132",
            filled_qty: "0",
            stop_price: "400",
            limit_price: null,
          }),
        };
      }
      return {
        status: 200,
        body: JSON.stringify({
          id: "cover-order",
          client_order_id: clientId,
          symbol: "GLD",
          side: "buy",
          qty: "68",
          type: "market",
          time_in_force: "gtc",
          status: "filled",
          filled_qty: "68",
          filled_avg_price: "380",
          filled_at: "2026-10-28T17:44:05.000Z",
        }),
      };
    }
    if (parsed.pathname === "/v2/orders/cover-stop") {
      return {
        status: 200,
        body: JSON.stringify({
          id: "cover-stop",
          symbol: "GLD",
          side: "buy",
          type: "stop",
          time_in_force: "gtc",
          status: "canceled",
          qty: "200",
          filled_qty: "0",
          stop_price: "400",
        }),
      };
    }
    if (parsed.pathname === "/v2/positions/GLD") {
      // The broker reports a short with side "short" and a negative quantity.
      return { status: 200, body: JSON.stringify({ symbol: "GLD", side: "short", qty: "-132" }) };
    }
    if (parsed.pathname === "/v2/orders" && parsed.searchParams.get("status") === "open") {
      return { status: 200, body: "[]" };
    }
    return { status: 404, body: "{}" };
  });
  const postJson = vi.fn(async () => ({ status: 500, body: "{}" }));
  const fill = await recoverAlpacaPaperProtectedReduction({
    accountId: "account",
    intent,
    positionQuantity: 200,
    protections: [{ id: "cover-stop", quantity: 200, stopPrice: 400 }],
    credentials: { keyId: PAPER, secret: SECRET },
    read,
    signal: AbortSignal.timeout(2000),
    allowProtectionRestore: true,
    postJson,
  });
  expect(fill).toMatchObject({ filledQuantity: 68, fillPrice: 380 });
  expect(postJson).not.toHaveBeenCalled();
  expect(read.mock.calls.map(([url]) => new URL(url).pathname)).toEqual([
    "/v2/account",
    "/v2/orders:by_client_order_id",
    "/v2/orders/cover-stop",
    "/v2/positions/GLD",
    "/v2/orders",
    "/v2/orders:by_client_order_id",
    "/v2/positions/GLD",
  ]);
});
