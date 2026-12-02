import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';

const publicDir = path.resolve(
  path.dirname(fileURLToPath(import.meta.url)),
  '../../public'
);

void test('every DOM id used by app.js exists in index.html', () => {
  const script = fs.readFileSync(path.join(publicDir, 'app.js'), 'utf8');
  const html = fs.readFileSync(path.join(publicDir, 'index.html'), 'utf8');
  const used = new Set(
    [...script.matchAll(/\$\('#([A-Za-z0-9_-]+)'\)/g)].map((match) => match[1])
  );
  const defined = new Set(
    [...html.matchAll(/id="([^"]+)"/g)].map((match) => match[1])
  );
  const missing = [...used].filter((id) => !defined.has(id));
  assert.deepEqual(missing, []);
});
