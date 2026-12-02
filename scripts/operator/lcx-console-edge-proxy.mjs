#!/usr/bin/env node
/**
 * Read-only edge proxy for the Cloudflare custom domain.
 *
 * cloudflared (tunnel `openclaw`) -> 127.0.0.1:3012 -> the public live console.
 * Only GET/HEAD/OPTIONS are allowed; the authenticated ingest path is never exposed
 * on the custom domain. SSE is streamed through unchanged.
 */
import http from "node:http";
import https from "node:https";

const upstream = new URL(
  process.env.LCX_CONSOLE_UPSTREAM || "https://37n90lk8w51noqtuzzo.traesite.cn",
);
const port = Number(process.env.PORT || 3012);
const host = process.env.HOST || "127.0.0.1";

const HOP_BY_HOP = new Set([
  "connection",
  "keep-alive",
  "proxy-authenticate",
  "proxy-authorization",
  "te",
  "trailer",
  "transfer-encoding",
  "upgrade",
]);

const filterHeaders = (headers, extra = {}) => {
  const out = {};
  for (const [key, value] of Object.entries(headers)) {
    if (!HOP_BY_HOP.has(key.toLowerCase())) {
      out[key] = value;
    }
  }
  return { ...out, ...extra };
};

const server = http.createServer((req, res) => {
  const path = req.url || "/";

  if (path.startsWith("/api/v1/ingest/")) {
    res.writeHead(403, { "content-type": "application/json; charset=utf-8" });
    return res.end(JSON.stringify({ ok: false, code: "read_only_edge" }));
  }
  if (!["GET", "HEAD", "OPTIONS"].includes(req.method || "")) {
    res.writeHead(405, {
      "content-type": "application/json; charset=utf-8",
      allow: "GET, HEAD, OPTIONS",
    });
    return res.end(JSON.stringify({ ok: false, code: "method_not_allowed" }));
  }
  if (req.method === "OPTIONS") {
    res.writeHead(204, {
      "access-control-allow-origin": "*",
      "access-control-allow-methods": "GET, HEAD, OPTIONS",
      "access-control-allow-headers": "If-None-Match",
    });
    return res.end();
  }

  const upstreamReq = https.request(
    {
      protocol: upstream.protocol,
      hostname: upstream.hostname,
      port: upstream.port || 443,
      path,
      method: req.method,
      headers: filterHeaders(req.headers, {
        host: upstream.host,
        "x-forwarded-host": req.headers.host || "",
        "x-forwarded-proto": "https",
      }),
    },
    (upstreamRes) => {
      res.writeHead(upstreamRes.statusCode || 502, filterHeaders(upstreamRes.headers));
      upstreamRes.pipe(res);
      upstreamRes.on("error", () => {
        try {
          res.end();
        } catch {
          // client already gone
        }
      });
    },
  );

  upstreamReq.on("error", (error) => {
    console.error(`[edge-proxy] upstream error: ${error.message}`);
    if (!res.headersSent) {
      res.writeHead(502, { "content-type": "text/plain; charset=utf-8" });
      res.end("upstream unavailable");
    } else {
      res.end();
    }
  });

  req.pipe(upstreamReq);
});

server.requestTimeout = 0;
server.headersTimeout = 60000;
server.listen(port, host, () => {
  console.log(`[edge-proxy] listening on http://${host}:${port} -> ${upstream.origin}`);
});

const shutdown = (signal) => {
  console.log(`[edge-proxy] ${signal} received`);
  server.close(() => process.exit(0));
  setTimeout(() => process.exit(0), 3000).unref();
};

process.on("SIGTERM", () => shutdown("SIGTERM"));
process.on("SIGINT", () => shutdown("SIGINT"));
