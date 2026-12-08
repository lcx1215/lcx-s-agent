import fs from "node:fs";
import path from "node:path";
import { describe, expect, it } from "vitest";

/**
 * GATE: the moomoo bridge may call only SDK methods that were checked against the official API
 * document, and its runtime contract (REQUIRED_*) must list every one it calls. This is the test
 * that would have stopped `ctx.cancel_order` (a method the SDK does not have) before it reached an
 * accepted order on 2026-11-24. Adding a call means: find it in the document, add it to
 * DOCUMENTED below with the line, and add it to REQUIRED_TRADE_METHODS / REQUIRED_QUOTE_METHODS.
 */
const DOCUMENTED: Record<string, string> = {
  place_order: "doc 21083",
  modify_order: "doc 21350 (cancel: ModifyOrderOp.CANCEL, doc 21441)",
  order_list_query: "doc 21585",
  history_order_list_query: "doc 21783",
  position_list_query: "doc 20601",
  accinfo_query: "doc 20090",
  get_acc_list: "production-verified",
  get_market_snapshot: "doc 3621",
  request_history_kline: "production-verified 2026-12-08 (K_5M, 156 bars returned via OpenD)",
  unlock_trade: "doc 20008 (real orders are rejected without it; paper never needs it, doc 20065)",
};
/** Documented as real-account only (doc 22227, 22364): never usable on the paper account. */
const FORBIDDEN = new Set([
  "deal_list_query",
  "history_deal_list_query",
  "cancel_order",
  "cancel_all_order",
]);

const source = fs.readFileSync(path.join(process.cwd(), "python", "moomoo_bridge.py"), "utf8");
// Every ctx.X call goes through _bounded_sdk_call(ctx.X, ...) (2026-12-02, see its definition's
// comment): a bare "ctx.X(" direct call survives only for discovery here, never in the bridge
// itself, so both call shapes must be found or a routed-through-the-wrapper call goes invisible.
const calls = [
  ...new Set(
    [...source.matchAll(/\bctx\.(\w+)\(|_bounded_sdk_call\(\s*\*?\s*ctx\.(\w+)\b/gu)].map(
      (m) => m[1] ?? m[2],
    ),
  ),
].toSorted();
const unwrapped = [...source.matchAll(/\bctx\.(\w+)\(/gu)].map((m) => m[1]);
const tuple = (name: string) => {
  const block = new RegExp(`${name} = \\(([^)]*)\\)`, "u").exec(source)?.[1] ?? "";
  return [...block.matchAll(/"([\w.]+)"/gu)].map((m) => m[1]);
};

describe("moomoo SDK contract gate", () => {
  it("never calls the SDK directly: every call is routed through the bounded wrapper", () => {
    // A direct ctx.X(...) has no timeout: OpenD can go silent on a dead connection and block
    // this call far longer than any caller expects (measured 2026-11-25..12-01: a single
    // scheduled attempt ran 14+ hours). _ensure_write_context/_ensure_context themselves are not
    // SDK calls and are exempt.
    expect(unwrapped).toEqual([]);
  });

  it("calls only documented SDK methods", () => {
    expect(calls.filter((name) => !(name in DOCUMENTED))).toEqual([]);
    expect(calls.filter((name) => FORBIDDEN.has(name))).toEqual([]);
  });

  it("declares every called method in the runtime contract checked before any write", () => {
    const declared = new Set([
      ...tuple("REQUIRED_TRADE_METHODS"),
      ...tuple("REQUIRED_QUOTE_METHODS"),
    ]);
    expect(calls.filter((name) => !declared.has(name))).toEqual([]);
    expect(source).toContain("def _ensure_write_context");
    for (const writer of ["def _place_order", "def _place_protection", "def _cancel_order"]) {
      const body = source.slice(source.indexOf(writer), source.indexOf(writer) + 400);
      expect(body).toContain("_ensure_write_context()");
    }
  });

  it("declares every SDK enum the bridge uses", () => {
    const used = [
      ...new Set([...source.matchAll(/\bSDK\.([A-Z]\w+\.[A-Z_]+)\b/gu)].map((m) => m[1])),
    ];
    const declared = new Set(tuple("REQUIRED_SDK_ENUMS"));
    const states = new Set(used.filter((name) => name.startsWith("OrderStatus.")));
    expect(used.filter((name) => !declared.has(name) && !states.has(name))).toEqual([]);
  });
});
