import { describe, expect, it, vi } from "vitest";
import { runFinanceSourceHeartbeatCli } from "../../scripts/operator/lcx-finance-source-heartbeat.js";

const { runHeartbeat } = vi.hoisted(() => ({ runHeartbeat: vi.fn() }));

vi.mock("./finance-source-heartbeat.js", async (importOriginal) => {
  const actual = await importOriginal<typeof import("./finance-source-heartbeat.js")>();
  return { ...actual, runFinanceSourceHeartbeat: runHeartbeat };
});

describe("finance source heartbeat CLI argument bounds", () => {
  it.each(["1.5", "2147483648", "Infinity", "0"])(
    "rejects unsafe --timeout-ms value %s before reading or probing",
    async (value) => {
      await expect(runFinanceSourceHeartbeatCli(["--once", "--timeout-ms", value])).rejects.toThrow(
        "--timeout-ms must be a positive safe integer",
      );
    },
  );
});

describe("finance source heartbeat CLI throttled output", () => {
  it("says a throttled run probed nothing instead of looking like a quiet success", async () => {
    // Measured 2026-11-06: `providers=23 checked=0` with exit 0 was read as a healthy
    // no-op. An interval-skipped run must state that no probe ran and how to force one.
    runHeartbeat.mockResolvedValue({
      providerCount: 23,
      checkedProviders: [],
      skippedProviders: Array.from({ length: 23 }, (_, index) => `provider-${index}`),
      healthyCount: 0,
      degradedCount: 0,
      unhealthyCount: 0,
    });
    const write = vi.spyOn(process.stdout, "write").mockImplementation(() => true);
    try {
      await runFinanceSourceHeartbeatCli(["--once", "--live"]);
      const output = write.mock.calls.map((call) => String(call[0])).join("");
      expect(output).toContain("skipped=23");
      expect(output).toContain("all throttled; no probe ran, use --force");
    } finally {
      write.mockRestore();
      runHeartbeat.mockReset();
    }
  });
});
