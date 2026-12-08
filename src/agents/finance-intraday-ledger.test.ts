import fs from "node:fs/promises";
import os from "node:os";
import path from "node:path";
import { afterEach, describe, expect, it, vi } from "vitest";
import { requireNodeSqlite } from "../memory/sqlite.js";
import { caseflowFingerprint } from "./finance-caseflow.js";
import {
  appendFinanceIntradayBars,
  readFinanceIntradayLedger,
  type FinanceIntradayAppendInput,
} from "./finance-intraday-ledger.js";
import { financeIntradayLedgerPath } from "./finance-state-dir.js";

const temporary: string[] = [];

async function directory(): Promise<string> {
  const value = await fs.mkdtemp(path.join(os.tmpdir(), "finance-intraday-"));
  temporary.push(value);
  return value;
}

afterEach(async () => {
  await Promise.all(
    temporary.splice(0).map((item) => fs.rm(item, { recursive: true, force: true })),
  );
});

function input(close = 101): FinanceIntradayAppendInput {
  return {
    instrument: "SPY",
    intervalSeconds: 300,
    observedAt: "2026-01-05T14:40:00.000Z",
    provenance: { origin: "fixture", feed: "test" },
    bars: [
      {
        startAt: "2026-01-05T14:30:00.000Z",
        open: 100,
        high: Math.max(102, close),
        low: 99,
        close,
        volume: 1000,
      },
    ],
  };
}

describe("finance intraday ledger", () => {
  it("returns an empty ledger only when the database is absent", async () => {
    expect(await readFinanceIntradayLedger(await directory())).toEqual({
      bars: [],
      recordCount: 0,
      headRef: null,
    });
  });

  it.each(["EACCES", "EIO", "ENOTDIR"])("propagates database stat failure %s", async (code) => {
    const root = await directory();
    const error = Object.assign(new Error(`stat failed: ${code}`), { code });
    const stat = vi.spyOn(fs, "stat").mockRejectedValueOnce(error);
    try {
      await expect(readFinanceIntradayLedger(root)).rejects.toBe(error);
    } finally {
      stat.mockRestore();
    }
  });

  it("appends, reads, and idempotently skips an exact replay", async () => {
    const root = await directory();
    const first = await appendFinanceIntradayBars(root, input());
    const second = await appendFinanceIntradayBars(root, input());
    const ledger = await readFinanceIntradayLedger(root, { instrument: "SPY" });
    expect(first.appended).toBe(true);
    expect(second).toMatchObject({ appended: false, repeatsSkipped: 1, recordCount: 1 });
    expect(ledger.bars).toHaveLength(1);
    expect(ledger.bars[0]?.endAt).toBe("2026-01-05T14:35:00.000Z");
  });

  it("refuses a conflicting value for the same instrument interval", async () => {
    const root = await directory();
    await appendFinanceIntradayBars(root, input());
    await expect(appendFinanceIntradayBars(root, input(103))).rejects.toThrow(
      /conflicting intraday bar/,
    );
  });

  it("refuses bars before close and future observations", async () => {
    const root = await directory();
    await expect(
      appendFinanceIntradayBars(root, { ...input(), observedAt: "2026-01-05T14:32:00.000Z" }),
    ).rejects.toThrow(/before it closed/);
    await expect(
      appendFinanceIntradayBars(root, { ...input(), observedAt: "2099-01-05T14:40:00.000Z" }),
    ).rejects.toThrow(/future/);
  });

  it("applies record observation time to point-in-time reads", async () => {
    const root = await directory();
    await appendFinanceIntradayBars(root, input());
    expect(
      (await readFinanceIntradayLedger(root, { asOf: "2026-01-05T14:39:00.000Z" })).bars,
    ).toHaveLength(0);
    expect(
      (await readFinanceIntradayLedger(root, { asOf: "2026-01-05T14:40:00.000Z" })).bars,
    ).toHaveLength(1);
  });
});

it("reuses byte proofs while decoding only selected intraday records", async () => {
  const root = await directory();
  await appendFinanceIntradayBars(root, input());
  await appendFinanceIntradayBars(root, { ...input(), instrument: "QQQ" });
  const all = await readFinanceIntradayLedger(root);
  // A host IPC shim may call JSON.parse for its own transport while the read
  // runs. Count only parses made from the ledger's `decode` frame; counting
  // every JSON.parse in the process turns a cache hit into a false failure.
  const originalParse = JSON.parse;
  let ledgerDecodeCount = 0;
  const parse = vi
    .spyOn(JSON, "parse")
    .mockImplementation((...args: Parameters<typeof JSON.parse>) => {
      const stack = new Error().stack ?? "";
      if (stack.includes("finance-intraday-ledger") && stack.includes("decode")) {
        ledgerDecodeCount += 1;
      }
      return originalParse.apply(JSON, args);
    });
  try {
    const selected = await readFinanceIntradayLedger(root, { instrument: "SPY" });
    expect(selected).toEqual({ ...all, bars: all.bars.filter((bar) => bar.instrument === "SPY") });
    expect(ledgerDecodeCount).toBe(1);
  } finally {
    parse.mockRestore();
  }
});

it.each(["body", "ref", "previousRef"] as const)(
  "still rejects changed omitted intraday records after warming proofs: %s",
  async (change) => {
    const root = await directory();
    await appendFinanceIntradayBars(root, input());
    await appendFinanceIntradayBars(root, { ...input(), instrument: "QQQ" });
    await readFinanceIntradayLedger(root);
    const { DatabaseSync } = requireNodeSqlite();
    const db = new DatabaseSync(financeIntradayLedgerPath(root));
    try {
      const row = db.prepare("SELECT body FROM finance_intraday_records WHERE sequence=2").get();
      if (typeof row?.body !== "string") {
        throw new Error("missing fixture");
      }
      const raw = JSON.parse(row.body);
      if (change === "previousRef") {
        raw.previousRef = null;
      } else if (change === "body") {
        raw.body.bars[0].close = 999;
      }
      db.prepare("UPDATE finance_intraday_records SET body=?,ref=? WHERE sequence=2").run(
        JSON.stringify(raw),
        change === "previousRef" ? caseflowFingerprint(raw) : "0".repeat(64),
      );
    } finally {
      db.close();
    }
    await expect(readFinanceIntradayLedger(root, { instrument: "SPY" })).rejects.toThrow(
      /intraday record (integrity|chain) mismatch/u,
    );
    await expect(appendFinanceIntradayBars(root, input())).rejects.toThrow(
      /intraday record (integrity|chain) mismatch/u,
    );
  },
);

it("does not cache returned bars and preserves scoped head and cutoff", async () => {
  const root = await directory();
  await appendFinanceIntradayBars(root, input());
  await appendFinanceIntradayBars(root, { ...input(), instrument: "QQQ" });
  const first = await readFinanceIntradayLedger(root, { instrument: "SPY" });
  first.bars[0].close = 999;
  const again = await readFinanceIntradayLedger(root, { instrument: "SPY", feed: "test" });
  expect(again.bars[0].close).toBe(101);
  expect(again.recordCount).toBe(2);
  expect(again.headRef).toBe(first.headRef);
  expect(
    await readFinanceIntradayLedger(root, { instrument: "SPY", asOf: "2026-01-05T14:39:00Z" }),
  ).toEqual({ ...again, bars: [] });
  expect(await readFinanceIntradayLedger(root, { instrument: "SPY", feed: "other" })).toEqual({
    ...again,
    bars: [],
  });
});

it("preserves full append numbering and deduplication after a scoped proof read", async () => {
  const root = await directory();
  await appendFinanceIntradayBars(root, input());
  const tail = await appendFinanceIntradayBars(root, { ...input(), instrument: "QQQ" });
  await readFinanceIntradayLedger(root, { instrument: "SPY" });
  expect(await appendFinanceIntradayBars(root, input())).toMatchObject({
    appended: false,
    recordCount: 2,
    headRef: tail.headRef,
  });
  const next = await appendFinanceIntradayBars(root, { ...input(), instrument: "TLT" });
  const ledger = await readFinanceIntradayLedger(root);
  expect(next.appended).toBe(true);
  expect(ledger.recordCount).toBe(3);
  expect(ledger.headRef).toBe(next.headRef);
  expect(ledger.bars.map((bar) => bar.instrument)).toEqual(["QQQ", "SPY", "TLT"]);
  await expect(appendFinanceIntradayBars(root, input(103))).rejects.toThrow(
    /conflicting intraday bar/u,
  );
});

function nativeRevisionInput(): FinanceIntradayAppendInput {
  return {
    ...input(),
    instrument: "HWM",
    observedAt: "2026-10-14T14:40:00.640Z",
    provenance: {
      origin: "Alpaca Market Data API",
      sourceUrlOrArtifact: "https://data.alpaca.markets/v2/stocks/{symbol}/bars",
      feed: "iex",
    },
    revisionPolicy: "alpaca_same_feed_cumulative_v1",
    bars: [
      {
        startAt: "2026-10-14T14:35:00.000Z",
        open: 219.71,
        high: 219.71,
        low: 219.39,
        close: 219.39,
        volume: 1049,
      },
    ],
  };
}
it("retains HWM native cumulative revisions and returns only the version visible at the cutoff", async () => {
  const root = await directory();
  const original = nativeRevisionInput();
  const first = await appendFinanceIntradayBars(root, original);
  const revised = {
    ...original,
    observedAt: "2026-10-14T14:43:00.000Z",
    bars: [{ ...original.bars[0], close: 219.595, volume: 1162 }],
  };
  await appendFinanceIntradayBars(root, revised);
  expect(
    (
      await readFinanceIntradayLedger(root, {
        instrument: "HWM",
        feed: "iex",
        asOf: "2026-10-14T14:41:00.000Z",
      })
    ).bars,
  ).toMatchObject([{ close: 219.39, volume: 1049 }]);
  expect(
    (await readFinanceIntradayLedger(root, { instrument: "HWM", feed: "iex" })).bars,
  ).toMatchObject([{ close: 219.595, volume: 1162 }]);
  expect(
    (await readFinanceIntradayLedger(root, { instrument: "HWM", feed: "iex" })).bars,
  ).toHaveLength(1);
  expect(await appendFinanceIntradayBars(root, revised)).toMatchObject({
    appended: false,
    repeatsSkipped: 1,
    recordCount: 2,
  });
  const db = new (requireNodeSqlite().DatabaseSync)(financeIntradayLedgerPath(root));
  try {
    const rows = db.prepare("SELECT body FROM finance_intraday_records ORDER BY sequence").all();
    const body = JSON.parse(String(rows[1].body));
    expect(body.body.revisions[0].previousRecordRef).toBe(first.headRef);
    body.body.revisions[0].previousBarHash = "0".repeat(64);
    db.prepare("UPDATE finance_intraday_records SET body=?, ref=? WHERE sequence=2").run(
      JSON.stringify(body),
      caseflowFingerprint(body),
    );
    await expect(readFinanceIntradayLedger(root, { instrument: "HWM" })).rejects.toThrow(
      "revision integrity mismatch",
    );
  } finally {
    db.close();
  }
});
it.each([
  "foreign_feed",
  "foreign_source",
  "backdated",
  "volume_decrease",
  "price_only",
  "no_policy",
  "shrunk_range",
])("blocks unsupported native revision %s", async (kind) => {
  const root = await directory();
  const original = nativeRevisionInput();
  await appendFinanceIntradayBars(root, original);
  const next: FinanceIntradayAppendInput = {
    ...original,
    observedAt: "2026-10-14T14:43:00.000Z",
    provenance: { ...original.provenance },
    bars: [{ ...original.bars[0], close: 219.595, volume: 1162 }],
  };
  if (kind === "foreign_feed") {
    next.provenance.feed = "sip";
  }
  if (kind === "foreign_source") {
    next.provenance.origin = "other";
  }
  if (kind === "backdated") {
    next.observedAt = original.observedAt;
  }
  if (kind === "volume_decrease") {
    next.bars[0].volume = 1000;
  }
  if (kind === "price_only") {
    next.bars[0].volume = 1049;
  }
  if (kind === "no_policy") {
    delete next.revisionPolicy;
  }
  if (kind === "shrunk_range") {
    next.bars[0].low = 219.5;
  }
  await expect(appendFinanceIntradayBars(root, next)).rejects.toThrow(/conflicting intraday bar/);
  expect((await readFinanceIntradayLedger(root)).bars[0]?.close).toBe(219.39);
});

it("keeps the recorded series and reports the keys under conflictPolicy skip", async () => {
  // 2026-12-08: after the provider switch, moomoo re-read bars Alpaca had already filed and
  // every tick for SPY/GLD/CAT died on `conflicting intraday bar for …`, so the intraday lane
  // could not evaluate a series it already held — it sat at zero the whole session.
  const root = await directory();
  const original = nativeRevisionInput();
  await appendFinanceIntradayBars(root, original);
  const refetched: FinanceIntradayAppendInput = {
    ...original,
    observedAt: "2026-10-14T14:43:00.000Z",
    provenance: {
      origin: "moomoo OpenD market data",
      sourceUrlOrArtifact: "moomoo://OpenD",
      feed: "iex",
    },
    revisionPolicy: undefined,
    conflictPolicy: "skip",
    bars: [{ ...original.bars[0], close: 219.595, volume: 1162 }],
  };
  const result = await appendFinanceIntradayBars(root, refetched);
  expect(result).toMatchObject({ appended: false, conflictsSkipped: 1 });
  expect(result.conflictingKeys).toEqual(["HWM|300|2026-10-14T14:35:00.000Z"]);
  // The first stored bar is still the series, so the strategy reads what it read before.
  expect((await readFinanceIntradayLedger(root, { instrument: "HWM" })).bars).toMatchObject([
    { close: 219.39, volume: 1049 },
  ]);
  // The default stays strict: an append-only store refuses to rewrite history.
  await expect(
    appendFinanceIntradayBars(root, { ...refetched, conflictPolicy: undefined }),
  ).rejects.toThrow(/conflicting intraday bar/);
});
