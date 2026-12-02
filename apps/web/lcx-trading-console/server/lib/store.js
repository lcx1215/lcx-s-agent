import fs from 'node:fs';
import path from 'node:path';
import { validatePublicSnapshot } from './validate.js';

const defaultCacheFile = () =>
  path.join(process.env.TMPDIR || '/tmp', 'lcx-console', 'snapshot.json');

/**
 * Latest-snapshot store.
 *
 * The platform filesystem is temporary. This store is intentionally a cache,
 * not a database: on restart it can recover from the cache file when one is
 * still present, otherwise it reports "initializing" until the local system
 * pushes again. It never invents or serves an older fallback as live data.
 */
export class SnapshotStore {
  constructor({ cacheFile = defaultCacheFile(), persist = true } = {}) {
    this.cacheFile = cacheFile;
    this.persistEnabled = persist;
    this.current = null;
  }

  loadCache() {
    if (!this.persistEnabled) {return false;}
    try {
      const raw = fs.readFileSync(this.cacheFile, 'utf8');
      const data = JSON.parse(raw);
      const result = validatePublicSnapshot(data, { checkClock: false });
      if (!result.ok) {
        console.warn(`[store] cache rejected: ${result.errors?.join(', ')}`);
        return false;
      }
      this.current = data;
      return true;
    } catch {
      return false;
    }
  }

  get() {
    return this.current;
  }

  put(snapshot) {
    if (this.current) {
      if (snapshot.snapshotId === this.current.snapshotId) {
        return { ok: true, duplicate: true };
      }
      const incoming = Date.parse(snapshot.publishedAt);
      const current = Date.parse(this.current.publishedAt);
      if (Number.isFinite(incoming) && Number.isFinite(current) && incoming <= current) {
        return { ok: false, code: 'stale_snapshot' };
      }
    }

    this.current = snapshot;
    const persisted = this.persist();
    return { ok: true, duplicate: false, persisted };
  }

  persist() {
    if (!this.persistEnabled) {return false;}
    try {
      fs.mkdirSync(path.dirname(this.cacheFile), { recursive: true });
      const tmp = `${this.cacheFile}.${process.pid}.tmp`;
      fs.writeFileSync(tmp, JSON.stringify(this.current));
      fs.renameSync(tmp, this.cacheFile);
      return true;
    } catch (error) {
      console.warn(`[store] cache write failed: ${error.message}`);
      return false;
    }
  }
}
