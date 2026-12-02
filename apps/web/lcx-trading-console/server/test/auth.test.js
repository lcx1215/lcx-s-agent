import test from 'node:test';
import assert from 'node:assert/strict';
import {
  parseIngestKeys,
  createIngestVerifier,
  signPayload
} from '../lib/auth.js';

const SECRET = 'test-secret-value-0123456789abcdef';
const KEY_ID = 'test-key';

function headersFor(rawBody, { timestamp = Date.now(), nonce = 'nonce-12345678' } = {}) {
  return {
    'x-lcx-key-id': KEY_ID,
    'x-lcx-timestamp': String(timestamp),
    'x-lcx-nonce': nonce,
    'x-lcx-signature': signPayload({ secret: SECRET, rawBody, timestamp, nonce })
  };
}

void test('parseIngestKeys accepts JSON and key:secret forms', () => {
  assert.deepEqual(parseIngestKeys(`{"${KEY_ID}":"${SECRET}"}`), { [KEY_ID]: SECRET });
  assert.deepEqual(parseIngestKeys(`${KEY_ID}:${SECRET}`), { [KEY_ID]: SECRET });
  assert.deepEqual(parseIngestKeys(''), {});
  assert.deepEqual(parseIngestKeys('short:secret'), {});
});

void test('verifier accepts a valid signature once', () => {
  const verify = createIngestVerifier({ keys: { [KEY_ID]: SECRET } });
  const rawBody = Buffer.from(JSON.stringify({ hello: 'world' }));
  const result = verify({ headers: headersFor(rawBody), rawBody });
  assert.equal(result.ok, true);
  assert.equal(result.keyId, KEY_ID);
});

void test('verifier rejects tampering, stale timestamps, unknown keys and replays', () => {
  const verify = createIngestVerifier({ keys: { [KEY_ID]: SECRET } });
  const rawBody = Buffer.from(JSON.stringify({ hello: 'world' }));

  const tampered = verify({
    headers: headersFor(rawBody),
    rawBody: Buffer.from(JSON.stringify({ hello: 'tampered' }))
  });
  assert.equal(tampered.ok, false);
  assert.equal(tampered.code, 'invalid_signature');

  const stale = verify({
    headers: headersFor(rawBody, { timestamp: Date.now() - 10 * 60 * 1000 }),
    rawBody
  });
  assert.equal(stale.ok, false);
  assert.equal(stale.code, 'timestamp_out_of_window');

  const unknown = verify({
    headers: { ...headersFor(rawBody), 'x-lcx-key-id': 'missing-key' },
    rawBody
  });
  assert.equal(unknown.ok, false);
  assert.equal(unknown.code, 'unknown_key_id');

  const headers = headersFor(rawBody, { nonce: 'single-use-nonce' });
  assert.equal(verify({ headers, rawBody }).ok, true);
  const replay = verify({ headers, rawBody });
  assert.equal(replay.ok, false);
  assert.equal(replay.code, 'replayed_nonce');
});
