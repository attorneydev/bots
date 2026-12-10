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
  for (const f of ['alpha/memory/note.md', 'alpha/claude/x.json', 'alpha/chrome/Cookies', 'alpha/work.txt', 'alpha/node_modules/m/i.js',
    'alpha/project/app/x.js', '_server/schedules/alpha.json', '_server/runs/alpha/r.json', '_server/push/vapid.json', '_tools/ha/manifest.json', 'alpha/.config/tool/login.yml']) w(path.join(data, f));
  w(path.join(root, 'bots-secrets/_shared/t'));
  fs.mkdirSync(out);
  return { home, data, out, w, env: { ...process.env, BOTS_HOME: home, BOTS_DATA: data, BOTS_BACKUP_DIR: out } };
}

test('backup keeps bot work and chat history; excludes secrets, claude, chrome, push keys and rebuildable dirs', (t) => {
  const f = fixture(t);
  execFileSync('bash', ['deploy/backup.sh'], { env: f.env });
  const files = fs.readdirSync(path.join(f.out, 'daily'));
  assert.equal(files.length, 1);
  const list = execFileSync('tar', ['-tzf', path.join(f.out, 'daily', files[0])], { encoding: 'utf8' });
  for (const s of ['alpha/memory/note.md', 'alpha/work.txt', '_server/schedules/alpha.json', '_server/runs/alpha/r.json', '_tools/ha/manifest.json', '_trash/old/bot.json']) assert.ok(list.includes(s), s);
  for (const s of ['/claude/', '/chrome/', 'node_modules', 'alpha/project', '_server/push', 'alpha/.config', 'bots-secrets']) assert.ok(!list.includes(s), s);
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
  g.w(path.join(g.data, 'yy/memory/s/t'));
  const r = spawnSync('bash', ['deploy/backup.sh'], { env: { ...g.env, BOTS_SECRETS: path.join(g.data, 'yy/memory/s') } });
  assert.equal(r.status, 1);
  assert.deepEqual(fs.readdirSync(path.join(g.out, 'daily')), []);
});

test('verify passes on a fresh backup, notes bot drift as info, fails on a broken bot', (t) => {
  const f = fixture(t);
  execFileSync('bash', ['deploy/backup.sh'], { env: f.env });
  const r = spawnSync('bash', ['deploy/verify-backup.sh'], { env: f.env, encoding: 'utf8' });
  assert.equal(r.status, 0, r.stdout + r.stderr);
  assert.match(r.stdout, /RESTORE VERIFIED \(1 bots\)/);
  fs.mkdirSync(path.join(f.home, 'beta'));
  fs.writeFileSync(path.join(f.home, 'beta/bot.json'), '{"description":"b"}');
  const r2 = spawnSync('bash', ['deploy/verify-backup.sh'], { env: f.env, encoding: 'utf8' });
  assert.equal(r2.status, 0, r2.stdout + r2.stderr);
  assert.match(r2.stdout, /info: bot list differs/);
  assert.ok(fs.existsSync(path.join(f.out, 'verify.ok')));
  // a manual run with an archive argument writes no marker
  fs.rmSync(path.join(f.out, 'verify.ok'));
  const arcArg = path.join(f.out, 'daily', fs.readdirSync(path.join(f.out, 'daily'))[0]);
  assert.equal(spawnSync('bash', ['deploy/verify-backup.sh', arcArg], { env: f.env }).status, 0);
  assert.ok(!fs.existsSync(path.join(f.out, 'verify.ok')));
  // a bot that is broken inside the archive fails
  fs.writeFileSync(path.join(f.home, 'alpha/bot.json'), '{bad');
  execFileSync('bash', ['deploy/backup.sh'], { env: f.env });
  const r3 = spawnSync('bash', ['deploy/verify-backup.sh'], { env: f.env, encoding: 'utf8' });
  assert.equal(r3.status, 1);
  assert.match(r3.stdout, /broken bot/);
});

test('a bot named like the secrets dir backs up; the real secrets path in an archive is rejected', (t) => {
  const f = fixture(t);
  fs.mkdirSync(path.join(f.home, 'bots-secrets'));
  fs.writeFileSync(path.join(f.home, 'bots-secrets/bot.json'), '{"description":"s"}');
  f.w(path.join(f.data, 'bots-secrets/memory/m.md'));
  const env = { ...f.env, BOTS_SECRETS: path.join(path.dirname(f.home), 'sec') };
  execFileSync('bash', ['deploy/backup.sh'], { env });
  const arc = path.join(f.out, 'daily', fs.readdirSync(path.join(f.out, 'daily'))[0]);
  assert.ok(execFileSync('tar', ['-tzf', arc], { encoding: 'utf8' }).includes('bots-secrets/memory/m.md'));
  const stage = path.join(f.out, 'stage'), rel = env.BOTS_SECRETS.slice(1);
  f.w(path.join(stage, rel, 'tok'));
  const bad = path.join(f.out, 'bad.tar.gz');
  execFileSync('tar', ['-czf', bad, '-C', stage, rel]);
  const r = spawnSync('bash', ['deploy/verify-backup.sh', bad], { env, encoding: 'utf8' });
  assert.equal(r.status, 1);
  assert.match(r.stdout, /forbidden path/);
});

test('verify rejects a hand-built archive with a claude dir', (t) => {
  const f = fixture(t);
  const stage = path.join(f.out, 'stage'), rel = f.data.slice(1);
  fs.mkdirSync(path.join(stage, rel, 'alpha/claude'), { recursive: true });
  fs.writeFileSync(path.join(stage, rel, 'alpha/claude/x'), 'x');
  const arc = path.join(f.out, 'bad.tar.gz');
  execFileSync('tar', ['-czf', arc, '-C', stage, rel]);
  const r = spawnSync('bash', ['deploy/verify-backup.sh', arc], { env: f.env, encoding: 'utf8' });
  assert.equal(r.status, 1);
  assert.match(r.stdout, /forbidden path/);
});

const hasGpg = spawnSync('gpg', ['--version']).status === 0;
test('offsite round trip through a local bare repo', { skip: !hasGpg && 'gpg not installed' }, (t) => {
  const f = fixture(t);
  for (let i = 0; i < 3000; i++) f.w(path.join(f.data, `alpha/memory/bulk/file-with-a-longish-name-${i}.md`)); // listing > 64 KB (SIGPIPE regression)
  const d = fs.mkdtempSync(path.join(os.tmpdir(), 'off-'));
  t.after(() => fs.rmSync(d, { recursive: true, force: true }));
  const bare = path.join(d, 'remote.git'), pf = path.join(d, 'pf'), gh = path.join(d, 'gnupg');
  execFileSync('git', ['init', '-q', '--bare', '-b', 'main', bare]);
  fs.writeFileSync(pf, 'test-pass', { mode: 0o600 });
  fs.mkdirSync(gh, { mode: 0o700 });
  const env = { ...f.env, GNUPGHOME: gh, BOTS_OFFSITE_REMOTE: bare, BOTS_BACKUP_PASSFILE: pf, BOTS_OFFSITE_WORK: path.join(d, 'work'),
    GIT_AUTHOR_NAME: 't', GIT_AUTHOR_EMAIL: 't@t', GIT_COMMITTER_NAME: 't', GIT_COMMITTER_EMAIL: 't@t' };
  execFileSync('bash', ['deploy/backup.sh'], { env });
  const o = spawnSync('bash', ['deploy/offsite.sh'], { env, encoding: 'utf8' });
  assert.equal(o.status, 0, o.stdout + o.stderr);
  assert.equal(execFileSync('git', ['--git-dir', bare, 'log', '--oneline'], { encoding: 'utf8' }).trim().split('\n').length, 1);
  const day = fs.readdirSync(path.join(f.out, 'daily'))[0].replace('.tar.gz', '');
  const tree = execFileSync('git', ['--git-dir', bare, 'ls-tree', '-r', '--name-only', 'main'], { encoding: 'utf8' }).trim().split('\n');
  assert.deepEqual(tree.sort(), [`backups/${day}.gpg`, 'manifest.txt']);
  const blob = execFileSync('git', ['--git-dir', bare, 'show', `main:backups/${day}.gpg`]);
  assert.notDeepEqual([...blob.subarray(0, 2)], [0x1f, 0x8b]);
  const v = spawnSync('bash', ['deploy/verify-backup.sh', '--offsite'], { env, encoding: 'utf8' });
  assert.equal(v.status, 0, v.stdout + v.stderr);
  assert.match(v.stdout, /RESTORE VERIFIED \(1 bots\)/);
  assert.ok(fs.existsSync(path.join(f.out, 'offsite.ok')));
  assert.ok(fs.existsSync(path.join(f.out, 'offsite-verify.ok')));
  assert.ok(!fs.existsSync(path.join(f.out, 'verify.ok')));
  const { BOTS_OFFSITE_REMOTE, ...noRemote } = env;
  assert.equal(spawnSync('bash', ['deploy/offsite.sh'], { env: noRemote }).status, 1);
  const { BOTS_BACKUP_PASSFILE, ...noPass } = env;
  assert.equal(spawnSync('bash', ['deploy/offsite.sh'], { env: noPass }).status, 1);
  assert.equal(spawnSync('bash', ['deploy/offsite.sh'], { env }).status, 1); // same day already pushed
});

test('verify rejects a forbidden entry at the head of a large listing', (t) => {
  const f = fixture(t);
  const stage = path.join(f.out, 'stage'), rel = f.data.slice(1);
  f.w(path.join(stage, rel, 'alpha/claude/x'));
  for (let i = 0; i < 3000; i++) f.w(path.join(stage, rel, `alpha/memory/file-with-a-longish-name-${i}.md`));
  const arc = path.join(f.out, 'big.tar.gz');
  execFileSync('tar', ['-czf', arc, '-C', stage, rel]);
  const r = spawnSync('bash', ['deploy/verify-backup.sh', arc], { env: f.env, encoding: 'utf8' });
  assert.equal(r.status, 1);
  assert.match(r.stdout, /forbidden path/);
});

test('verify: no archives exits non-zero with message', (t) => {
  const f = fixture(t);
  const r = spawnSync('bash', ['deploy/verify-backup.sh'], { env: f.env, encoding: 'utf8' });
  assert.equal(r.status, 1);
  assert.match(r.stderr, /no backup found/);
});
