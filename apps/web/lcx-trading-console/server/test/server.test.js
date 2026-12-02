import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import {
  fixture,
  ingest,
  openStream,
  signedHeaders,
  startServer
} from './helpers.js';

void test('serves the static frontend with a strict CSP', async (t) => {
  const publicDir = fs.mkdtempSync(path.join(os.tmpdir(), 'lcx-console-public-'));
  fs.writeFileSync(path.join(publicDir, 'index.html'), '<!doctype html><title>ok</title>');
  t.after(() => fs.rmSync(publicDir, { recursive: true, force: true }));

  const { server, baseUrl } = await startServer({ publicDir });
  t.after(() => new Promise((resolve) => server.close(resolve)));

  const res = await fetch(`${baseUrl}/`);
  assert.equal(res.status, 200);
  assert.match(res.headers.get('content-security-policy') || '', /default-src 'self'/);
  assert.equal(await res.text(), '<!doctype html><title>ok</title>');
});

void test('accepts, serves, deduplicates and rejects snapshots', async (t) => {
  const { server, baseUrl } = await startServer();
  t.after(() => new Promise((resolve) => server.close(resolve)));

  const initial = fixture();
  const accepted = await ingest(baseUrl, initial);
  assert.equal(accepted.status, 201);
  const acceptedBody = await accepted.json();
  assert.equal(acceptedBody.snapshotId, initial.snapshotId);

  const latest = await fetch(`${baseUrl}/api/v1/public/snapshot`);
  assert.equal(latest.status, 200);
  assert.equal(latest.headers.get('x-lcx-snapshot-id'), initial.snapshotId);
  const latestBody = await latest.json();
  assert.equal(latestBody.schemaVersion, 'lcx_public_console_v1');

  const duplicate = await ingest(baseUrl, initial);
  assert.equal(duplicate.status, 200);
  assert.equal((await duplicate.json()).duplicate, true);

  const stale = fixture({
    publishedAt: new Date(Date.now() - 60 * 1000).toISOString()
  });
  const staleResponse = await ingest(baseUrl, stale);
  assert.equal(staleResponse.status, 409);
  assert.equal((await staleResponse.json()).code, 'stale_snapshot');

  const bad = await ingest(baseUrl, fixture(), { secret: 'wrong-secret-value-0123456789' });
  assert.equal(bad.status, 401);
  assert.equal((await bad.json()).code, 'invalid_signature');

  const invalid = fixture();
  invalid.status.accountId = '1234567';
  const invalidResponse = await ingest(baseUrl, invalid);
  assert.equal(invalidResponse.status, 422);
  assert.equal((await invalidResponse.json()).code, 'invalid_snapshot');
});

void test('rejects replayed nonces', async (t) => {
  const { server, baseUrl } = await startServer();
  t.after(() => new Promise((resolve) => server.close(resolve)));

  const snapshot = fixture();
  const raw = JSON.stringify(snapshot);
  const headers = signedHeaders(raw, { nonce: 'replay-nonce-0001' });

  const first = await fetch(`${baseUrl}/api/v1/ingest/snapshot`, {
    method: 'POST',
    headers,
    body: raw
  });
  assert.equal(first.status, 201);

  const second = await fetch(`${baseUrl}/api/v1/ingest/snapshot`, {
    method: 'POST',
    headers,
    body: raw
  });
  assert.equal(second.status, 401);
  assert.equal((await second.json()).code, 'replayed_nonce');
});

void test('streams accepted snapshots over SSE', async (t) => {
  const { server, baseUrl } = await startServer();
  const stream = await openStream(`${baseUrl}/api/v1/public/stream`);
  t.after(() => {
    stream.req.destroy();
    return new Promise((resolve) => server.close(resolve));
  });

  const first = fixture();
  assert.equal((await ingest(baseUrl, first)).status, 201);
  const initialEvent = await stream.waitFor(
    (event) => event.event === 'snapshot' && event.id === first.snapshotId
  );
  assert.equal(initialEvent.data.snapshotId, first.snapshotId);

  const second = fixture({
    publishedAt: new Date(Date.now() + 1000).toISOString()
  });
  assert.equal((await ingest(baseUrl, second)).status, 201);
  const updateEvent = await stream.waitFor(
    (event) => event.event === 'snapshot' && event.id === second.snapshotId
  );
  assert.equal(updateEvent.data.snapshotId, second.snapshotId);
});

void test('reports health and the OpenAPI document', async (t) => {
  const { server, baseUrl } = await startServer();
  t.after(() => new Promise((resolve) => server.close(resolve)));

  const healthBefore = await fetch(`${baseUrl}/api/v1/health`);
  assert.equal(healthBefore.status, 200);
  assert.equal((await healthBefore.json()).hasSnapshot, false);

  await ingest(baseUrl, fixture());

  const health = await fetch(`${baseUrl}/api/v1/health`);
  const healthBody = await health.json();
  assert.equal(healthBody.hasSnapshot, true);
  assert.equal(healthBody.schemaVersion, 'lcx_public_console_v1');

  const spec = await fetch(`${baseUrl}/api/v1/openapi.json`);
  assert.equal(spec.status, 200);
  assert.equal((await spec.json()).openapi, '3.1.0');
});
