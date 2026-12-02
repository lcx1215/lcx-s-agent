import crypto from 'node:crypto';

/**
 * Parse ingest keys from LCX_INGEST_KEYS.
 * Supported forms:
 *   {"key-id":"secret","key-id-2":"secret-2"}
 *   "key-id:secret"                  (single key, compatibility)
 */
export function parseIngestKeys(raw) {
  if (!raw || typeof raw !== 'string') {return {};}
  try {
    const parsed = JSON.parse(raw);
    if (parsed && typeof parsed === 'object' && !Array.isArray(parsed)) {
      const out = {};
      for (const [keyId, secret] of Object.entries(parsed)) {
        if (typeof keyId === 'string' && typeof secret === 'string' && secret.length >= 16) {
          out[keyId] = secret;
        }
      }
      return out;
    }
  } catch {
    // fall through to key-id:secret
  }
  const idx = raw.indexOf(':');
  if (idx > 0) {
    const keyId = raw.slice(0, idx);
    const secret = raw.slice(idx + 1);
    if (keyId && secret.length >= 16) {return { [keyId]: secret };}
  }
  return {};
}

export function createIngestVerifier({
  keys = {},
  toleranceSeconds = 300,
  maxNonces = 10000
} = {}) {
  const seen = new Map();
  const toleranceMs = toleranceSeconds * 1000;

  const prune = (now) => {
    for (const [nonce, expiry] of seen) {
      if (expiry <= now) {seen.delete(nonce);}
    }
  };

  return function verify({ headers, rawBody }) {
    const keyId = headers['x-lcx-key-id'];
    const timestamp = headers['x-lcx-timestamp'];
    const nonce = headers['x-lcx-nonce'];
    const signature = headers['x-lcx-signature'];

    if (!keyId || !timestamp || !nonce || !signature) {
      return { ok: false, status: 401, code: 'missing_signature_headers' };
    }
    const secret = keys[keyId];
    if (!secret) {
      return { ok: false, status: 401, code: 'unknown_key_id' };
    }

    const ts = Number(timestamp);
    if (!Number.isFinite(ts)) {
      return { ok: false, status: 401, code: 'invalid_timestamp' };
    }
    const now = Date.now();
    if (Math.abs(now - ts) > toleranceMs) {
      return { ok: false, status: 401, code: 'timestamp_out_of_window' };
    }
    if (!/^[A-Za-z0-9._:-]{8,128}$/.test(nonce)) {
      return { ok: false, status: 401, code: 'invalid_nonce' };
    }

    const bodyHash = crypto.createHash('sha256').update(rawBody).digest('hex');
    const expected = crypto
      .createHmac('sha256', secret)
      .update(`${timestamp}.${nonce}.${bodyHash}`)
      .digest();

    let provided;
    try {
      provided = Buffer.from(signature, 'hex');
    } catch {
      return { ok: false, status: 401, code: 'invalid_signature' };
    }
    if (provided.length !== expected.length || !crypto.timingSafeEqual(provided, expected)) {
      return { ok: false, status: 401, code: 'invalid_signature' };
    }

    const nonceKey = `${keyId}:${nonce}`;
    if (seen.has(nonceKey)) {
      return { ok: false, status: 401, code: 'replayed_nonce' };
    }
    if (seen.size >= maxNonces) {prune(now);}
    seen.set(nonceKey, ts + toleranceMs + 60000);

    return { ok: true, keyId };
  };
}

export function createRateLimiter({ limit = 60, windowMs = 60000 } = {}) {
  const buckets = new Map();
  return function allow(key) {
    const now = Date.now();
    const current = buckets.get(key);
    if (!current || current.resetAt <= now) {
      buckets.set(key, { count: 1, resetAt: now + windowMs });
      return true;
    }
    if (current.count >= limit) {return false;}
    current.count += 1;
    return true;
  };
}

export function signPayload({ secret, rawBody, timestamp, nonce }) {
  const bodyHash = crypto.createHash('sha256').update(rawBody).digest('hex');
  return crypto
    .createHmac('sha256', secret)
    .update(`${timestamp}.${nonce}.${bodyHash}`)
    .digest('hex');
}
