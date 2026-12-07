import { expect, it } from "vitest";
import { accountCeilingCaps } from "./finance-execution-capacity.js";

const caps = { maxOrderNotional: 10_000, maxInstrumentNotional: 20_000 };

it("scales both ceilings with the account when fractions are declared", () => {
  expect(accountCeilingCaps(caps, 1_000_000, { order: 0.1, instrument: 0.5 })).toEqual({
    maxOrderNotional: 100_000,
    maxInstrumentNotional: 500_000,
  });
  // The same policy on a 2M account doubles, rather than freezing at the paper numbers.
  expect(accountCeilingCaps(caps, 2_000_000, { order: 0.1, instrument: 0.5 })).toEqual({
    maxOrderNotional: 200_000,
    maxInstrumentNotional: 1_000_000,
  });
});

it("keeps the whole-equity ceiling when no fraction is declared", () => {
  expect(accountCeilingCaps(caps, 1_000_000)).toEqual({
    maxOrderNotional: 1_000_000,
    maxInstrumentNotional: 1_000_000,
  });
});

it("ignores an unusable fraction instead of removing the ceiling", () => {
  expect(accountCeilingCaps(caps, 1_000_000, { order: 0, instrument: 2 })).toEqual({
    maxOrderNotional: 1_000_000,
    maxInstrumentNotional: 1_000_000,
  });
});

it("keeps the declared caps when equity is unusable", () => {
  expect(accountCeilingCaps(caps, Number.NaN, { order: 0.1 })).toEqual(caps);
});
