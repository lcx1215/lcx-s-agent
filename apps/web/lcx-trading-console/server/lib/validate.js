const TOP_LEVEL_KEYS = new Set([
  'schemaVersion',
  'snapshotId',
  'publishedAt',
  'meta',
  'status',
  'account',
  'positions',
  'fills',
  'reconciliation',
  'performance',
  'activity',
  'research',
  'equityHistory',
  'pnl',
  'moneyLoop',
  'runs',
  'strategy',
  'alpha',
  'market',
  'roles'
]);

const FORBIDDEN_KEYS = new Set([
  'accountid',
  'account_id',
  'apikey',
  'api_key',
  'secret',
  'token',
  'password',
  'authorization',
  'credential',
  'credentials',
  'prompt',
  'thesis',
  'chainofthought',
  'internalnotes',
  'filepath',
  'runid',
  'reasons'
]);

const FORBIDDEN_STRINGS = [
  /\/Users\//i,
  /state\/finance/i,
  /localhost/i,
  /127\.0\.0\.1/,
  /\bmoomoo\b/i,
  /\balpaca\b/i,
  /\bfutu\b/i,
  /\bibkr\b/i,
  /\baccount[_-]?id\b/i,
  /\bsk-[A-Za-z0-9]{8,}/
];

const LIMITS = {
  equityHistory: 2000,
  positions: 100,
  fills: 50,
  runs: 50,
  pnlRows: 100,
  strategyRules: 100,
  alphaSignals: 200,
  marketRows: 200,
  sources: 50
};

const isObject = (value) =>
  value !== null && typeof value === 'object' && !Array.isArray(value);

const isIso = (value) =>
  typeof value === 'string' && value.length >= 10 && Number.isFinite(Date.parse(value));

function scan(value, path, errors, depth) {
  if (depth > 12) {
    errors.push(`${path}:max_depth_exceeded`);
    return;
  }
  if (Array.isArray(value)) {
    for (let i = 0; i < value.length; i += 1) {
      scan(value[i], `${path}[${i}]`, errors, depth + 1);
    }
    return;
  }
  if (isObject(value)) {
    for (const [key, child] of Object.entries(value)) {
      if (key.length > 128) {errors.push(`${path}.${key}:key_too_long`);}
      if (FORBIDDEN_KEYS.has(key.toLowerCase())) {
        errors.push(`${path}.${key}:forbidden_key`);
      }
      scan(child, `${path}.${key}`, errors, depth + 1);
    }
    return;
  }
  if (typeof value === 'string') {
    if (value.length > 4000) {errors.push(`${path}:string_too_long`);}
    for (const pattern of FORBIDDEN_STRINGS) {
      if (pattern.test(value)) {errors.push(`${path}:forbidden_value`);}
    }
  }
}

export function validatePublicSnapshot(data, { now = Date.now(), checkClock = true } = {}) {
  const errors = [];

  if (!isObject(data)) {
    return { ok: false, code: 'invalid_snapshot', errors: ['root:not_object'] };
  }
  for (const key of Object.keys(data)) {
    if (!TOP_LEVEL_KEYS.has(key)) {errors.push(`root.${key}:unknown_field`);}
  }
  if (data.schemaVersion !== 'lcx_public_console_v1') {
    errors.push('root.schemaVersion:unsupported');
  }
  if (
    typeof data.snapshotId !== 'string' ||
    !/^[A-Za-z0-9._:-]{8,128}$/.test(data.snapshotId)
  ) {
    errors.push('root.snapshotId:invalid');
  }
  if (!isIso(data.publishedAt)) {
    errors.push('root.publishedAt:invalid');
  } else if (checkClock) {
    const published = Date.parse(data.publishedAt);
    if (Math.abs(now - published) > 30 * 60 * 1000) {
      errors.push('root.publishedAt:outside_clock_window');
    }
  }

  for (const key of ['meta', 'status', 'account', 'performance', 'activity', 'pnl', 'moneyLoop', 'strategy', 'alpha', 'market', 'roles', 'reconciliation']) {
    if (!isObject(data[key])) {errors.push(`root.${key}:not_object`);}
  }
  if (data.research !== null && !isObject(data.research)) {
    errors.push('root.research:not_object');
  }
  if (!('research' in data)) {errors.push('root.research:missing');}
  for (const key of ['equityHistory', 'positions', 'fills', 'runs']) {
    if (!Array.isArray(data[key])) {errors.push(`root.${key}:not_array`);}
  }
  if (!isObject(data.meta)) {errors.push('root.meta:missing');}
  if (isObject(data.meta)) {
    if (!isIso(data.meta.generatedAt)) {errors.push('root.meta.generatedAt:invalid');}
    if (!Array.isArray(data.meta.sources)) {errors.push('root.meta.sources:not_array');}
  }
  if (isObject(data.status) && !isObject(data.status.lastRun)) {
    errors.push('root.status.lastRun:not_object');
  }
  if (isObject(data.strategy) && !Array.isArray(data.strategy.rules)) {
    errors.push('root.strategy.rules:not_array');
  }
  if (isObject(data.alpha) && !Array.isArray(data.alpha.signals)) {
    errors.push('root.alpha.signals:not_array');
  }
  if (isObject(data.market) && !Array.isArray(data.market.rows)) {
    errors.push('root.market.rows:not_array');
  }

  if (Array.isArray(data.equityHistory) && data.equityHistory.length > LIMITS.equityHistory) {
    errors.push('root.equityHistory:too_many');
  }
  if (Array.isArray(data.positions) && data.positions.length > LIMITS.positions) {
    errors.push('root.positions:too_many');
  }
  if (Array.isArray(data.fills) && data.fills.length > LIMITS.fills) {
    errors.push('root.fills:too_many');
  }
  if (Array.isArray(data.runs) && data.runs.length > LIMITS.runs) {
    errors.push('root.runs:too_many');
  }
  if (isObject(data.pnl) && Array.isArray(data.pnl.rows) && data.pnl.rows.length > LIMITS.pnlRows) {
    errors.push('root.pnl.rows:too_many');
  }
  if (isObject(data.strategy) && Array.isArray(data.strategy.rules) && data.strategy.rules.length > LIMITS.strategyRules) {
    errors.push('root.strategy.rules:too_many');
  }
  if (isObject(data.alpha) && Array.isArray(data.alpha.signals) && data.alpha.signals.length > LIMITS.alphaSignals) {
    errors.push('root.alpha.signals:too_many');
  }
  if (isObject(data.market) && Array.isArray(data.market.rows) && data.market.rows.length > LIMITS.marketRows) {
    errors.push('root.market.rows:too_many');
  }
  if (isObject(data.meta) && Array.isArray(data.meta.sources) && data.meta.sources.length > LIMITS.sources) {
    errors.push('root.meta.sources:too_many');
  }

  scan(data, 'root', errors, 0);

  if (errors.length > 0) {
    return { ok: false, code: 'invalid_snapshot', errors: errors.slice(0, 20) };
  }
  return { ok: true };
}
