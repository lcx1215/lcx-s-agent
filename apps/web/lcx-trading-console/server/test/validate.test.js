import test from 'node:test';
import assert from 'node:assert/strict';
import { validatePublicSnapshot } from '../lib/validate.js';
import { fixture } from './helpers.js';

void test('accepts the canonical public projection', () => {
  const result = validatePublicSnapshot(fixture());
  assert.equal(result.ok, true, JSON.stringify(result.errors));
});

void test('rejects unknown top-level fields', () => {
  const data = fixture({ extra: true });
  const result = validatePublicSnapshot(data);
  assert.equal(result.ok, false);
  assert.match(result.errors.join(','), /unknown_field/);
});

void test('rejects internal keys anywhere in the payload', () => {
  const data = fixture();
  data.status.accountId = '1234567';
  const result = validatePublicSnapshot(data);
  assert.equal(result.ok, false);
  assert.match(result.errors.join(','), /forbidden_key/);
});

void test('rejects local paths and broker identifiers in strings', () => {
  const data = fixture();
  data.meta.system = '/Users/owner/private';
  const result = validatePublicSnapshot(data);
  assert.equal(result.ok, false);
  assert.match(result.errors.join(','), /forbidden_value/);

  const broker = fixture();
  broker.meta.boundary = 'moomoo internal';
  const resultBroker = validatePublicSnapshot(broker);
  assert.equal(resultBroker.ok, false);
  assert.match(resultBroker.errors.join(','), /forbidden_value/);
});

void test('rejects snapshots outside the ingest clock window', () => {
  const data = fixture({
    publishedAt: new Date(Date.now() - 60 * 60 * 1000).toISOString()
  });
  const result = validatePublicSnapshot(data);
  assert.equal(result.ok, false);
  assert.match(result.errors.join(','), /outside_clock_window/);

  const cached = validatePublicSnapshot(data, { checkClock: false });
  assert.equal(cached.ok, true, JSON.stringify(cached.errors));
});

void test('rejects missing sections', () => {
  const data = fixture();
  delete data.strategy;
  const result = validatePublicSnapshot(data);
  assert.equal(result.ok, false);
  assert.match(result.errors.join(','), /strategy/);
});

void test('accepts the hedge, signed-book and second-opinion roster fields', () => {
  const data = fixture();
  data.roles.hedge = {
    active: true,
    instrument: 'SPY',
    targetWeight: 0.08,
    netBetaBefore: 0.8,
    netBetaAfter: 0.3,
    reason: 'market trend down; hedge sized to beta'
  };
  data.roles.secondOpinion = [
    { instrument: 'IWM', side: 'buy', verdict: 'unproven_disagreement', reason: 'second opinion not yet earning influence' }
  ];
  const result = validatePublicSnapshot(data);
  assert.equal(result.ok, true, JSON.stringify(result.errors));
});

void test('still rejects a forbidden key nested inside the roster fields', () => {
  const data = fixture();
  data.roles.secondOpinion = [{ instrument: 'IWM', reasons: ['leaked internal note'] }];
  const result = validatePublicSnapshot(data);
  assert.equal(result.ok, false);
  assert.match(result.errors.join(','), /forbidden_key/);
});
