import { expect, it, vi } from "vitest";
import { createBinancePublicEodHistoryCollectionAdapter } from "./finance-free-market-collection-adapters.js";
const from = Date.parse("2026-04-01T00:00:00Z");
const request = {
  instrument: "BTCUSDT",
  assetClass: "crypto",
  collection: "eod_history" as const,
  fromDate: "2026-04-01",
  toDate: "2026-04-01",
  asOf: "2026-04-02T00:00:00Z",
  limit: 200,
};
it("maps completed UTC bars and rejects malformed or unfinished data", async () => {
  const row = [from, "100", "120", "90", "110", "42", from + 86_400_000 - 1];
  const fetchImpl = vi.fn(async () => ({
    ok: true,
    status: 200,
    text: async () => JSON.stringify([row]),
  }));
  const adapter = createBinancePublicEodHistoryCollectionAdapter({ fetchImpl });
  expect((await adapter.collect(request, new AbortController().signal))[0].data).toMatchObject({
    date: "2026-04-01",
    close: 110,
  });
  expect(fetchImpl.mock.calls).toHaveLength(1);
  row[4] = "999";
  await expect(adapter.collect(request, new AbortController().signal)).rejects.toThrow(
    "invalid completed OHLCV bar",
  );
  await expect(
    adapter.collect({ ...request, asOf: "2026-04-01T12:00:00Z" }, new AbortController().signal),
  ).rejects.toThrow("completed days");
});

it("maps the world digest's BTC/USD instrument to the Binance spot symbol", async () => {
  // The digest declares crypto topics as BTC/USD and ETH/USD; the adapter used to reject
  // that form as "invalid spot symbol" (redacted to source_error upstream), so both
  // crypto topics failed every day. They must resolve to the venue's BTCUSDT pair.
  const row = [from, "100", "120", "90", "110", "42", from + 86_400_000 - 1];
  let requested: URL | undefined;
  const adapter = createBinancePublicEodHistoryCollectionAdapter({
    fetchImpl: async (url) => {
      requested = new URL(String(url));
      return { ok: true, status: 200, text: async () => JSON.stringify([row]) };
    },
  });
  const records = await adapter.collect(
    { ...request, instrument: "BTC/USD" },
    new AbortController().signal,
  );
  expect(requested?.searchParams.get("symbol")).toBe("BTCUSDT");
  expect(records[0]?.data).toMatchObject({ date: "2026-04-01", close: 110 });
});

it("preserves already-formed Binance symbols instead of appending USDT", async () => {
  // Review finding (PR 123): the normalizer treats any non-USD(T) quote as part of the
  // base, so a raw ETHBTC or BTCUSDC request became ETHBTCUSDT / BTCUSDCUSDT and failed.
  const row = [from, "100", "120", "90", "110", "42", from + 86_400_000 - 1];
  for (const raw of ["ETHBTC", "BTCUSDC"]) {
    const urls: URL[] = [];
    const adapter = createBinancePublicEodHistoryCollectionAdapter({
      fetchImpl: async (url) => {
        urls.push(new URL(String(url)));
        return { ok: true, status: 200, text: async () => JSON.stringify([row]) };
      },
    });
    await adapter.collect({ ...request, instrument: raw }, new AbortController().signal);
    expect(urls[0]?.searchParams.get("symbol")).toBe(raw);
  }
});
