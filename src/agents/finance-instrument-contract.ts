/**
 * Instrument-kind and contract-multiplier classification for the finance ledger.
 *
 * The position ledger stores a raw quantity per instrument. An equity share is one unit,
 * but an option contract is 100 shares and a futures contract carries its own multiplier,
 * so a quantity-only view understates option/futures exposure by the multiplier. This
 * module classifies the symbol and returns the multiplier the notional must use.
 *
 * Classification is by symbol shape, not by a provider lookup, so it works for a local
 * ledger with no network and never invents a contract that the symbol does not describe.
 * An unrecognised symbol is treated as an equity with multiplier 1: the conservative
 * default that cannot overstate exposure.
 */

export type FinanceInstrumentKind = "equity" | "option" | "future";

/** OCC option symbols, e.g. `AAPL  261218C00150000` (spaces optional in the normalised form). */
const OCC_OPTION_PATTERN = /^[A-Z]{1,6}\s{0,6}\d{6}[CP]\d{8}$/u;

/** CME-style futures: a short root, a month code, and a one- or two-digit year, e.g. `ESZ26`. */
const FUTURE_PATTERN = /^[A-Z]{1,3}[FGHJKMNQUVXZ]\d{1,2}$/u;

export function classifyFinanceInstrument(symbol: string): FinanceInstrumentKind {
  const value = symbol.trim().toUpperCase();
  if (OCC_OPTION_PATTERN.test(value)) {
    return "option";
  }
  if (FUTURE_PATTERN.test(value)) {
    return "future";
  }
  return "equity";
}

/**
 * Units of the underlying one contract controls. Options are 100 by definition; equities
 * are 1. Futures multipliers vary by root, and a wrong constant would be worse than the
 * neutral 1, so a future keeps 1 until a per-root table is declared.
 */
export function financeContractMultiplier(symbol: string): number {
  return classifyFinanceInstrument(symbol) === "option" ? 100 : 1;
}

/** Cash notional a signed quantity represents at a price, with the contract multiplier. */
export function financeSignedNotional(symbol: string, quantity: number, price: number): number {
  return quantity * price * financeContractMultiplier(symbol);
}
