import crypto from 'node:crypto';
import http from 'node:http';
import { createApp } from '../server.js';

export const TEST_KEY_ID = 'test-key';
export const TEST_SECRET = 'test-secret-value-0123456789abcdef';

export function fixture(overrides = {}) {
  const now = new Date().toISOString();
  return {
    schemaVersion: 'lcx_public_console_v1',
    snapshotId: crypto.randomUUID(),
    publishedAt: now,
    meta: {
      generatedAt: now,
      system: 'LCX Agent',
      boundary: 'public_read_only_projection',
      mode: 'paper',
      sources: [{ key: 'runs', label: '周期运行', asOf: now }]
    },
    status: {
      lastRun: {
        mode: 'day',
        status: 'failed',
        ok: false,
        firedAt: now,
        completedAt: now,
        durationMs: 1000,
        execution: {
          placementEnabled: false,
          outcome: 'maintenance',
          refusalCount: 0,
          blockReason: 'venue_unavailable_execution_skipped'
        },
        research: 'timed_out',
        positions: ['SPY'],
        venueClass: 'paper'
      },
      scheduler: {},
      equity: 1000,
      equityAsOf: now,
      baseline: 1000,
      baselineAsOf: now
    },
    equityHistory: [{ date: '2026-12-01', at: now, equity: 1000 }],
    account: { currency: 'USD', equity: 1000, cash: 1000, grossExposure: 0 },
    positions: [],
    fills: [],
    reconciliation: { status: 'clear', reason: null, asOf: now },
    performance: {
      startEquity: 1000,
      equity: 1000,
      totalPnl: 0,
      totalReturnPct: 0,
      peakEquity: 1000,
      peakAt: now,
      maxDrawdownPct: 0,
      asOf: now
    },
    activity: {
      runsTotal: 0,
      runs7d: 0,
      success7d: 0,
      placementDays7d: 0,
      placements7d: 0,
      intents7d: 0,
      refused7d: 0,
      fills7d: 0,
      notional7d: 0,
      firstFill: null,
      lastFill: null,
      lastPlacement: null
    },
    research: null,
    pnl: { closedCount: 0, closedRealizedPnl: 0, openCount: 0, rows: [] },
    moneyLoop: { generatedAt: now, windowDays: 14, cycles: {}, orders: {}, decisionLoop: {} },
    runs: [],
    strategy: { activeCount: 0, rules: [] },
    alpha: {
      status: 'observation',
      asOf: now,
      note: '公开市场观察，不构成交易建议',
      signals: []
    },
    market: { asOf: now, rows: [] },
    roles: {
      asOf: now,
      summary: {},
      families: [],
      hedge: {
        active: false,
        instrument: 'SPY',
        targetWeight: 0,
        netBetaBefore: 0.8,
        netBetaAfter: 0.8,
        reason: 'market trend up; book beta carried unhedged'
      },
      signedBook: { enabled: false, longGross: 0, shortGross: 0, reason: 'not requested' },
      secondOpinion: []
    },
    ...overrides
  };
}

export function signedHeaders(rawBody, { secret = TEST_SECRET, keyId = TEST_KEY_ID, timestamp = Date.now(), nonce = crypto.randomUUID() } = {}) {
  const bodyHash = crypto.createHash('sha256').update(rawBody).digest('hex');
  const signature = crypto
    .createHmac('sha256', secret)
    .update(`${timestamp}.${nonce}.${bodyHash}`)
    .digest('hex');
  return {
    'content-type': 'application/json',
    'x-lcx-key-id': keyId,
    'x-lcx-timestamp': String(timestamp),
    'x-lcx-nonce': nonce,
    'x-lcx-signature': signature
  };
}

export async function startServer(options = {}) {
  const app = createApp({
    keys: { [TEST_KEY_ID]: TEST_SECRET },
    persist: false,
    ...options
  });
  await new Promise((resolve) => app.server.listen(0, '127.0.0.1', resolve));
  const { port } = app.server.address();
  return { ...app, port, baseUrl: `http://127.0.0.1:${port}` };
}

export async function ingest(baseUrl, snapshot, options = {}) {
  const raw = JSON.stringify(snapshot);
  return fetch(`${baseUrl}/api/v1/ingest/snapshot`, {
    method: 'POST',
    headers: signedHeaders(raw, options),
    body: raw
  });
}

export function openStream(url) {
  return new Promise((resolve, reject) => {
    const events = [];
    const pending = [];
    const req = http.get(url, (res) => {
      res.setEncoding('utf8');
      let buffer = '';
      res.on('data', (chunk) => {
        buffer += chunk;
        let index;
        while ((index = buffer.indexOf('\n\n')) >= 0) {
          const raw = buffer.slice(0, index);
          buffer = buffer.slice(index + 2);
          const event = parseEvent(raw);
          if (!event) {continue;}
          events.push(event);
          for (let i = pending.length - 1; i >= 0; i -= 1) {
            if (pending[i].predicate(event)) {
              pending[i].resolve(event);
              pending.splice(i, 1);
            }
          }
        }
      });
      resolve({
        req,
        res,
        events,
        waitFor(predicate, timeoutMs = 3000) {
          const found = events.find(predicate);
          if (found) {return Promise.resolve(found);}
          return new Promise((waitResolve, waitReject) => {
            const timer = setTimeout(
              () => waitReject(new Error('SSE wait timeout')),
              timeoutMs
            );
            pending.push({
              predicate,
              resolve: (event) => {
                clearTimeout(timer);
                waitResolve(event);
              }
            });
          });
        }
      });
    });
    req.on('error', reject);
  });
}

function parseEvent(raw) {
  const lines = raw.split('\n');
  let event = 'message';
  let data = '';
  let id = '';
  for (const line of lines) {
    if (line.startsWith(':')) {continue;}
    if (line.startsWith('event:')) {event = line.slice(6).trim();}
    else if (line.startsWith('data:')) {data += line.slice(5).trim();}
    else if (line.startsWith('id:')) {id = line.slice(3).trim();}
  }
  if (!data) {return null;}
  let parsed = data;
  try {
    parsed = JSON.parse(data);
  } catch {
    // keep string data
  }
  return { event, data: parsed, id };
}
