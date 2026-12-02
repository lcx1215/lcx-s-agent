import fs from "node:fs/promises";
import os from "node:os";
import path from "node:path";
import { afterAll, describe, expect, it } from "vitest";
import {
  appendFinanceBars,
  closeFinanceBarLedger,
  type FinanceBarAppendInput,
} from "./finance-bar-ledger.js";
import {
  buildFinanceMarketRegimeBrief,
  FINANCE_MARKET_REGIME_BRIEF_FILENAME,
  readFinanceMarketRegimeBriefLatest,
  writeFinanceMarketRegimeBrief,
} from "./finance-market-regime-brief.js";

const AS_OF = "2026-11-03T01:00:00Z";
const OBSERVED = "2026-11-02T21:10:00Z";
const directories: string[] = [];

type OhlcvInput = Extract<FinanceBarAppendInput, { derivation: "ohlcv" }>;

async function storeDirectory(): Promise<string> {
  const directory = await fs.mkdtemp(path.join(os.tmpdir(), "finance-market-brief-"));
  directories.push(directory);
  return directory;
}

/** Ascending weekday session dates ending on `endDate`. */
function weekdayDates(count: number, endDate: string): string[] {
  const dates: string[] = [];
  let cursor = Date.parse(`${endDate}T00:00:00.000Z`);
  while (dates.length < count) {
    const day = new Date(cursor).getUTCDay();
    if (day !== 0 && day !== 6) {
      dates.unshift(new Date(cursor).toISOString().slice(0, 10));
    }
    cursor -= 86_400_000;
  }
  return dates;
}

/** A trending series with a small oscillation so returns vary and volatility is measurable. */
function closes(start: number, end: number, count: number): number[] {
  return Array.from({ length: count }, (_, index) => {
    const trend = start + ((end - start) * index) / (count - 1);
    return Math.round((trend + Math.sin(index * 0.7) * 0.8) * 100) / 100;
  });
}

function input(
  instrument: string,
  dates: readonly string[],
  values: readonly number[],
): OhlcvInput {
  return {
    instrument,
    derivation: "ohlcv",
    provenance: { origin: "brief-test" },
    observedAt: OBSERVED,
    bars: dates.map((date, index) => {
      const close = values[index];
      return {
        date,
        open: close - 0.2,
        high: close + 0.5,
        low: close - 0.5,
        close,
      };
    }),
  };
}

afterAll(async () => {
  for (const directory of directories) {
    closeFinanceBarLedger(directory);
  }
  await Promise.all(
    directories.map((directory) => fs.rm(directory, { recursive: true, force: true })),
  );
});

describe("finance market regime brief", () => {
  it("reads trend, breadth and data gaps from the append-only ledger", async () => {
    const directory = await storeDirectory();
    const spyDates = weekdayDates(260, "2026-11-02");
    const qqqDates = weekdayDates(260, "2026-11-02");
    const staleDates = weekdayDates(210, "2026-10-30");
    await appendFinanceBars(directory, input("SPY", spyDates, closes(100, 230, 260)));
    await appendFinanceBars(directory, input("QQQ", qqqDates, closes(400, 270, 260)));
    await appendFinanceBars(directory, input("TLT", staleDates, closes(100, 95, 210)));

    const brief = await buildFinanceMarketRegimeBrief({ directory, asOf: AS_OF });
    const spy = brief.instruments.find((entry) => entry.instrument === "SPY");
    const qqq = brief.instruments.find((entry) => entry.instrument === "QQQ");

    expect(brief.schemaVersion).toBe("lcx_finance_market_regime_brief_v1");
    expect(brief.executionAuthority).toBe("none");
    expect(brief.boundary).toBe("deterministic_close_only_market_analysis_no_execution_authority");
    expect(spy?.observations).toBe(260);
    expect(spy?.ma200DistancePct).toBeGreaterThan(0);
    expect(spy?.return12m).not.toBeNull();
    expect(qqq?.ma200DistancePct).toBeLessThan(0);
    // Only the two current, long-enough series form the breadth cross-section; the stale one does
    // not silently re-enter it.
    expect(brief.breadth.asOfDate).toBe("2026-11-02");
    expect(brief.breadth.instruments).toBe(2);
    expect(brief.breadth.aboveMa200).toBe(1);
    expect(brief.breadth.aboveMa200Pct).toBe(0.5);
    expect(brief.dataQuality.requested).toBe(8);
    expect(brief.dataQuality.available).toBe(3);
    expect([...brief.dataQuality.missing]).toEqual(["DBC", "GLD", "HYG", "IWM", "UUP"]);
    expect(brief.dataQuality.stale).toEqual([{ instrument: "TLT", lastDate: "2026-10-30" }]);
    expect(brief.text).toContain("no execution authority");
    expect(brief.text).toContain("above200=1/2");
  });

  it("keeps divergent observations visible without duplicating a session", async () => {
    const directory = await storeDirectory();
    const dates = weekdayDates(260, "2026-11-02");
    await appendFinanceBars(directory, input("SPY", dates, closes(100, 230, 260)));
    await appendFinanceBars(directory, {
      ...input("SPY", ["2026-11-02"], [231.5]),
      provenance: { origin: "brief-test-second-source" },
      observedAt: "2026-11-02T21:20:00Z",
    });

    const brief = await buildFinanceMarketRegimeBrief({
      directory,
      asOf: AS_OF,
      instruments: ["SPY"],
    });
    const spy = brief.instruments[0];
    expect(spy.observations).toBe(260);
    expect(spy.lastClose).toBe(231.5);
    expect(spy.role).toBe("core");
    expect(brief.dataQuality.divergentDates).toBe(1);
    expect(brief.dataQuality.requested).toBe(1);
  });

  it("writes and reads the latest brief, and rejects a missing or foreign file", async () => {
    const directory = await storeDirectory();
    await appendFinanceBars(
      directory,
      input("SPY", weekdayDates(260, "2026-11-02"), closes(100, 230, 260)),
    );
    const brief = await buildFinanceMarketRegimeBrief({
      directory,
      asOf: AS_OF,
      instruments: ["SPY"],
    });
    const filePath = await writeFinanceMarketRegimeBrief(directory, brief);
    expect(path.basename(filePath)).toBe(FINANCE_MARKET_REGIME_BRIEF_FILENAME);
    await expect(readFinanceMarketRegimeBriefLatest(directory)).resolves.toMatchObject({
      asOf: AS_OF,
      executionAuthority: "none",
    });

    await fs.writeFile(filePath, `${JSON.stringify({ schemaVersion: "other" })}\n`);
    await expect(readFinanceMarketRegimeBriefLatest(directory)).resolves.toBeNull();
    await expect(readFinanceMarketRegimeBriefLatest(await storeDirectory())).resolves.toBeNull();
  });
});
