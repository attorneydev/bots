import fs from 'node:fs';
import path from 'node:path';
import { randomUUID } from 'node:crypto';

// now may return either epoch milliseconds or a Date.
export function createCooldowns({ file, legacyFile, now = Date.now, holdMs, maxHoldMs, onError = () => {} }) {
  let values;
  const clock = () => Number(now());
  const report = (error) => { try { onError(error); } catch {} };
  function read(name) {
    try { return JSON.parse(fs.readFileSync(name, 'utf8')); }
    catch (error) { if (error.code !== 'ENOENT') report(error); return null; }
  }
  function persist() {
    const tmp = `${file}.${randomUUID()}.tmp`;
    try {
      fs.mkdirSync(path.dirname(file), { recursive: true });
      fs.writeFileSync(tmp, JSON.stringify(values), { mode: 0o600, flag: 'wx' });
      fs.renameSync(tmp, file);
    } catch (error) {
      try { fs.unlinkSync(tmp); } catch {}
      report(error);
    }
  }
  function load() {
    if (values) return;
    values = Object.create(null);
    const data = read(file);
    if (data && typeof data === 'object' && !Array.isArray(data)) {
      for (const [key, value] of Object.entries(data)) {
        if (typeof value === 'number' && Number.isFinite(value)) values[key] = value;
      }
    } else if (data === null && legacyFile && !fs.existsSync(file)) {
      const legacy = read(legacyFile);
      const until = typeof legacy?.until === 'string' ? Date.parse(legacy.until) : NaN;
      const time = clock();
      if (Number.isFinite(until) && until > time) values.claude = Math.min(until, time + holdMs);
      if (legacy && typeof legacy === 'object') persist();
    }
  }
  function prune() {
    load();
    const time = clock();
    let changed = false;
    for (const key of Object.keys(values)) if (values[key] <= time) { delete values[key]; changed = true; }
    if (changed) persist();
  }
  return {
    until(poolId) { prune(); return values[poolId] ?? 0; },
    set(poolId, resetAt) {
      prune();
      const time = clock();
      const parsed = resetAt instanceof Date ? resetAt.getTime() : typeof resetAt === 'string' ? Date.parse(resetAt) : resetAt;
      const candidate = Number.isFinite(parsed) && parsed > time ? Math.min(parsed, time + maxHoldMs) : time + holdMs;
      values[poolId] = Math.max(values[poolId] ?? 0, candidate);
      persist();
      return values[poolId];
    },
    next() { prune(); const all = Object.values(values); return all.length ? Math.min(...all) : 0; },
    active() { prune(); return { ...values }; },
  };
}
