import fs from 'node:fs';
import path from 'node:path';
import crypto from 'node:crypto';
import { NAME_RE } from './config.js';

const SECRET_NAME_RE = /^[a-z][a-z0-9-]{0,30}[a-z0-9]$/;
const SHARED = '_shared';
const MAX_VALUE = 8192;
const err = (status, message) => Object.assign(new Error(message), { status });

export function createVault(cfg) {
  const file = (scope, name) => {
    if (typeof scope !== 'string' || (scope !== SHARED && !NAME_RE.test(scope))) throw err(400, 'bad scope');
    if (typeof name !== 'string' || !SECRET_NAME_RE.test(name)) throw err(400, 'bad name');
    return path.join(cfg.secrets, scope, name);
  };
  return { path: file, has: (scope, name) => fs.statSync(file(scope, name), { throwIfNoEntry: false })?.isFile() ?? false };
}

export function createVaultFeature({ cfg, engine }) {
  const vault = createVault(cfg);
  const known = scope => scope === SHARED || engine.names().includes(scope);
  const list = scope => {
    const dir = path.join(cfg.secrets, scope);
    try {
      return fs.readdirSync(dir, { withFileTypes: true }).filter(d => d.isFile() && SECRET_NAME_RE.test(d.name)).map(d => d.name).sort().flatMap(name => {
        try { return [{ name, updatedAt: fs.statSync(path.join(dir, name)).mtime.toISOString() }]; } catch { return []; }
      });
    } catch { return []; }
  };
  // Only the fs error code is logged, never its text: the client gets a fixed message and the value goes nowhere.
  const write = (scope, name, file, value) => {
    const dir = path.dirname(file);
    const tmp = path.join(dir, `.tmp-${crypto.randomBytes(6).toString('hex')}`);
    try {
      fs.mkdirSync(dir, { recursive: true, mode: 0o700 });
      fs.chmodSync(dir, 0o700); // mkdir leaves an existing dir as it is
      const fd = fs.openSync(tmp, 'wx', 0o600);
      try {
        const buf = Buffer.from(value);
        // writeSync is a single write(2): a short count must fail before the rename replaces the old secret
        if (fs.writeSync(fd, buf) !== buf.length) throw Object.assign(new Error('short write'), { code: 'ESHORT' });
        fs.fsyncSync(fd);
      } finally { fs.closeSync(fd); }
      fs.renameSync(tmp, file);
    } catch (e) {
      console.error(`vault: write failed for ${scope}/${name}: ${e.code}`);
      try { fs.unlinkSync(tmp); } catch { /* not created */ }
      throw err(500, 'could not store secret');
    }
  };

  return {
    name: 'vault',
    async route(ctx) {
      const { seg, method, body } = ctx;
      if (seg[0] !== 'secrets') return false;
      if (method === 'GET' && seg.length === 1) {
        const bots = {};
        for (const n of engine.names()) bots[n] = list(n);
        ctx.send(200, { shared: list(SHARED), bots });
        return true;
      }
      const del = seg.length === 2 && seg[1] === 'delete';
      if (method !== 'POST' || !(seg.length === 1 || del)) return false;
      const { scope, name, value } = body;
      if (!known(scope)) ctx.fail(400, 'bad scope');
      const file = vault.path(scope, name);
      if (del) {
        if (scope === SHARED && name === 'claude-token') ctx.fail(409, 'claude-token cannot be deleted');
        try { fs.unlinkSync(file); } catch (e) {
          if (e.code === 'ENOENT') ctx.fail(404, 'not found');
          console.error(`vault: delete failed for ${scope}/${name}: ${e.code}`);
          ctx.fail(500, 'could not delete secret');
        }
        ctx.send(200, { ok: true });
        return true;
      }
      if (typeof value !== 'string' || !value || value.includes('\0') || Buffer.byteLength(value) > MAX_VALUE) ctx.fail(400, 'bad value');
      write(scope, name, file, value);
      ctx.send(200, { ok: true });
      return true;
    },
  };
}
