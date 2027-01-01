import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { afterEach, describe, expect, it, vi } from "vitest";
import { recordedKeys, researchPricedRows, runResearchBatch } from "./finance-research-batch.js";
import {
  activateFinanceStrategyRule,
  declareFinanceStrategyRule,
  readFinanceStrategyRuleLedger,
} from "./finance-strategy-rule-ledger.js";

vi.mock("./finance-credential-env.js", () => ({
  resolveFinanceCredentialEnv: (env: NodeJS.ProcessEnv) => env,
}));

/**
 * Where a sample is recorded decides which book the night run settles.
 *
 * These used to be reached as `state/finance/...` relative to the process working directory, which
 * is the right book only while the caller happens to be started from the repository root. A
 * scheduler is not, and would have written a second samples file beside the first while the night
 * run settled the empty one and reported "no history" forever.
 *
 * An empty instrument list keeps this offline: nothing is collected, so the only thing under test
 * is where the file would go.
 */

const KEY = { FMP_API_KEY: "test-key" };

const savedStateDir = process.env.LCX_FINANCE_STATE_DIR;
const scopeDirectories: string[] = [];

afterEach(() => {
  if (savedStateDir === undefined) {
    delete process.env.LCX_FINANCE_STATE_DIR;
  } else {
    process.env.LCX_FINANCE_STATE_DIR = savedStateDir;
  }
  for (const directory of scopeDirectories.splice(0)) {
    fs.rmSync(directory, { recursive: true, force: true });
  }
});

describe("runResearchBatch native rule scope", () => {
  async function scopedBooks() {
    const root = fs.mkdtempSync(path.join(os.tmpdir(), "research-rule-scope-"));
    scopeDirectories.push(root);
    const books = { root, a: path.join(root, "a"), b: path.join(root, "b") };
    fs.mkdirSync(books.a);
    fs.mkdirSync(books.b);
    process.env.LCX_FINANCE_STATE_DIR = books.a;
    return books;
  }

  async function activate(directory: string, instruments: string[]) {
    await declareFinanceStrategyRule(directory, {
      kind: "declared",
      ruleId: "scope-rule",
      form: "expression",
      instruments,
      emits: "target_weights",
      schedule: { kind: "daily", at: "21:30", timezone: "America/New_York" },
      body: { expression: "close > sma(close, 20)" },
      observedAt: "2026-09-17T00:00:00Z",
    });
    await activateFinanceStrategyRule(directory, {
      kind: "activated",
      ruleId: "scope-rule",
      observedAt: "2026-09-17T01:00:00Z",
    });
  }

  async function retain(
    name: string,
    books: Awaited<ReturnType<typeof scopedBooks>>,
    result: Awaited<ReturnType<typeof runResearchBatch>>,
  ) {
    const proofRoot = process.env.LCX_FINANCE_BATCH_SCOPE_PROOF_DIR;
    if (!proofRoot) {
      return;
    }
    const destination = path.join(proofRoot, name);
    fs.mkdirSync(destination, { recursive: true });
    fs.cpSync(books.root, path.join(destination, "private-books"), { recursive: true });
    fs.writeFileSync(
      path.join(destination, "native-result.json"),
      JSON.stringify(
        {
          defaultDirectory: books.a,
          explicitDirectory: name === "default_compatibility" ? null : books.b,
          result,
          a: await readFinanceStrategyRuleLedger(books.a),
          b: await readFinanceStrategyRuleLedger(books.b),
          boundary: "private_native_ledgers_zero_collection_no_model_or_provider",
        },
        null,
        2,
      ) + "\n",
    );
  }

  it("does not borrow an active rule from the default book when the explicit book is empty", async () => {
    const books = await scopedBooks();
    await activate(books.a, ["AAA"]);
    const result = await runResearchBatch({ directory: books.b, instruments: [], env: {} });
    await retain("explicit_empty", books, result);
    expect(result.recordPath).toBe(path.join(books.b, "research-samples.jsonl"));
    expect(result.universeSource).toBe("fallback_pool");
    expect(result.recorded).toEqual([]);
    expect(result.requested).toBe(0);
  });

  it("reads active rules from the explicit book while the default book is empty", async () => {
    const books = await scopedBooks();
    await activate(books.b, ["BBB"]);
    const result = await runResearchBatch({ directory: books.b, instruments: [], env: {} });
    await retain("explicit_active", books, result);
    expect(result.universeSource).toBe("active_rule");
    expect(result.recorded).toEqual([]);
    expect(result.requested).toBe(0);
  });

  it("selects only the explicit book's instruments before skipping already priced samples", async () => {
    const books = await scopedBooks();
    await activate(books.a, ["AAA", "AAB"]);
    await activate(books.b, ["BBB"]);
    // All possible symbols are already priced today: the original selector executes, while
    // the original idempotency filter prevents every source collection call.
    fs.writeFileSync(
      path.join(books.b, "research-samples.jsonl"),
      ["AAA", "AAB", "BBB"]
        .map((instrument) =>
          JSON.stringify({ instrument, asOf: new Date().toISOString(), lastPrice: 1 }),
        )
        .join("\n") + "\n",
    );
    const result = await runResearchBatch({ directory: books.b, env: {} });
    await retain("explicit_instruments", books, result);
    expect(result.universeSource).toBe("active_rule");
    expect(result.requested).toBe(1);
    expect(result.skipped).toBe(1);
    expect(result.recorded).toEqual([]);
  });

  it("preserves default-book selection when no explicit directory is supplied", async () => {
    const books = await scopedBooks();
    await activate(books.a, ["AAA"]);
    const result = await runResearchBatch({ instruments: [], env: {} });
    await retain("default_compatibility", books, result);
    expect(result.recordPath).toBe(path.join(books.a, "research-samples.jsonl"));
    expect(result.universeSource).toBe("active_rule");
    expect(result.recorded).toEqual([]);
  });
});

describe("runResearchBatch sample path", () => {
  it("follows the finance state directory from the environment", async () => {
    process.env.LCX_FINANCE_STATE_DIR = "/tmp/lcx-state-a";
    const result = await runResearchBatch({ instruments: [], env: KEY });
    expect(result.recordPath).toBe(path.join("/tmp/lcx-state-a", "research-samples.jsonl"));
  });

  it("prefers an explicit directory over the environment", async () => {
    process.env.LCX_FINANCE_STATE_DIR = "/tmp/lcx-state-a";
    const result = await runResearchBatch({
      instruments: [],
      env: KEY,
      directory: "/tmp/lcx-state-b",
    });
    expect(result.recordPath).toBe(path.join("/tmp/lcx-state-b", "research-samples.jsonl"));
  });

  it("never hands back a path the working directory can change", async () => {
    // The defect was not the directory name, it was that the answer depended on where the process
    // was started. An absolute path is the minimum that has to be true for the rest to matter.
    process.env.LCX_FINANCE_STATE_DIR = "/tmp/lcx-state-a";
    const result = await runResearchBatch({ instruments: [], env: KEY });
    expect(path.isAbsolute(result.recordPath)).toBe(true);
    expect(result.recordPath).not.toContain("state/finance/");
  });
});

describe("recordedKeys", () => {
  const file = () => path.join(fs.mkdtempSync(path.join(os.tmpdir(), "sample-keys-")), "s.jsonl");

  it("counts a priced sample as already sampled", () => {
    const target = file();
    fs.writeFileSync(
      target,
      JSON.stringify({ instrument: "SPY", asOf: "2026-09-21T00:00:00.000Z", lastPrice: 761.69 }) +
        "\n",
    );
    expect(recordedKeys(target).has("SPY|2026-09-21")).toBe(true);
  });

  it("does not let a default-mode sample block the relative-value batch for the same day", () => {
    const target = file();
    fs.writeFileSync(
      target,
      JSON.stringify({
        instrument: "SPY",
        asOf: "2026-09-21T00:00:00.000Z",
        lastPrice: 761.69,
        signalConfig: "default",
      }) + "\n",
    );
    // Default-mode callers still see the sample as already recorded.
    expect(recordedKeys(target).has("SPY|2026-09-21")).toBe(true);
    expect(recordedKeys(target, { signalConfig: "default" }).has("SPY|2026-09-21")).toBe(true);
    // The relative-value batch does not inherit it, so it can re-collect SPY with the richer set.
    expect(recordedKeys(target, { signalConfig: "relative-value" }).has("SPY|2026-09-21")).toBe(
      false,
    );
    // Once the relative-value batch writes its own sample, it is idempotent against itself.
    fs.appendFileSync(
      target,
      JSON.stringify({
        instrument: "SPY",
        asOf: "2026-09-21T00:05:00.000Z",
        lastPrice: 761.69,
        signalConfig: "relative-value",
      }) + "\n",
    );
    expect(recordedKeys(target, { signalConfig: "relative-value" }).has("SPY|2026-09-21")).toBe(
      true,
    );
  });

  it("does not let a priceless sample block re-collection forever", () => {
    // Recorded while FMP was refusing the symbol: `lastPrice: 0`, not an observation. Counting
    // it as sampled froze the failure -- every later run skipped it, including the runs after
    // the cause was fixed.
    const target = file();
    fs.writeFileSync(
      target,
      JSON.stringify({ instrument: "QQQ", asOf: "2026-09-21T00:00:00.000Z", lastPrice: 0 }) + "\n",
    );
    expect(recordedKeys(target).has("QQQ|2026-09-21")).toBe(false);
  });
});

describe("research price provenance", () => {
  it("keeps date/source on the same selected price row without turning collection time into quote time", () => {
    const rows = researchPricedRows([
      { data: { date: "2026-09-20", close: 100 }, sourceUrlOrArtifact: "fixture://newer" },
      { data: { date: "2026-09-19", close: 90 }, sourceUrlOrArtifact: "fixture://older" },
    ]);
    expect(rows.at(-1)).toMatchObject({
      date: "2026-09-20",
      close: 100,
      sourceUrlOrArtifact: "fixture://newer",
    });
    expect(rows.at(-1)).not.toHaveProperty("lastPriceAt");
  });
  it("does not borrow provenance from another row", () => {
    const rows = researchPricedRows([
      { data: { date: "2026-09-19", close: 90 }, sourceUrlOrArtifact: "fixture://older" },
      { data: { date: "2026-09-20", close: 100 } },
    ]);
    expect(rows.at(-1)?.sourceUrlOrArtifact).toBeUndefined();
  });
});

it("shares one verified ledger snapshot across default fallback instruments", async () => {
  const ledger = await import("./finance-bar-ledger.js");
  const collections = await import("./finance-market-collection-registry.js");
  const capabilities = await import("./finance-registered-capability-adapters.js");
  const directory = fs.mkdtempSync(path.join(os.tmpdir(), "batch-bar-snapshot-"));
  scopeDirectories.push(directory);
  for (const [instrument, close] of [
    ["SPY", 100],
    ["QQQ", 200],
  ] as const) {
    await ledger.appendFinanceBars(directory, {
      instrument,
      derivation: "ohlcv",
      observedAt: "2026-09-10T00:00:00Z",
      provenance: { origin: "fixture" },
      bars: [{ date: "2026-09-09", open: close, high: close, low: close, close }],
    });
  }
  const read = vi.spyOn(ledger, "readFinanceBarLedger");
  vi.spyOn(collections, "createFinanceMarketCollectionRegistry").mockReturnValue([]);
  vi.spyOn(capabilities, "createRegisteredCapabilityAdapters").mockReturnValue([]);
  try {
    const result = await runResearchBatch({
      directory,
      instruments: ["SPY", "QQQ"],
      env: {},
      warn: () => {},
      macroFor: async () => [],
      newsFor: async () => ({ sourceId: "fixture", items: [] }),
    });
    expect(result.recorded.map((row) => [row.instrument, row.lastPrice, row.priceSource])).toEqual([
      ["SPY", 100, "bar_ledger"],
      ["QQQ", 200, "bar_ledger"],
    ]);
    expect(read).toHaveBeenCalledOnce();
    expect(read).toHaveBeenCalledWith(directory, { instruments: ["SPY", "QQQ"] });
    await ledger.appendFinanceBars(directory, {
      instrument: "SPY",
      derivation: "ohlcv",
      observedAt: "2026-09-11T00:00:00Z",
      provenance: { origin: "fixture" },
      bars: [{ date: "2026-09-10", open: 101, high: 101, low: 101, close: 101 }],
    });
    const next = await runResearchBatch({
      directory,
      recordPath: path.join(directory, "next-batch.jsonl"),
      instruments: ["SPY", "QQQ"],
      env: {},
      warn: () => {},
      macroFor: async () => [],
      newsFor: async () => ({ sourceId: "fixture", items: [] }),
    });
    expect(next.recorded.map((row) => row.lastPrice)).toEqual([101, 200]);
    expect(read).toHaveBeenCalledTimes(2);
  } finally {
    vi.restoreAllMocks();
  }
});

describe("single opportunity discovery wiring", () => {
  it("writes one discovery artifact only when opted in", async () => {
    const directory = fs.mkdtempSync(path.join(os.tmpdir(), "lcx-one-wiring-"));
    scopeDirectories.push(directory);
    const latest = path.join(directory, "finance-discovery-latest.json");
    const common = {
      directory,
      recordPath: path.join(directory, "samples.jsonl"),
      instruments: [] as readonly string[],
      env: {},
      warn: () => {},
      macroFor: async () => [],
      newsFor: async () => ({ sourceId: "fixture", items: [] }),
    };
    const disabled = await runResearchBatch(common);
    expect(disabled.discovery).toBeUndefined();
    expect(fs.existsSync(latest)).toBe(false);

    const enabled = await runResearchBatch({
      ...common,
      enableRelativeValueSignal: true,
      enableOpportunityDiscovery: true,
      peerBars: new Map(),
    });
    expect(enabled.discovery?.schemaVersion).toBe("lcx_finance_discovery_v1");
    expect(fs.existsSync(latest)).toBe(true);
    expect(fs.existsSync(path.join(directory, "pair-opportunities-latest.json"))).toBe(false);
    expect(fs.existsSync(path.join(directory, "market-anomalies-latest.json"))).toBe(false);
    expect(fs.existsSync(path.join(directory, "statistical-relations-latest.json"))).toBe(false);
  });

  it("labels discovery-only rows relative-value to match the signal that actually ran", async () => {
    const directory = fs.mkdtempSync(path.join(os.tmpdir(), "lcx-disc-signal-"));
    scopeDirectories.push(directory);
    const now = new Date().toISOString();
    const bars = Array.from({ length: 50 }, (_, i) => ({
      instrument: "AAA",
      date: new Date(Date.parse(now) - (50 - i) * 86_400_000).toISOString().slice(0, 10),
      open: 100,
      high: 100,
      low: 100,
      close: 100,
      sampleCount: null,
    }));
    const result = await runResearchBatch({
      directory,
      recordPath: path.join(directory, "samples.jsonl"),
      instruments: ["AAA"],
      barFor: async () => bars,
      enableOpportunityDiscovery: true,
      env: {},
      warn: () => {},
      macroFor: async () => [],
      newsFor: async () => ({ sourceId: "fixture", items: [] }),
    });
    expect(result.discovery?.schemaVersion).toBe("lcx_finance_discovery_v1");
    expect(result.recorded[0]?.signalConfig).toBe("relative-value");
  });

  it("builds discovery from the full requested universe on a same-day partial retry", async () => {
    const directory = fs.mkdtempSync(path.join(os.tmpdir(), "lcx-partial-disc-"));
    scopeDirectories.push(directory);
    const recordPath = path.join(directory, "samples.jsonl");
    const now = new Date().toISOString();
    fs.writeFileSync(
      recordPath,
      `${JSON.stringify({ instrument: "AAA", asOf: now, lastPrice: 100, signalConfig: "relative-value" })}\n`,
    );
    const barFor = async (instrument: string) => {
      const bars = [];
      for (let i = 0; i < 60; i += 1) {
        const close = 100 * (1 + 0.01 * Math.sin(i * 0.7 + instrument.length));
        bars.push({
          instrument,
          date: new Date(Date.parse(now) - (60 - i) * 86_400_000).toISOString().slice(0, 10),
          open: close,
          high: close,
          low: close,
          close,
          sampleCount: null,
        });
      }
      return bars;
    };
    const result = await runResearchBatch({
      directory,
      recordPath,
      instruments: ["AAA", "BBB", "CCC"],
      barFor,
      enableRelativeValueSignal: true,
      enableOpportunityDiscovery: true,
      env: {},
      warn: () => {},
      macroFor: async () => [],
      newsFor: async () => ({ sourceId: "fixture", items: [] }),
    });
    expect(result.recorded.map((r) => r.instrument)).toEqual(["BBB", "CCC"]);
    expect(result.discovery?.poolSize).toBe(3);
    const latest = JSON.parse(
      fs.readFileSync(path.join(directory, "finance-discovery-latest.json"), "utf8"),
    ) as {
      poolSize: number;
    };
    expect(latest.poolSize).toBe(3);
  });

  it("does not overwrite a prior discovery artifact when a same-day retry auto-derives an empty pool", async () => {
    const directory = fs.mkdtempSync(path.join(os.tmpdir(), "lcx-retry-wiring-"));
    scopeDirectories.push(directory);
    const latest = path.join(directory, "finance-discovery-latest.json");
    const sentinel = `${JSON.stringify({ schemaVersion: "lcx_finance_discovery_v1", marker: "prior-valid-run" })}\n`;
    fs.writeFileSync(latest, sentinel, { mode: 0o600 });
    const retry = await runResearchBatch({
      directory,
      recordPath: path.join(directory, "samples.jsonl"),
      instruments: ["SPY", "QQQ"],
      barFor: async () => [],
      enableRelativeValueSignal: true,
      enableOpportunityDiscovery: true,
      env: {},
      warn: () => {},
      macroFor: async () => [],
      newsFor: async () => ({ sourceId: "fixture", items: [] }),
    });
    expect(retry.discovery).toBeUndefined();
    expect(fs.readFileSync(latest, "utf8")).toBe(sentinel);
  });
});
