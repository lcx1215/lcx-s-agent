/**
 * Loopback-only read-only finance quote API on the 8788 gateway.
 *
 * `GET /api/finance/quote?instrument=AAPL[&score=1]` returns the same provenance-bound
 * observation the research pipeline consumes (futu CLI realtime quote first) plus an
 * optional vendored 8-dimension stock-analysis score. It is research context only:
 * no execution quote, no order authority, no LLM trading advice. Auth/login or data
 * failures are returned explicitly (503), never as an empty or neutral result.
 */
import type { IncomingMessage, ServerResponse } from "node:http";
import { createFutuCliQuoteAdapter } from "../agents/finance-futu-cli-adapter.js";
import type { FinanceRealtimeSourceAdapter } from "../agents/finance-realtime-source-registry.js";
import { readStockAnalysisScore } from "../agents/finance-stock-analysis-skill.js";

export const FINANCE_QUOTE_HTTP_PATH = "/api/finance/quote";
const BOUNDARY = "read_only_research_quote_not_execution_authority" as const;

function isLoopback(remote: string | undefined): boolean {
  return remote === "127.0.0.1" || remote === "::1" || remote === "::ffff:127.0.0.1";
}

/** Keep the request's assetClass consistent with a MARKET.CODE symbol, not hardcoded US. */
function assetClassForInstrument(instrument: string): string {
  const market = instrument.includes(".")
    ? instrument.slice(0, instrument.indexOf(".")).toUpperCase()
    : "US";
  return market === "US" ? "us_equity" : `${market.toLowerCase()}_equity`;
}

export async function handleFinanceQuoteHttpRequest(
  req: IncomingMessage,
  res: ServerResponse,
  sendJson: (res: ServerResponse, status: number, body: unknown) => void,
  deps: { adapter?: FinanceRealtimeSourceAdapter } = {},
): Promise<boolean> {
  const url = new URL(req.url ?? "/", "http://localhost");
  if (url.pathname !== FINANCE_QUOTE_HTTP_PATH) {
    return false;
  }
  if (!isLoopback(req.socket.remoteAddress)) {
    sendJson(res, 403, { ok: false, error: "loopback_only", boundary: BOUNDARY });
    return true;
  }
  if (req.method !== "GET") {
    res.setHeader("Allow", "GET");
    sendJson(res, 405, { ok: false, error: "method_not_allowed", boundary: BOUNDARY });
    return true;
  }
  const instrument = url.searchParams.get("instrument")?.trim().toUpperCase() ?? "";
  if (!/^[A-Z][A-Z0-9.-]{0,14}$/.test(instrument)) {
    sendJson(res, 400, { ok: false, error: "invalid_instrument", boundary: BOUNDARY });
    return true;
  }
  const includeScore = url.searchParams.get("score") === "1";
  const asOf = new Date().toISOString();
  const adapter = deps.adapter ?? createFutuCliQuoteAdapter();
  try {
    const observation = await adapter.collect(
      {
        instrument,
        assetClass: assetClassForInstrument(instrument),
        useCase: "finance_quote_readonly_api",
        asOf,
      },
      new AbortController().signal,
    );
    const field = observation.fields[0];
    const quoteTime = field?.sourceTimestamp ? Date.parse(field.sourceTimestamp) : Number.NaN;
    const quoteAgeMinutes = Number.isFinite(quoteTime)
      ? Math.max(0, (Date.parse(asOf) - quoteTime) / 60_000)
      : null;
    const body: Record<string, unknown> = {
      ok: true,
      instrument,
      observedAt: asOf,
      quote: {
        providerName: observation.providerName,
        delayStatus: observation.delayStatus,
        price: field?.value,
        currency: field?.currency,
        quoteTimestamp: field?.sourceTimestamp,
        quoteAgeMinutes,
        // Matches the gateway's default 24h freshness window, so a closed-market last trade
        // is never mistaken for a live in-session print.
        staleRelativeToDefault24h: quoteAgeMinutes !== null && quoteAgeMinutes > 24 * 60,
        sourceUrlOrArtifact: field?.sourceUrlOrArtifact,
      },
      boundary: BOUNDARY,
    };
    if (includeScore) {
      body.score = await readStockAnalysisScore(instrument, {
        observedAt: () => new Date(asOf),
      });
    }
    sendJson(res, 200, body);
  } catch (error) {
    sendJson(res, 503, {
      ok: false,
      error: (error as Error).message,
      instrument,
      observedAt: asOf,
      boundary: BOUNDARY,
    });
  }
  return true;
}
