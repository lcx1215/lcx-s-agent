import { describe, expect, it } from "vitest";
import {
  classifyFinanceInstrument,
  routeFinanceInstrument,
} from "./finance-instrument-classifier.js";

describe("classifyFinanceInstrument", () => {
  it("classifies a plain ticker as us_equity", () => {
    expect(classifyFinanceInstrument("AAPL")).toBe("us_equity");
    expect(classifyFinanceInstrument("MSFT")).toBe("us_equity");
  });

  it("classifies an OCC option symbol (19 chars) as option_occ", () => {
    expect(classifyFinanceInstrument("AAPL261218C00150000")).toBe("option_occ");
    expect(classifyFinanceInstrument("SPY270103P00450000")).toBe("option_occ");
  });

  it("classifies hyphenated forms: Deribit names crypto, share classes equity", () => {
    expect(classifyFinanceInstrument("BTC-PERPETUAL")).toBe("crypto");
    expect(classifyFinanceInstrument("ETH-29MAR24-3000-C")).toBe("crypto");
    expect(classifyFinanceInstrument("BTC-USD")).toBe("crypto");
    // Yahoo-style share classes are equities, not crypto/derivatives
    expect(classifyFinanceInstrument("BRK-B")).toBe("us_equity");
    expect(classifyFinanceInstrument("BF-B")).toBe("us_equity");
  });

  it("classifies dotted forms: both-fiat FX, non-fiat crypto, one-letter share class equity", () => {
    expect(classifyFinanceInstrument("EUR.USD")).toBe("forex");
    expect(classifyFinanceInstrument("USD.JPY")).toBe("forex");
    expect(classifyFinanceInstrument("BTC.USD")).toBe("crypto");
    // `BRK.B` / `BF.A` are Alpaca-tradable share classes, not FX pairs
    expect(classifyFinanceInstrument("BRK.B")).toBe("us_equity");
    expect(classifyFinanceInstrument("BF.A")).toBe("us_equity");
  });

  it("classifies slash-delimited pairs: both-fiat is forex, otherwise crypto", () => {
    expect(classifyFinanceInstrument("EUR/USD")).toBe("forex");
    expect(classifyFinanceInstrument("USD/JPY")).toBe("forex");
    expect(classifyFinanceInstrument("BTC/USD")).toBe("crypto");
    expect(classifyFinanceInstrument("ETH/BTC")).toBe("crypto");
  });

  it("classifies binance-style bare tickers (6+ chars, crypto-quote suffix) as crypto", () => {
    expect(classifyFinanceInstrument("BTCUSDT")).toBe("crypto");
    expect(classifyFinanceInstrument("ETHBTC")).toBe("crypto");
    expect(classifyFinanceInstrument("SOLUSD")).toBe("crypto");
    // shorter equity tickers are not misread via a 3-char suffix such as "BNB"
    expect(classifyFinanceInstrument("ABNB")).toBe("us_equity");
  });

  it("returns unknown for unrecognised forms", () => {
    expect(classifyFinanceInstrument("")).toBe("unknown");
    expect(classifyFinanceInstrument("not a symbol!")).toBe("unknown");
    expect(classifyFinanceInstrument("aapl")).toBe("unknown"); // lowercase not allowed
  });
});

describe("routeFinanceInstrument", () => {
  it("routes us_equity to moomoo and marks it supported", () => {
    const route = routeFinanceInstrument("AAPL");
    expect(route.instrumentClass).toBe("us_equity");
    expect(route.requiredVenue).toBe("moomoo");
    expect(route.supported).toBe(true);
  });

  it("routes an OCC option to moomoo and marks it supported with a limit-price note", () => {
    const route = routeFinanceInstrument("AAPL261218C00150000");
    expect(route.instrumentClass).toBe("option_occ");
    // US listed options belong to the moomoo STOCK_AND_OPTION account, not to a crypto venue.
    expect(route.requiredVenue).toBe("moomoo");
    expect(route.supported).toBe(true);
    expect(route.reason).toMatch(/limit/i);
  });

  it("classifies an OCC symbol written with the broker's padded spaces", () => {
    // moomoo/OCC render the root left-padded to six characters: "AAPL  261218C00150000".
    const route = routeFinanceInstrument("AAPL  261218C00150000");
    expect(route.instrumentClass).toBe("option_occ");
    expect(route.requiredVenue).toBe("moomoo");
  });

  it("routes crypto to Deribit and marks it unsupported", () => {
    const route = routeFinanceInstrument("BTC-PERPETUAL");
    expect(route.instrumentClass).toBe("crypto");
    expect(route.requiredVenue).toBe("deribit");
    expect(route.supported).toBe(false);
  });

  it("routes slash-delimited pairs through the classifier to forex/crypto", () => {
    const fx = routeFinanceInstrument("EUR/USD");
    expect(fx.instrumentClass).toBe("forex");
    expect(fx.requiredVenue).toBe("moomoo");
    expect(fx.supported).toBe(false);
    const crypto = routeFinanceInstrument("BTC/USD");
    expect(crypto.instrumentClass).toBe("crypto");
    expect(crypto.requiredVenue).toBe("deribit");
    expect(crypto.supported).toBe(false);
  });
});
