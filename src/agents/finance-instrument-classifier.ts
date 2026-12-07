/**
 * Instrument classification and venue routing for the budget-controlled portfolio.
 *
 * The generic candidate path lets the model name *any* instrument — a US equity,
 * an OCC option symbol, or a crypto/derivative name from Deribit. The execution
 * layer is venue-specific (Alpaca handles US equities; Deribit/crypto and an
 * options venue are not yet wired for live placement). This module is the honest
 * seam: it recognises what an instrument *is* and which venue would have to place
 * it, so the daily cycle can refuse an unsupported instrument with a clear reason
 * instead of silently handing an OCC symbol to Alpaca and watching it fail.
 *
 * It does NOT fabricate an execution adapter. It only classifies and routes; the
 * actual order placement for non-equity classes remains a separate, venue-credential
 * dependent build.
 */

export type FinanceInstrumentClass = "us_equity" | "option_occ" | "crypto" | "forex" | "unknown";

export type FinanceVenue = "alpaca" | "deribit" | "moomoo" | "unknown";

/**
 * OCC option symbols, with or without the broker's left-padding spaces.
 *
 * OCC renders the root left-aligned in a six-character field, so moomoo returns
 * `AAPL  261218C00150000` while a normalised form drops the padding to
 * `AAPL261218C00150000`. Both name the same contract; classifying only the padded-free
 * form made the padded one `unknown` here while `finance-instrument-contract.ts`
 * recognised it as an option — two modules disagreeing about one symbol.
 */
const OCC_PATTERN = /^([A-Z]{1,6})\s{0,6}(\d{6})([CP])(\d{8})$/;

/** Fiat currencies, used to tell foreign-exchange pairs (both sides fiat) from crypto pairs. */
const FIAT_CURRENCIES = new Set([
  "USD",
  "EUR",
  "GBP",
  "JPY",
  "CHF",
  "CAD",
  "AUD",
  "NZD",
  "HKD",
  "SGD",
  "CNH",
  "CNY",
  "MXN",
  "SEK",
  "NOK",
  "DKK",
  "PLN",
  "ZAR",
]);

/** Quote assets that mark a binance-style bare ticker (BTCUSDT, ETHBTC, SOLUSD) as a crypto pair. */
const CRYPTO_QUOTE_SUFFIXES = new Set([
  "USD",
  "USDT",
  "USDC",
  "BUSD",
  "TUSD",
  "DAI",
  "PAX",
  "UST",
  "BTC",
  "ETH",
  "BNB",
  "SOL",
  "XRP",
  "ADA",
  "DOGE",
  "TRX",
]);

/**
 * Classify an instrument string. The OCC form is unambiguous (root + YYMMDD + C/P +
 * zero-padded strike×1000). A slash-delimited pair (BASE/QUOTE, e.g. EUR/USD, BTC/USD)
 * is foreign exchange when both sides are fiat, otherwise a crypto/derivative pair. A
 * hyphenated Deribit name (BTC-PERPETUAL, ETH-29MAR24-3000-C) is crypto, but a two-part
 * hyphenated ticker with a one-letter class suffix (BRK-B) is a US equity. A dotted pair
 * is FX only when both sides are fiat (EUR.USD); a one-letter suffix is a share class
 * (BRK.B, BF.A) and a non-fiat pair is crypto (BTC.USD). A 6+ char bare ticker ending in
 * a known crypto quote (BTCUSDT, ETHBTC, SOLUSD) is a binance-style crypto pair; shorter
 * tickers (AAPL, MSFT) are US equities. Anything else is unknown rather than guessed.
 */
export function classifyFinanceInstrument(instrument: string): FinanceInstrumentClass {
  if (typeof instrument !== "string" || instrument.length === 0) {
    return "unknown";
  }
  if (OCC_PATTERN.test(instrument)) {
    return "option_occ";
  }
  // Slash-delimited pairs: BASE/QUOTE. A both-fiat pair is foreign exchange; any non-fiat side
  // (crypto asset or metal) makes it a crypto/derivative pair the system has no placement adapter for.
  const slashMatch = /^([A-Z0-9]{2,12})\/([A-Z0-9]{2,12})$/.exec(instrument);
  if (slashMatch) {
    const bothFiat = FIAT_CURRENCIES.has(slashMatch[1]) && FIAT_CURRENCIES.has(slashMatch[2]);
    return bothFiat ? "forex" : "crypto";
  }
  // Identifier rules mirror the candidate ledger (max 21 chars, A-Z0-9.-).
  if (/^[A-Z0-9][A-Z0-9.-]{0,20}$/.test(instrument)) {
    if (instrument.includes("-")) {
      // Deribit perpetuals/options/futures carry a digit or the word PERPETUAL
      // (BTC-PERPETUAL, ETH-29MAR24-3000-C). A two-part alphabetic ticker with a one-letter
      // right side is a share class (BRK-B, BF-B) and stays a US equity; any other hyphenated
      // pair is crypto (BTC-USD, ETH-BTC).
      if (/\d/.test(instrument) || instrument.includes("PERPETUAL")) {
        return "crypto";
      }
      const [left, right, ...rest] = instrument.split("-");
      if (rest.length === 0 && left && right && right.length === 1) {
        return "us_equity";
      }
      return "crypto";
    }
    if (instrument.includes(".")) {
      // A one-letter right side is a share class (BRK.B, BF.A) → US equity. Otherwise a
      // both-fiat pair is FX (EUR.USD) and any non-fiat pair is crypto (BTC.USD).
      const [left, right, ...rest] = instrument.split(".");
      if (rest.length === 0 && left && right) {
        if (right.length === 1) {
          return "us_equity";
        }
        if (/^[A-Z0-9]{2,12}$/.test(left) && /^[A-Z0-9]{2,12}$/.test(right)) {
          return FIAT_CURRENCIES.has(left) && FIAT_CURRENCIES.has(right) ? "forex" : "crypto";
        }
      }
      return "unknown";
    }
    // Bare ticker. A trailing known crypto-quote suffix on a 6+ char ticker marks a binance-style
    // crypto pair; shorter tickers stay US equities (AAPL, MSFT) so a 4-char ticker like ABNB is not
    // misread via a 3-char suffix such as "BNB".
    if (instrument.length >= 6) {
      const tail = instrument.slice(-4);
      const shortTail = instrument.slice(-3);
      if (CRYPTO_QUOTE_SUFFIXES.has(tail) || CRYPTO_QUOTE_SUFFIXES.has(shortTail)) {
        return "crypto";
      }
    }
    return "us_equity";
  }
  return "unknown";
}

export type InstrumentRoute = {
  instrumentClass: FinanceInstrumentClass;
  /** Venue that would have to place this instrument. */
  requiredVenue: FinanceVenue;
  /** Whether the current system has a live execution adapter for it. */
  supported: boolean;
  reason: string;
};

/**
 * Decide where an instrument would be placed and whether the current system can.
 * US equities route to moomoo, the live broker of record; Alpaca remains a data
 * source only. Option/crypto/forex require venue adapters that are not wired for
 * placement yet.
 */
export function routeFinanceInstrument(instrument: string): InstrumentRoute {
  const instrumentClass = classifyFinanceInstrument(instrument);
  switch (instrumentClass) {
    case "us_equity":
      return {
        instrumentClass,
        requiredVenue: "moomoo",
        supported: true,
        reason: "US equity routes to the moomoo execution adapter",
      };
    case "option_occ":
      return {
        instrumentClass,
        // US listed options are placed through the moomoo STOCK_AND_OPTION account. Placement is
        // supported: verified on 2026-12-07 against the paper account — a real AAPL call was
        // accepted (order 842652) and cancelled, and the bridge now normalises the OCC strike
        // padding. What is NOT available is option market data (no OPRA permission), so the
        // caller must supply a limit price rather than read a quote.
        requiredVenue: "moomoo",
        supported: true,
        reason:
          "OCC option routes to the moomoo STOCK_AND_OPTION account; pricing needs a supplied limit",
      };
    case "crypto":
      return {
        instrumentClass,
        requiredVenue: "deribit",
        supported: false,
        reason: "crypto/derivative requires a Deribit venue adapter (not yet wired for placement)",
      };
    case "forex":
      return {
        instrumentClass,
        requiredVenue: "moomoo",
        supported: false,
        reason: "FX pair requires a moomoo venue adapter (not yet wired for placement)",
      };
    case "unknown":
    default:
      return {
        instrumentClass: "unknown",
        requiredVenue: "unknown",
        supported: false,
        reason: "instrument is not a recognised equity/option/crypto/FX form",
      };
  }
}
