import { createHash } from "node:crypto";
import fs from "node:fs/promises";
import os from "node:os";
import path from "node:path";
import { describe, expect, it } from "vitest";
import { __test } from "../../scripts/operator/finance-strategy-all-methods.ts";

function fixture() {
  const timestamp = "2026-09-10 04:37:28";
  const call = "SPY261016C00762000";
  const put = "SPY261016P00762000";
  const snapshot = {
    timestamp,
    symbol: "SPY",
    data: {
      symbol: "SPY",
      current_price: 762.4,
      options: [
        { option: call, bid: 13, ask: 14, iv: 0.2 },
        { option: put, bid: 12, ask: 13, iv: 0.21 },
      ],
    },
  };
  const raw = Buffer.from(JSON.stringify(snapshot));
  const receipt = {
    source_url: "https://cdn.cboe.com/api/global/delayed_quotes/options/SPY.json",
    http_status: 200,
    fetched_at: "2026-09-10T08:45:02Z",
    observed_as_of: timestamp,
    raw_sha256: createHash("sha256").update(raw).digest("hex"),
  };
  const tail = {
    module: "M10",
    quote_timestamp: timestamp,
    spot: 762.4,
    put: { contract: put, expiry: "2026-10-16", strike: 762, bid: 12, ask: 13, iv: 0.21 },
  };
  const volatility = {
    module: "M11",
    quote_timestamp: timestamp,
    spot: 762.4,
    contract_pair: { call, put, expiry: "2026-10-16", strike: 762 },
  };
  return { snapshot, raw, receipt, tail, volatility };
}

describe("Cboe source binding", () => {
  it("accepts the producer's native receipt and the same historical snapshot for both methods", () => {
    const { receipt, tail, volatility, raw } = fixture();
    expect(__test.cboeSourceReady(receipt, tail, raw)).toBe(true);
    expect(__test.cboeSourceReady(receipt, volatility, raw)).toBe(true);
  });

  it("requires the raw bytes to match the retained hash", () => {
    const { receipt, tail, raw } = fixture();
    expect(__test.cboeSourceReady(receipt, tail)).toBe(false);
    expect(__test.cboeSourceReady(receipt, tail, Buffer.concat([raw, Buffer.from(" ")]))).toBe(
      false,
    );
  });

  it("does not substitute download time for quote time", () => {
    const { receipt, tail, raw } = fixture();
    expect(
      __test.cboeSourceReady(receipt, { ...tail, quote_timestamp: receipt.fetched_at }, raw),
    ).toBe(false);
    expect(
      __test.cboeSourceReady({ ...receipt, observed_as_of: "2025-09-10 04:37:28" }, tail, raw),
    ).toBe(false);
  });

  it("rejects wrong underlying, contracts and quote values", () => {
    const { receipt, tail, volatility, raw } = fixture();
    expect(
      __test.cboeSourceReady(
        { ...receipt, source_url: receipt.source_url.replace("SPY", "QQQ") },
        tail,
        raw,
      ),
    ).toBe(false);
    expect(
      __test.cboeSourceReady(
        receipt,
        { ...tail, put: { ...tail.put, contract: "QQQ261016P00762000" } },
        raw,
      ),
    ).toBe(false);
    expect(__test.cboeSourceReady(receipt, { ...tail, put: { ...tail.put, bid: 100 } }, raw)).toBe(
      false,
    );
    expect(
      __test.cboeSourceReady(receipt, { ...tail, put: { ...tail.put, strike: 760 } }, raw),
    ).toBe(false);
    expect(
      __test.cboeSourceReady(
        receipt,
        {
          ...volatility,
          contract_pair: { ...volatility.contract_pair, call: volatility.contract_pair.put },
        },
        raw,
      ),
    ).toBe(false);
  });

  it("does not accept matching missing or invalid IV as evidence", () => {
    const { snapshot, receipt, tail } = fixture();
    for (const iv of [undefined, null, -0.1, 0]) {
      const changed = {
        ...snapshot,
        data: {
          ...snapshot.data,
          options: snapshot.data.options.map((option) => ({ ...option, iv })),
        },
      };
      const raw = Buffer.from(JSON.stringify(changed));
      const source = { ...receipt, raw_sha256: createHash("sha256").update(raw).digest("hex") };
      expect(__test.cboeSourceReady(source, { ...tail, put: { ...tail.put, iv } }, raw)).toBe(
        false,
      );
    }
  });

  it("rejects malformed quote time even with a matching hash", () => {
    const { snapshot, receipt, tail } = fixture();
    snapshot.timestamp = "2026-02-30 04:37:28";
    const raw = Buffer.from(JSON.stringify(snapshot));
    expect(
      __test.cboeSourceReady(
        {
          ...receipt,
          observed_as_of: snapshot.timestamp,
          raw_sha256: createHash("sha256").update(raw).digest("hex"),
        },
        { ...tail, quote_timestamp: snapshot.timestamp },
        raw,
      ),
    ).toBe(false);
  });

  it("loads only the canonical local snapshot and leaves missing evidence unready", async () => {
    const root = await fs.mkdtemp(path.join(os.tmpdir(), "lcx-cboe-binding-"));
    try {
      expect(await __test.readCboeSnapshot(root)).toBeUndefined();
      const file = path.join(root, "experiments/real_market/raw/cboe_spy_options.json");
      await fs.mkdir(path.dirname(file), { recursive: true });
      const { raw, receipt, tail } = fixture();
      await fs.writeFile(file, raw);
      expect(__test.cboeSourceReady(receipt, tail, await __test.readCboeSnapshot(root))).toBe(true);
    } finally {
      await fs.rm(root, { recursive: true, force: true });
    }
  });
});
