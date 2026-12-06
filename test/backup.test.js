import { test } from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { execFileSync, spawnSync } from 'node:child_process';

function fixture(t) {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), 'bk-'));
  t.after(() => fs.rmSync(root, { recursive: true, force: true }));
  const home = path.join(root, 'home'), data = path.join(root, 'data'), out = path.join(root, 'backup');
  const w = (p, c = 'x') => { fs.mkdirSync(path.dirname(p), { recursive: true }); fs.writeFileSync(p, c); };
  w(path.join(home, '_common.md'));
  w(path.join(home, 'alpha/bot.json'), '{"description":"a"}');
  w(path.join(home, '_trash/old/bot.json'), '{"description":"o"}');
  for (const f of ['alpha/memory/note.md', 'alpha/claude/x.json', 'alpha/chrome/Cookies', 'alpha/work.txt',
    '_server/schedules/alpha.json', '_server/runs/alpha/r.json']) w(path.join(data, f));
  w(path.join(root, 'bots-secrets/_shared/t'));
  fs.mkdirSync(out);
  return { home, data, out, w, env: { ...process.env, BOTS_HOME: home, BOTS_DATA: data, BOTS_BACKUP_DIR: out } };
}

test('backup excludes secrets, claude and chrome', (t) => {
  const f = fixture(t);
  execFileSync('bash', ['deploy/backup.sh'], { env: f.env });
  const files = fs.readdirSync(path.join(f.out, 'daily'));
  assert.equal(files.length, 1);
  const list = execFileSync('tar', ['-tzf', path.join(f.out, 'daily', files[0])], { encoding: 'utf8' });
  for (const s of ['alpha/memory/note.md', '_server/schedules/alpha.json', '_trash/old/bot.json']) assert.ok(list.includes(s), s);
  for (const s of ['/claude/', '/chrome/', 'work.txt', '_server/runs', 'bots-secrets']) assert.ok(!list.includes(s), s);
});

test('backup: bot named claude is fine; forbidden dir in archive is rejected', (t) => {
  const f = fixture(t);
  fs.mkdirSync(path.join(f.home, 'claude'));
  fs.writeFileSync(path.join(f.home, 'claude/bot.json'), '{"description":"c"}');
  f.w(path.join(f.data, 'claude/memory/m.md'));
  execFileSync('bash', ['deploy/backup.sh'], { env: f.env });
  const arc = path.join(f.out, 'daily', fs.readdirSync(path.join(f.out, 'daily'))[0]);
  assert.ok(execFileSync('tar', ['-tzf', arc], { encoding: 'utf8' }).includes('claude/memory/m.md'));

  const g = fixture(t);
  // the gate only trips on content that should never be there; a secrets-named path in memory stands in for it
  g.w(path.join(g.data, 'yy/memory/bots-secrets/t'));
  const r = spawnSync('bash', ['deploy/backup.sh'], { env: g.env });
  assert.equal(r.status, 1);
  assert.deepEqual(fs.readdirSync(path.join(g.out, 'daily')), []);
});

test('verify passes on a fresh backup and fails when a bot is missing', (t) => {
  const f = fixture(t);
  execFileSync('bash', ['deploy/backup.sh'], { env: f.env });
  const r = spawnSync('bash', ['deploy/verify-backup.sh'], { env: f.env, encoding: 'utf8' });
  assert.equal(r.status, 0, r.stdout + r.stderr);
  assert.match(r.stdout, /RESTORE VERIFIED \(1 bots\)/);
  fs.mkdirSync(path.join(f.home, 'beta'));
  fs.writeFileSync(path.join(f.home, 'beta/bot.json'), '{"description":"b"}');
  const r2 = spawnSync('bash', ['deploy/verify-backup.sh'], { env: f.env, encoding: 'utf8' });
  assert.equal(r2.status, 1);
  assert.match(r2.stdout, /bot listesi farklı/);
});

test('verify: no archives exits non-zero with message', (t) => {
  const f = fixture(t);
  const r = spawnSync('bash', ['deploy/verify-backup.sh'], { env: f.env, encoding: 'utf8' });
  assert.equal(r.status, 1);
  assert.match(r.stderr, /yedek bulunamadı/);
});
