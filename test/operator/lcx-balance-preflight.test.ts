import { describe, expect, it } from "vitest";
import { classify } from "../../scripts/operator/lcx-balance-preflight.ts";

describe("lcx-balance-preflight classify", () => {
  it("200 + is_available=true -> funded", () => {
    const result = classify(200, {
      is_available: true,
      balance_infos: [
        {
          currency: "USD",
          total_balance: "12.50",
          granted_balance: "10.00",
          topped_up_balance: "2.50",
        },
      ],
    });
    expect(result.verdict).toBe("funded");
    expect(result.isAvailable).toBe(true);
    expect(result.reason).toBe("provider_reports_available");
    expect(result.balances).toEqual([
      {
        currency: "USD",
        totalBalance: "12.50",
        grantedBalance: "10.00",
        toppedUpBalance: "2.50",
      },
    ]);
  });

  it("200 + is_available=false -> unfunded (a real answer, not unknown)", () => {
    const result = classify(200, { is_available: false, balance_infos: [] });
    expect(result.verdict).toBe("unfunded");
    expect(result.isAvailable).toBe(false);
    expect(result.reason).toBe("provider_reports_unavailable");
    expect(result.balances).toEqual([]);
  });

  it("unreadable / missing / malformed responses are ALWAYS unknown, never unfunded", () => {
    const cases: Array<[number | null, unknown, string]> = [
      [null, undefined, "no_http_response"],
      [401, undefined, "auth_http_401"],
      [403, undefined, "auth_http_403"],
      [500, undefined, "unexpected_http_500"],
      [200, null, "balance_response_not_object"],
      [200, [], "balance_response_not_object"],
      [200, "ok", "balance_response_not_object"],
      [200, {}, "is_available_missing"],
      [200, { is_available: "false" }, "is_available_missing"],
      [200, { is_available: null }, "is_available_missing"],
    ];
    for (const [status, body, reason] of cases) {
      const result = classify(status, body);
      expect(result.verdict, `status=${status} body=${JSON.stringify(body)}`).toBe("unknown");
      expect(result.isAvailable).toBeNull();
      expect(result.balances).toEqual([]);
      expect(result.reason).toBe(reason);
    }
  });

  it("maps only well-formed balance_infos entries", () => {
    const result = classify(200, {
      is_available: true,
      balance_infos: [
        null,
        42,
        { currency: "USD" },
        {
          currency: "CNY",
          total_balance: "1.00",
          granted_balance: "0.00",
          topped_up_balance: "1.00",
        },
      ],
    });
    expect(result.verdict).toBe("funded");
    expect(result.balances).toHaveLength(1);
    expect(result.balances[0]).toEqual({
      currency: "CNY",
      totalBalance: "1.00",
      grantedBalance: "0.00",
      toppedUpBalance: "1.00",
    });
  });
});
