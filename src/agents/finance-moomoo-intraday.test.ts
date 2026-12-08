import fs from "node:fs/promises";
import os from "node:os";
import path from "node:path";
import { afterEach, describe, expect, it, vi } from "vitest";
import { readFinanceIntradayLedger } from "./finance-intraday-ledger.js";
import type { MoomooKlines } from "./finance-moomoo-bridge.js";
import {
  MoomooIntradayBarsUnavailableError,
  syncMoomooIntradayBars,
} from "./finance-moomoo-intraday.js";

const temporary: string[] = [];
afterEach(async () => {
  await Promise.all(
    temporary.splice(0).map((item) => fs.rm(item, { recursive: true, force: true })),
  );
});

async function tempDir(): Promise<string> {
  const dir = await fs.mkdtemp(path.join(os.tmpdir(), "moomoo-intraday-"));
  temporary.push(dir);
  return dir;
}

function klines(bars: MoomooKlines["bars"]): MoomooKlines {
  return { instrument: "US.SPY", intervalSeconds: 300, bars };
}

const closedBar = {
  startAt: "2026-12-04T14:35:00.000Z",
  open: 100,
  high: 101,
  low: 99,
  close: 100.5,
  volume: 1000,
};

describe("syncMoomooIntradayBars", () => {
  it("writes moomoo bars into the intraday ledger the monitor reads", async () => {
    const directory = await tempDir();
    const getKlines = vi.fn(async () => klines([closedBar]));
    const result = await syncMoomooIntradayBars({
      directory,
      instrument: "SPY",
      start: "2026-12-04",
      end: "2026-12-05",
      intervalSeconds: 300,
      feed: "iex",
      now: () => new Date("2026-12-08T12:00:00.000Z"),
      client: { getKlines, close: vi.fn() } as never,
    });

    expect(getKlines).toHaveBeenCalledWith(
      "SPY",
      "2026-12-04",
      "2026-12-05",
      300,
      expect.any(AbortSignal),
    );
    expect(result.closedBarsAccepted).toBe(1);
    expect(result.boundary).toBe("read_only_market_data_then_local_ledger_write");
    const read = await readFinanceIntradayLedger(directory, { instrument: "SPY", feed: "iex" });
    expect(read.bars).toHaveLength(1);
    expect(read.bars[0]).toMatchObject({ startAt: closedBar.startAt, close: 100.5 });
  });

  it("skips a bar whose interval has not closed and refuses to decide from it", async () => {
    const directory = await tempDir();
    // Bar starts 11:58Z and ends 12:03Z; observation is 12:00Z => still open.
    const openBar = { ...closedBar, startAt: "2026-12-04T11:58:00.000Z" };
    await expect(
      syncMoomooIntradayBars({
        directory,
        instrument: "SPY",
        start: "2026-12-04",
        end: "2026-12-05",
        intervalSeconds: 300,
        feed: "iex",
        now: () => new Date("2026-12-04T12:00:00.000Z"),
        client: { getKlines: async () => klines([openBar]), close: vi.fn() } as never,
      }),
    ).rejects.toBeInstanceOf(MoomooIntradayBarsUnavailableError);
  });

  it("never closes an injected client it does not own", async () => {
    const directory = await tempDir();
    const close = vi.fn();
    await syncMoomooIntradayBars({
      directory,
      instrument: "SPY",
      start: "2026-12-04",
      end: "2026-12-05",
      intervalSeconds: 300,
      feed: "iex",
      now: () => new Date("2026-12-08T12:00:00.000Z"),
      client: { getKlines: async () => klines([closedBar]), close } as never,
    });
    expect(close).not.toHaveBeenCalled();
  });
});
