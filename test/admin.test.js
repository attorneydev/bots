import { test } from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { loadConfig } from '../lib/config.js';
import {
  sreRemoveRefusal, sreCreateRefusal, initSteps, initLocal, installSteps, claudeUpdateSteps, newestVersion, createSteps, createLocal,
  trashSteps, trashLocal, restoreLocal, purgeSteps, purgeFindStep, purgeUserdelStep, purgeLocal, purgeMode, buildDef,
} from '../lib/admin.js';

const NIGHT_GLOB = 'bots-night-a1-????????.service';
const UNIT_GLOB = 'bots-a1-' + '[0-9]'.repeat(14) + '-????.service';

const cfg = loadConfig({ BOTS_HOME: '/h', BOTS_DATA: '/d', BOTS_SECRETS: '/s', BOTS_OPT: '/o' });
const U = cfg.serverUser;
const tmp = () => fs.mkdtempSync(path.join(os.tmpdir(), 'adm-'));

test('initSteps argv', () => {
  assert.deepEqual(initSteps(cfg), [
    ['install', '-d', '-o', 'root', '-g', 'root', '-m', '755', '/d', '/o', '/o/claude', '/o/claude/versions', '/o/claude/bin'],
    ['install', '-d', '-o', U, '-g', U, '-m', '700', '/h'],
    ['install', '-d', '-o', U, '-g', U, '-m', '700', '/d/_server'],
    ['install', '-d', '-o', U, '-g', U, '-m', '711', '/d/_ctl'],
  ]);
});

test('installSteps argv', () => {
  assert.deepEqual(installSteps(cfg, '/src', '20261205'), [
    ['install', '-d', '-o', 'root', '-g', 'root', '-m', '755', '/o/rel-20261205', '/o/rel-20261205/bin', '/o/rel-20261205/tools'],
    ['install', '-o', 'root', '-g', 'root', '-m', '755', '/src/opt/claude-wrap.sh', '/o/rel-20261205/claude-wrap.sh'],
    ['install', '-o', 'root', '-g', 'root', '-m', '755', '/src/opt/inference-worker.mjs', '/o/rel-20261205/inference-worker.mjs'],
    ['install', '-o', 'root', '-g', 'root', '-m', '755', '/src/opt/inference-broker.mjs', '/o/rel-20261205/inference-broker.mjs'],
    ['install', '-o', 'root', '-g', 'root', '-m', '755', '/src/opt/guard.mjs', '/o/rel-20261205/guard.mjs'],
    ['install', '-o', 'root', '-g', 'root', '-m', '755', '/src/opt/secret-wrap.sh', '/o/rel-20261205/secret-wrap.sh'],
    ['install', '-o', 'root', '-g', 'root', '-m', '755', '/src/opt/bin/bots', '/o/rel-20261205/bin/bots'],
    ['install', '-o', 'root', '-g', 'root', '-m', '755', '/src/opt/tools/asc.mjs', '/o/rel-20261205/tools/asc.mjs'],
    ['install', '-o', 'root', '-g', 'root', '-m', '755', '/src/opt/tools/mixpanel.mjs', '/o/rel-20261205/tools/mixpanel.mjs'],
    ['install', '-o', 'root', '-g', 'root', '-m', '755', '/src/opt/tools/gh-issue.mjs', '/o/rel-20261205/tools/gh-issue.mjs'],
    ['install', '-o', 'root', '-g', 'root', '-m', '755', '/src/opt/tools/gmail.mjs', '/o/rel-20261205/tools/gmail.mjs'],
    ['install', '-o', 'root', '-g', 'root', '-m', '755', '/src/opt/tools/gcp-alerts', '/o/rel-20261205/tools/gcp-alerts'],
    ['ln', '-sfn', 'rel-20261205', '/o/current.tmp'],
    ['mv', '-T', '/o/current.tmp', '/o/current'],
  ]);
});

test('claudeUpdateSteps argv and newestVersion', () => {
  assert.deepEqual(claudeUpdateSteps(cfg, '2.1.337', '/x/2.1.337'), [
    ['install', '-o', 'root', '-g', 'root', '-m', '755', '/x/2.1.337', '/o/claude/versions/2.1.337'],
    ['ln', '-sfn', '/o/claude/versions/2.1.337', '/o/claude/bin/claude.tmp'],
    ['mv', '-T', '/o/claude/bin/claude.tmp', '/o/claude/bin/claude'],
  ]);
  const d = tmp();
  for (const v of ['2.1.9', '2.1.337', '2.1.40']) fs.writeFileSync(path.join(d, v), '');
  assert.equal(newestVersion(d), '2.1.337');
});

test('createSteps argv and name validation', () => {
  assert.deepEqual(createSteps(cfg, 'my-bot'), [
    ['useradd', '--system', '--user-group', '--home-dir', '/d/my-bot', '--no-create-home', '--shell', '/usr/sbin/nologin', 'bot-my-bot'],
    ['install', '-d', '-o', 'bot-my-bot', '-g', 'bot-my-bot', '-m', '700', '/d/my-bot'],
    ['install', '-d', '-o', 'bot-my-bot', '-g', 'bot-my-bot', '-m', '700', '/d/my-bot/claude'],
    ['install', '-d', '-o', 'bot-my-bot', '-g', 'bot-my-bot', '-m', '700', '/d/my-bot/memory'],
    ['install', '-d', '-o', U, '-g', 'bot-my-bot', '-m', '2710', '/d/_ctl/my-bot'],
  ]);
  assert.throws(() => createSteps(cfg, 'Bad'));
  assert.throws(() => createSteps(cfg, '_x'));
  assert.throws(() => purgeSteps(cfg, '../x'));
});

test('trash/restore', () => {
  assert.deepEqual(trashSteps(cfg, 'a1'), [['systemctl', 'stop', UNIT_GLOB, NIGHT_GLOB]]);
  const home = tmp();
  const c = { ...cfg, home };
  fs.mkdirSync(path.join(home, 'a1'));
  trashLocal(c, 'a1');
  assert.ok(fs.existsSync(path.join(home, '_trash', 'a1')));
  assert.ok(Number.isFinite(Date.parse(fs.readFileSync(path.join(home, '_trash', 'a1', '.trashed-at'), 'utf8'))));
  fs.mkdirSync(path.join(home, 'a1'));
  assert.throws(() => restoreLocal(c, 'a1'), /exists/);
  fs.rmdirSync(path.join(home, 'a1'));
  restoreLocal(c, 'a1');
  assert.ok(fs.existsSync(path.join(home, 'a1')));
  fs.mkdirSync(path.join(home, '_trash', 'a1'), { recursive: true });
  assert.throws(() => trashLocal(c, 'a1'), /exists/);
});

test('purge steps stay inside allowed paths', () => {
  const s = purgeSteps(cfg, 'a1');
  assert.deepEqual(s, [
    ['systemctl', 'stop', UNIT_GLOB, NIGHT_GLOB],
    ['pkill', '-KILL', '-u', 'bot-a1'],
    ['rm', '-rf', '--one-file-system', '/d/a1'],
  ]);
  assert.deepEqual(purgeFindStep(cfg, 'a1'), ['find', '/srv/apps', '/home', '/tmp', '/var/tmp', '/dev/shm', '-xdev', '-user', 'bot-a1', '-print']);
  assert.deepEqual(purgeUserdelStep('a1'), ['userdel', 'bot-a1']);
});

test('purgeLocal removes ctl, trash, schedules; refuses non-trashed existing home', () => {
  const home = tmp(), data = tmp();
  const c = { ...cfg, home, data, secrets: path.join(data, 'sec'), ctlDir: path.join(data, '_ctl'), serverDir: path.join(data, '_server') };
  fs.mkdirSync(path.join(c.ctlDir, 'a1'), { recursive: true });
  fs.mkdirSync(path.join(home, '_trash', 'a1'), { recursive: true });
  fs.mkdirSync(path.join(c.serverDir, 'schedules'), { recursive: true });
  fs.mkdirSync(path.join(c.serverDir, 'runs', 'a1'), { recursive: true });
  fs.writeFileSync(path.join(c.serverDir, 'schedules', 'a1.json'), '[]');
  fs.mkdirSync(path.join(c.secrets, 'a1'), { recursive: true });
  fs.mkdirSync(path.join(c.serverDir, 'night'), { recursive: true });
  fs.writeFileSync(path.join(c.serverDir, 'night', 'a1.json'), '[]');
  purgeLocal(c, 'a1');
  assert.ok(!fs.existsSync(path.join(c.serverDir, 'night', 'a1.json')));
  assert.ok(!fs.existsSync(path.join(c.secrets, 'a1')));
  assert.ok(!fs.existsSync(path.join(c.ctlDir, 'a1')));
  assert.ok(!fs.existsSync(path.join(home, '_trash', 'a1')));
  assert.ok(!fs.existsSync(path.join(c.serverDir, 'schedules', 'a1.json')));
  assert.ok(!fs.existsSync(path.join(c.serverDir, 'runs', 'a1')));
  fs.mkdirSync(path.join(home, 'a1'));
  assert.throws(() => purgeMode(c, 'a1', '/nonexistent'), /not trashed/);
});

test('createLocal writes valid templates once; initLocal copies _common.md if missing', () => {
  const home = tmp();
  const c = { ...cfg, home };
  const tpl = path.join(path.dirname(new URL(import.meta.url).pathname), '..', 'templates');
  createLocal(c, 'a1', { description: 'Daily "report"', preset: 'ops' }, tpl);
  const j = JSON.parse(fs.readFileSync(path.join(home, 'a1', 'bot.json'), 'utf8'));
  assert.equal(j.description, 'Daily "report"');
  assert.equal(j.preset, 'ops');
  assert.match(fs.readFileSync(path.join(home, 'a1', 'CLAUDE.md'), 'utf8'), /a1/);
  fs.writeFileSync(path.join(home, 'a1', 'CLAUDE.md'), 'mine');
  createLocal(c, 'a1', { description: 'x' }, tpl);
  assert.equal(fs.readFileSync(path.join(home, 'a1', 'CLAUDE.md'), 'utf8'), 'mine');
  assert.throws(() => createLocal(c, 'b1', { description: 'x', preset: 'browser' }, tpl));
  initLocal(c, tpl);
  assert.match(fs.readFileSync(path.join(home, '_common.md'), 'utf8'), /spoken-friendly/);
});

test('stop glob does not match a longer bot name', () => {
  const g = trashSteps(cfg, 'a1')[0][2];
  const re = new RegExp('^' + g.replace('.', '\\.').replaceAll('[0-9]', '\\d').replaceAll('?', '.') + '$');
  assert.ok(re.test('bots-a1-20261205123456-ab12.service'));
  assert.ok(!re.test('bots-a1-x-20261205123456-ab12.service'));
});

test('night stop glob matches only this bot\'s night units', () => {
  const g = trashSteps(cfg, 'a1')[0][3];
  const re = new RegExp('^' + g.replace('.', '\\.').replaceAll('?', '.') + '$');
  assert.ok(re.test('bots-night-a1-0123abcd.service'));
  assert.ok(!re.test('bots-night-a1-x-0123abcd.service'));
  assert.ok(!re.test('bots-night-a2-0123abcd.service'));
});

test('purgeLocal removes the trash entry last, so a failed purge stays retryable as full', () => {
  const home = tmp(), data = tmp();
  const c = { ...cfg, home, data, secrets: path.join(data, 'sec'), ctlDir: path.join(data, '_ctl'), serverDir: path.join(data, '_server') };
  fs.mkdirSync(path.join(home, '_trash', 'a1'), { recursive: true });
  const real = fs.rmSync;
  let threw = false;
  const m = test.mock.method(fs, 'rmSync', (p, o) => { if (String(p).endsWith(path.join('schedules', 'a1.json'))) throw new Error('boom'); return real(p, o); });
  try { purgeLocal(c, 'a1'); } catch { threw = true; }
  m.mock.restore();
  assert.ok(threw);
  assert.ok(fs.existsSync(path.join(home, '_trash', 'a1')));
});

test('buildDef rejects bad preset; purgeMode finish', () => {
  const tpl = path.join(path.dirname(new URL(import.meta.url).pathname), '..', 'templates');
  assert.throws(() => buildDef('a1', { description: 'x', preset: 'browser' }, tpl));
  const home = tmp(), db = path.join(tmp(), 'users');
  fs.writeFileSync(db, 'bot-a1:x:900:900::/d/a1:/usr/sbin/nologin\n');
  assert.equal(purgeMode({ ...cfg, home }, 'a1', db), 'finish');
  assert.throws(() => purgeMode({ ...cfg, home }, 'zz', db), /not trashed/);
});

test('purgeMode refuses a live bot even if a stale _trash copy exists', () => {
  const home = tmp();
  fs.mkdirSync(path.join(home, '_trash', 'a1'), { recursive: true });
  fs.mkdirSync(path.join(home, 'a1'));
  assert.throws(() => purgeMode({ ...cfg, home }, 'a1', '/nonexistent'), /not trashed/);
});

test('createSteps for sre: no useradd, dirs owned by the server user', () => {
  const s = createSteps(cfg, 'oncall', 'sre');
  assert.ok(!s.some(x => x[0] === 'useradd'));
  assert.deepEqual(s.map(x => x.slice(0, 8).join(' ')), [700, 700, 700, 2710].map(m => `install -d -o ${U} -g ${U} -m ${m}`));
  assert.equal(s[3].at(-1), '/d/_ctl/oncall');
  assert.equal(createSteps(cfg, 'my-bot')[0][0], 'useradd');
});

test('sre guards: removal refused for sre definitions, create refused over existing state', () => {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), 'sreg-'));
  const c = { ...cfg, home: path.join(root, 'h'), data: path.join(root, 'd') };
  fs.mkdirSync(path.join(c.home, 'oncall'), { recursive: true });
  fs.writeFileSync(path.join(c.home, 'oncall', 'bot.json'), JSON.stringify({ description: 'd', preset: 'sre' }));
  fs.mkdirSync(path.join(c.home, 'other'));
  fs.writeFileSync(path.join(c.home, 'other', 'bot.json'), JSON.stringify({ description: 'd' }));
  assert.equal(sreRemoveRefusal(c, 'oncall'), 'sre bots are removed by hand (see README)');
  assert.equal(sreRemoveRefusal(c, 'other'), null);
  assert.equal(sreRemoveRefusal(c, 'missing'), null);
  assert.throws(() => sreRemoveRefusal(c, undefined), /invalid bot name/);
  assert.equal(sreCreateRefusal(c, 'fresh'), null);
  for (const p of [path.join(c.data, 'a1'), path.join(c.home, 'a2'), path.join(c.home, '_trash', 'a3')]) {
    fs.mkdirSync(p, { recursive: true });
    assert.match(sreCreateRefusal(c, path.basename(p)), /already exists/, p);
  }
});

test('sreCreateRefusal also refuses a stale schedule file or ctl dir', () => {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), 'sreg2-'));
  const c = { ...cfg, home: path.join(root, 'h'), data: path.join(root, 'd'), ctlDir: path.join(root, 'd', '_ctl'), serverDir: path.join(root, 'd', '_server') };
  fs.mkdirSync(path.join(c.serverDir, 'schedules'), { recursive: true });
  fs.writeFileSync(path.join(c.serverDir, 'schedules', 'old.json'), '[]');
  fs.mkdirSync(path.join(c.ctlDir, 'old2'), { recursive: true });
  assert.match(sreCreateRefusal(c, 'old'), /old\.json already exists/);
  assert.match(sreCreateRefusal(c, 'old2'), /already exists/);
  assert.equal(sreCreateRefusal(c, 'fresh'), null);
});
