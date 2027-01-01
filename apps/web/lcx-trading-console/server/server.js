/*
 * COHERENCE GATE: before treating a 404 / stale snapshot / status as a bug, read
 * ops/architecture/SYSTEM-COHERENCE-CONTRACT.md. Some omissions are deliberate
 * (e.g. data.json is intentionally absent from the live site so a stale snapshot
 * can never masquerade as live data). Verify intent before changing behaviour.
 */
import http from 'node:http';
import fs from 'node:fs';
import path from 'node:path';
import { fileURLToPath, pathToFileURL } from 'node:url';
import {
  parseIngestKeys,
  createIngestVerifier,
  createRateLimiter
} from './lib/auth.js';
import { SnapshotStore } from './lib/store.js';
import { validatePublicSnapshot } from './lib/validate.js';
import { openapi } from './lib/openapi.js';

const __dirname = path.dirname(fileURLToPath(import.meta.url));
const BODY_LIMIT = 512 * 1024;
const MAX_SUBSCRIBERS = 1000;
const DEFAULT_PUBLIC_DIR = fs.existsSync(path.join(__dirname, 'public'))
  ? path.join(__dirname, 'public')
  : path.join(__dirname, '..', 'public');

const STATIC_FILES = new Map([
  ['/', { file: 'index.html', type: 'text/html; charset=utf-8' }],
  ['/index.html', { file: 'index.html', type: 'text/html; charset=utf-8' }],
  ['/app.js', { file: 'app.js', type: 'text/javascript; charset=utf-8' }],
  ['/console-theme.css', { file: 'console-theme.css', type: 'text/css; charset=utf-8' }]
]);

// AdminKit v4.1.0 static assets (MIT, github.com/adminkit/adminkit), served under a
// controlled prefix and extension allowlist so only public theme files are exposed.
const ADMINKIT_EXT_TYPES = new Map([
  ['.css', 'text/css; charset=utf-8'],
  ['.js', 'text/javascript; charset=utf-8'],
  ['.woff2', 'font/woff2'],
  ['.woff', 'font/woff'],
  ['.png', 'image/png'],
  ['.jpg', 'image/jpeg'],
  ['.jpeg', 'image/jpeg'],
  ['.svg', 'image/svg+xml'],
  ['.webp', 'image/webp']
]);
function collectAdminkitAssets(dir, publicDir, out) {
  for (const entry of fs.readdirSync(dir, { withFileTypes: true })) {
    const full = path.join(dir, entry.name);
    if (entry.isDirectory()) { collectAdminkitAssets(full, publicDir, out); continue; }
    const type = ADMINKIT_EXT_TYPES.get(path.extname(entry.name).toLowerCase());
    if (!type) { continue; }
    const rel = path.relative(publicDir, full).split(path.sep).join('/');
    out.set(`/${rel}`, { file: rel, type });
  }
}

const SECURITY_HEADERS = {
  'X-Content-Type-Options': 'nosniff',
  'Referrer-Policy': 'no-referrer',
  'Permissions-Policy': 'geolocation=(), microphone=(), camera=()'
};

const CSP =
  "default-src 'self'; script-src 'self'; style-src 'self' 'unsafe-inline'; " +
  "img-src 'self' data:; connect-src 'self'; frame-ancestors 'none'; " +
  "base-uri 'none'; form-action 'none'";

function clientIp(req) {
  const forwarded = req.headers['x-forwarded-for'];
  if (typeof forwarded === 'string' && forwarded.length > 0) {
    return forwarded.split(',')[0].trim();
  }
  return req.socket.remoteAddress || 'unknown';
}

function sendJson(res, status, body, extra = {}) {
  const payload = JSON.stringify(body);
  res.writeHead(status, {
    ...SECURITY_HEADERS,
    'Content-Type': 'application/json; charset=utf-8',
    'Content-Length': Buffer.byteLength(payload),
    'Cache-Control': 'no-store',
    ...extra
  });
  res.end(payload);
}

function readRawBody(req, limit = BODY_LIMIT) {
  return new Promise((resolve, reject) => {
    let size = 0;
    let settled = false;
    const chunks = [];

    req.on('data', (chunk) => {
      if (settled) {return;}
      size += chunk.length;
      if (size > limit) {
        settled = true;
        reject(Object.assign(new Error('body_too_large'), { status: 413 }));
        req.destroy();
        return;
      }
      chunks.push(chunk);
    });
    req.on('end', () => {
      if (settled) {return;}
      settled = true;
      resolve(Buffer.concat(chunks));
    });
    req.on('error', (error) => {
      if (settled) {return;}
      settled = true;
      reject(error);
    });
  });
}

function formatEvent(snapshot) {
  return `id: ${snapshot.snapshotId}\nevent: snapshot\ndata: ${JSON.stringify(snapshot)}\n\n`;
}

function formatState(hasSnapshot, snapshot) {
  const state = hasSnapshot
    ? {
        status: 'live',
        snapshotId: snapshot.snapshotId,
        publishedAt: snapshot.publishedAt
      }
    : { status: 'initializing' };
  return `event: state\ndata: ${JSON.stringify(state)}\n\n`;
}

export function createApp({
  keys = parseIngestKeys(process.env.LCX_INGEST_KEYS),
  persist = true,
  cacheFile,
  store,
  publicDir = DEFAULT_PUBLIC_DIR
} = {}) {
  const snapshotStore = store || new SnapshotStore({ cacheFile, persist });
  if (!store) {snapshotStore.loadCache();}

  const verifier = createIngestVerifier({ keys });
  const ingestLimiter = createRateLimiter({ limit: 120, windowMs: 60000 });
  const subscribers = new Set();
  const staticCache = new Map();
  const startedAt = Date.now();

  const staticManifest = new Map(STATIC_FILES);
  const adminkitDir = path.join(publicDir, 'adminkit');
  if (fs.existsSync(adminkitDir)) { collectAdminkitAssets(adminkitDir, publicDir, staticManifest); }
  for (const [route, meta] of staticManifest) {
    try {
      staticCache.set(route, {
        ...meta,
        body: fs.readFileSync(path.join(publicDir, meta.file))
      });
    } catch {
      // Missing assets are reported at request time; the API stays available.
    }
  }

  function broadcast(snapshot) {
    const chunk = formatEvent(snapshot);
    for (const entry of subscribers) {
      try {
        entry.res.write(chunk);
      } catch {
        subscribers.delete(entry);
      }
    }
  }

  function handleStream(req, res) {
    if (subscribers.size >= MAX_SUBSCRIBERS) {
      return sendJson(res, 503, { ok: false, code: 'stream_capacity_reached' });
    }

    res.writeHead(200, {
      ...SECURITY_HEADERS,
      'Content-Type': 'text/event-stream; charset=utf-8',
      'Cache-Control': 'no-cache, no-transform',
      Connection: 'keep-alive',
      'X-Accel-Buffering': 'no',
      'Access-Control-Allow-Origin': '*'
    });
    res.write('retry: 5000\n\n');

    const current = snapshotStore.get();
    res.write(formatState(Boolean(current), current));
    if (current) {res.write(formatEvent(current));}

    const entry = { res };
    subscribers.add(entry);
    const heartbeat = setInterval(() => {
      try {
        res.write(': ping\n\n');
      } catch {
        // cleanup below
      }
    }, 20000);
    heartbeat.unref?.();

    const cleanup = () => {
      clearInterval(heartbeat);
      subscribers.delete(entry);
    };
    req.on('close', cleanup);
    req.on('error', cleanup);
    res.on('close', cleanup);
  }

  async function handleIngest(req, res) {
    if (!ingestLimiter(clientIp(req))) {
      return sendJson(res, 429, { ok: false, code: 'rate_limited' });
    }
    if (Object.keys(keys).length === 0) {
      return sendJson(res, 503, { ok: false, code: 'ingest_not_configured' });
    }

    const contentType = String(req.headers['content-type'] || '').split(';')[0].trim();
    if (contentType !== 'application/json') {
      return sendJson(res, 415, { ok: false, code: 'unsupported_content_type' });
    }

    let rawBody;
    try {
      rawBody = await readRawBody(req);
    } catch (error) {
      return sendJson(res, error.status || 400, {
        ok: false,
        code: error.status === 413 ? 'body_too_large' : 'body_read_failed'
      });
    }

    const verification = verifier({ headers: req.headers, rawBody });
    if (!verification.ok) {
      return sendJson(res, verification.status, {
        ok: false,
        code: verification.code
      });
    }

    let data;
    try {
      data = JSON.parse(rawBody.toString('utf8'));
    } catch {
      return sendJson(res, 400, { ok: false, code: 'invalid_json' });
    }

    const validation = validatePublicSnapshot(data);
    if (!validation.ok) {
      return sendJson(res, 422, {
        ok: false,
        code: validation.code,
        errors: validation.errors
      });
    }

    const result = snapshotStore.put(data);
    if (!result.ok) {
      return sendJson(res, 409, { ok: false, code: result.code });
    }

    if (!result.duplicate) {broadcast(data);}

    return sendJson(res, result.duplicate ? 200 : 201, {
      ok: true,
      duplicate: result.duplicate,
      snapshotId: data.snapshotId,
      publishedAt: data.publishedAt,
      receivedAt: new Date().toISOString()
    });
  }

  function handlePublicSnapshot(req, res) {
    const current = snapshotStore.get();
    if (!current) {
      return sendJson(
        res,
        503,
        {
          ok: false,
          code: 'initializing',
          message: 'waiting for first authenticated snapshot'
        },
        { 'Retry-After': '5', 'Access-Control-Allow-Origin': '*' }
      );
    }

    const etag = `"${current.snapshotId}"`;
    if (req.headers['if-none-match'] === etag) {
      res.writeHead(304, {
        ...SECURITY_HEADERS,
        ETag: etag,
        'Cache-Control': 'no-cache',
        'Access-Control-Allow-Origin': '*'
      });
      return res.end();
    }

    const payload = JSON.stringify(current);
    res.writeHead(200, {
      ...SECURITY_HEADERS,
      'Content-Type': 'application/json; charset=utf-8',
      'Content-Length': Buffer.byteLength(payload),
      'Cache-Control': 'no-cache',
      ETag: etag,
      'X-LCX-Snapshot-Id': current.snapshotId,
      'X-LCX-Published-At': current.publishedAt,
      'Access-Control-Allow-Origin': '*'
    });
    return res.end(payload);
  }

  function handleHealth(res) {
    const current = snapshotStore.get();
    const ageSeconds = current
      ? Math.max(0, Math.round((Date.now() - Date.parse(current.publishedAt)) / 1000))
      : null;
    sendJson(res, 200, {
      ok: true,
      hasSnapshot: Boolean(current),
      snapshotId: current?.snapshotId ?? null,
      publishedAt: current?.publishedAt ?? null,
      ageSeconds,
      subscribers: subscribers.size,
      uptimeSeconds: Math.round((Date.now() - startedAt) / 1000),
      schemaVersion: current?.schemaVersion ?? null
    });
  }

  function handleStatic(req, res, pathname) {
    const entry = staticCache.get(pathname);
    if (!entry) {
      res.writeHead(404, {
        ...SECURITY_HEADERS,
        'Content-Type': 'text/plain; charset=utf-8'
      });
      return res.end('Not found');
    }
    res.writeHead(200, {
      ...SECURITY_HEADERS,
      'Content-Type': entry.type,
      'Content-Length': entry.body.length,
      'Cache-Control': 'no-cache',
      ...(entry.type.startsWith('text/html')
        ? { 'Content-Security-Policy': CSP }
        : {})
    });
    if (req.method === 'HEAD') {return res.end();}
    return res.end(entry.body);
  }

  const server = http.createServer(async (req, res) => {
    try {
      const url = new URL(req.url || '/', 'http://localhost');
      const pathname = url.pathname;

      if (req.method === 'OPTIONS') {
        res.writeHead(204, {
          ...SECURITY_HEADERS,
          'Access-Control-Allow-Origin': '*',
          'Access-Control-Allow-Methods': 'GET, HEAD, OPTIONS',
          'Access-Control-Allow-Headers': 'If-None-Match',
          'Access-Control-Max-Age': '600'
        });
        return res.end();
      }

      if (pathname === '/api/v1/ingest/snapshot' && req.method === 'POST') {
        return await handleIngest(req, res);
      }
      if (pathname === '/api/v1/public/snapshot' && req.method === 'GET') {
        return handlePublicSnapshot(req, res);
      }
      if (pathname === '/api/v1/public/stream' && req.method === 'GET') {
        return handleStream(req, res);
      }
      if (pathname === '/api/v1/health' && req.method === 'GET') {
        return handleHealth(res);
      }
      if (pathname === '/api/v1/openapi.json' && req.method === 'GET') {
        return sendJson(res, 200, openapi, { 'Access-Control-Allow-Origin': '*' });
      }

      if (req.method === 'GET' || req.method === 'HEAD') {
        return handleStatic(req, res, pathname);
      }

      sendJson(res, 405, { ok: false, code: 'method_not_allowed' });
    } catch (error) {
      console.error('[server] unhandled request error', error);
      if (!res.headersSent) {
        sendJson(res, 500, { ok: false, code: 'internal_error' });
      } else {
        res.end();
      }
    }
  });

  server.on('clientError', (error, socket) => {
    if (socket.writable) {
      socket.end('HTTP/1.1 400 Bad Request\r\n\r\n');
    }
  });

  return { server, store: snapshotStore, subscribers, keys };
}

const isMain =
  process.argv[1] && pathToFileURL(process.argv[1]).href === import.meta.url;

if (isMain) {
  const port = Number(process.env.PORT || 8000);
  const app = createApp();
  if (Object.keys(app.keys).length === 0) {
    console.warn('[server] LCX_INGEST_KEYS is not configured; ingest will fail closed');
  }
  if (app.store.get()) {
    console.log(`[server] recovered cached snapshot ${app.store.get().snapshotId}`);
  } else {
    console.log('[server] waiting for first authenticated snapshot');
  }
  app.server.listen(port, '0.0.0.0', () => {
    console.log(`[server] listening on 0.0.0.0:${port}`);
  });

  const shutdown = (signal) => {
    console.log(`[server] ${signal} received; shutting down`);
    for (const entry of app.subscribers) {
      try {
        entry.res.end();
      } catch {
        // ignore
      }
    }
    app.server.close(() => process.exit(0));
    setTimeout(() => process.exit(0), 3000).unref();
  };
  process.on('SIGTERM', () => shutdown('SIGTERM'));
  process.on('SIGINT', () => shutdown('SIGINT'));
}
