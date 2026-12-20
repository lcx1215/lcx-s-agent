import { beforeEach, describe, expect, it, vi } from "vitest";
import { AlpacaIntradayBarsUnavailableError } from "./finance-alpaca-intraday.js";
import { TwelveDataIntradayBarsUnavailableError } from "./finance-twelvedata-intraday.js";

const mocks = vi.hoisted(() => ({
  alpaca: vi.fn(),
  twelve: vi.fn(),
  moomoo: vi.fn(),
}));

vi.mock("./finance-alpaca-intraday.js", async (importOriginal) => {
  const actual = await importOriginal<typeof import("./finance-alpaca-intraday.js")>();
  return { ...actual, syncAlpacaIntradayBars: (...args: unknown[]) => mocks.alpaca(...args) };
});
vi.mock("./finance-twelvedata-intraday.js", async (importOriginal) => {
  const actual = await importOriginal<typeof import("./finance-twelvedata-intraday.js")>();
  return { ...actual, syncTwelveDataIntradayBars: (...args: unknown[]) => mocks.twelve(...args) };
});
vi.mock("./finance-moomoo-intraday.js", async (importOriginal) => {
  const actual = await importOriginal<typeof import("./finance-moomoo-intraday.js")>();
  return { ...actual, syncMoomooIntradayBars: (...args: unknown[]) => mocks.moomoo(...args) };
});

import { syncIntradayBarsWithFallback } from "./finance-intraday-bar-sync.js";

const options = {
  directory: "/tmp/intraday-bar-sync-test",
  instrument: "SPY",
  start: "2026-12-18T15:00:00.000Z",
  end: "2026-12-18T15:30:00.000Z",
  intervalSeconds: 300 as const,
  feed: "iex" as const,
};

const base = {
  instrument: "SPY",
  intervalSeconds: 300 as const,
  start: options.start,
  end: options.end,
  observedAt: "2026-12-18T15:30:00.000Z",
  barsReceived: 0,
  closedBarsAccepted: 0,
};

describe("intraday bar source order", () => {
  beforeEach(() => {
    mocks.alpaca.mockReset();
    mocks.twelve.mockReset();
    mocks.moomoo.mockReset();
  });

  it("uses Alpaca first, without calling Twelve Data or the venue", async () => {
    mocks.alpaca.mockResolvedValue({ closedBarsAccepted: 6 });
    const result = await syncIntradayBarsWithFallback(options);
    expect(result).toMatchObject({ closedBarsAccepted: 6 });
    expect(mocks.alpaca).toHaveBeenCalledOnce();
    expect(mocks.twelve).not.toHaveBeenCalled();
    expect(mocks.moomoo).not.toHaveBeenCalled();
  });

  it("falls back to Twelve Data when Alpaca has no closed bars", async () => {
    mocks.alpaca.mockRejectedValue(
      new AlpacaIntradayBarsUnavailableError({
        ...base,
        feed: "iex",
        pages: 1,
        unclosedBarsSkipped: 0,
      }),
    );
    mocks.twelve.mockResolvedValue({ closedBarsAccepted: 5 });
    const result = await syncIntradayBarsWithFallback(options);
    expect(result).toMatchObject({ closedBarsAccepted: 5 });
    expect(mocks.twelve).toHaveBeenCalledOnce();
    expect(mocks.moomoo).not.toHaveBeenCalled();
  });

  it("calls the venue only after both HTTPS sources refuse", async () => {
    mocks.alpaca.mockRejectedValue(
      new AlpacaIntradayBarsUnavailableError({
        ...base,
        feed: "iex",
        pages: 1,
        unclosedBarsSkipped: 0,
      }),
    );
    mocks.twelve.mockRejectedValue(new TwelveDataIntradayBarsUnavailableError(base));
    mocks.moomoo.mockResolvedValue({ closedBarsAccepted: 4 });
    const result = await syncIntradayBarsWithFallback(options);
    expect(result).toMatchObject({ closedBarsAccepted: 4 });
    expect(mocks.moomoo).toHaveBeenCalledOnce();
  });

  it("does not mask a non-graceful Alpaca failure as a data outage", async () => {
    mocks.alpaca.mockRejectedValue(new Error("Alpaca intraday bars returned HTTP 401"));
    await expect(syncIntradayBarsWithFallback(options)).rejects.toThrow("HTTP 401");
    expect(mocks.twelve).not.toHaveBeenCalled();
    expect(mocks.moomoo).not.toHaveBeenCalled();
  });
});

it("routes a transient Alpaca HTTP stop through the fallback chain", async () => {
  const { AlpacaIntradayTransportError } = await import("./finance-alpaca-intraday.js");
  mocks.alpaca.mockRejectedValue(
    new AlpacaIntradayTransportError(
      { ...base, feed: "iex", pages: 1, unclosedBarsSkipped: 0 },
      "http_429",
    ),
  );
  mocks.twelve.mockResolvedValue({ closedBarsAccepted: 3 });
  const result = await syncIntradayBarsWithFallback(options);
  expect(result).toMatchObject({ closedBarsAccepted: 3 });
  expect(mocks.twelve).toHaveBeenCalledOnce();
  expect(mocks.moomoo).not.toHaveBeenCalled();
});
