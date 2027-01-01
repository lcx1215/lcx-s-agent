import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { describe, expect, it } from "vitest";
import {
  discoveryContextForInstrument,
  FINANCE_DISCOVERY_ARTIFACT,
  FINANCE_DISCOVERY_BOUNDARY,
  FINANCE_DISCOVERY_SCHEMA,
  readOpportunityDiscovery,
  runOpportunityDiscovery,
} from "./finance-opportunity-discovery.js";
import type { RelativeValueBar } from "./finance-relative-value-signal.js";

const AT = "2026-12-25T00:00:00.000Z";

function dates(n: number, end = "2026-12-24"): string[] {
  const endMs = Date.parse(end + "T00:00:00Z");
  return Array.from({ length: n }, (_, i) =>
    new Date(endMs - (n - 1 - i) * 86_400_000).toISOString().slice(0, 10),
  );
}

function toBars(closes: readonly number[], calendar = dates(closes.length)): RelativeValueBar[] {
  return closes.map((close, index) => ({ date: calendar[index], close }));
}

function buildRelatedPair(n = 140): { a: number[]; b: number[] } {
  const a = [100];
  const b = [100];
  for (let i = 1; i < n; i += 1) {
    const shared = 0.012 * Math.sin(i * 0.7) + 0.006 * Math.sin(i * 2.1);
    a.push(a.at(-1)! * (1 + shared + 0.001 * Math.sin(i * 1.37 + 2)));
    b.push(b.at(-1)! * (1 + shared + 0.001 * Math.sin(i * 2.53 + 0.5)));
  }
  return { a, b };
}

describe("single opportunity discovery pipeline", () => {
  it("runs all three pure kernels once and returns one no-authority artifact", () => {
    const { a, b } = buildRelatedPair();
    const pool = new Map<string, RelativeValueBar[]>([
      ["AAA", toBars(a)],
      ["BBB", toBars(b)],
    ]);
    const discovery = runOpportunityDiscovery(pool, AT);
    expect(discovery.schemaVersion).toBe(FINANCE_DISCOVERY_SCHEMA);
    expect(discovery.boundary).toBe(FINANCE_DISCOVERY_BOUNDARY);
    expect(discovery.executionAuthority).toBe("none");
    expect(discovery.poolSize).toBe(2);
    expect(Array.isArray(discovery.pairs)).toBe(true);
    expect(Array.isArray(discovery.anomalies)).toBe(true);
    expect(discovery.relations.some((f) => f.kind === "concurrent_relation")).toBe(true);
  });

  it("reads one artifact, enforces 24h freshness, and scopes it to one instrument", () => {
    const directory = fs.mkdtempSync(path.join(os.tmpdir(), "lcx-one-disc-"));
    try {
      expect(readOpportunityDiscovery({ directory, at: AT })).toBeUndefined();
      const { a, b } = buildRelatedPair();
      const discovery = runOpportunityDiscovery(
        new Map<string, RelativeValueBar[]>([
          ["AAA", toBars(a)],
          ["BBB", toBars(b)],
        ]),
        "2026-12-24T22:00:00.000Z",
      );
      fs.writeFileSync(
        path.join(directory, FINANCE_DISCOVERY_ARTIFACT),
        `${JSON.stringify(discovery, null, 2)}\n`,
      );
      const fresh = readOpportunityDiscovery({ directory, at: AT });
      expect(fresh?.asOf).toBe("2026-12-24T22:00:00.000Z");
      expect(fresh?.note).toBeUndefined();
      const scoped = discoveryContextForInstrument(fresh!, "aaa");
      expect(scoped.instrument).toBe("AAA");
      expect(scoped.relations.length).toBeGreaterThan(0);
      expect(scoped.notes).toEqual([]);
      expect(discoveryContextForInstrument(fresh!, "ZZZ").relations).toEqual([]);

      const stale = readOpportunityDiscovery({ directory, at: "2026-12-27T00:00:00.000Z" });
      expect(stale!.pairs).toEqual([]);
      expect(stale!.anomalies).toEqual([]);
      expect(stale!.relations).toEqual([]);
      expect(stale!.note).toContain("not used");
      expect(discoveryContextForInstrument(stale!, "AAA").notes).toEqual([stale!.note]);
      const future = readOpportunityDiscovery({ directory, at: "2026-12-24T00:00:00.000Z" });
      expect(future!.pairs).toEqual([]);
      expect(future!.anomalies).toEqual([]);
      expect(future!.relations).toEqual([]);
      expect(future!.note).toContain("newer than the requested as-of");
    } finally {
      fs.rmSync(directory, { recursive: true, force: true });
    }
  });
});
