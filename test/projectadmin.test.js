import { test } from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { spawnSync } from 'node:child_process';
import { loadConfig } from '../lib/config.js';
import { projectAdd, projectList, projectRemove, projectAssign, projectOrder } from '../lib/projectadmin.js';

const bin = path.join(path.dirname(new URL(import.meta.url).pathname), '..', 'bin', 'bots-admin');
function setup() {
  const d = fs.realpathSync(fs.mkdtempSync(path.join(os.tmpdir(), 'padm-')));
  const env = { ...process.env, BOTS_HOME: `${d}/home`, BOTS_DATA: `${d}/data`, BOTS_TZ: 'UTC' };
  fs.mkdirSync(`${d}/home/a1`, { recursive: true });
  fs.writeFileSync(`${d}/home/a1/bot.json`, JSON.stringify({ description: 'x' }));
  fs.mkdirSync(`${d}/src/app`, { recursive: true });
  fs.writeFileSync(`${d}/icon.png`, 'png');
  return { d, env, cfg: loadConfig(env) };
}

test('add writes the entry, copies the icon, keeps other entries, refuses duplicates unless --update', () => {
  const { d, cfg } = setup();
  projectAdd(cfg, 'one', { name: 'One', paths: [`${d}/src/app`], icon: `${d}/icon.png` });
  projectAdd(cfg, 'two', { name: 'Two' });
  const raw = JSON.parse(fs.readFileSync(`${d}/home/_projects.json`, 'utf8'));
  assert.deepEqual(raw.one, { name: 'One', paths: [`${d}/src/app`], icon: 'one.png' });
  assert.equal(raw.two.name, 'Two');
  assert.ok(fs.existsSync(`${d}/home/_projects/one.png`));
  assert.throws(() => projectAdd(cfg, 'one', { name: 'X' }), /already exists/);
  projectAdd(cfg, 'one', { name: 'One b', update: true });
  const r2 = JSON.parse(fs.readFileSync(`${d}/home/_projects.json`, 'utf8'));
  assert.equal(r2.one.name, 'One b'); assert.equal(r2.one.icon, 'one.png'); assert.ok(r2.two);
  assert.equal(projectList(cfg).projects.length, 2);
});

test('add refuses bad id, name, paths and icons', () => {
  const { d, cfg } = setup();
  fs.writeFileSync(`${d}/big.png`, Buffer.alloc(1024 * 1024 + 1));
  fs.writeFileSync(`${d}/x.gif`, 'g');
  assert.throws(() => projectAdd(cfg, 'A', { name: 'x' }), /invalid project id/);
  assert.throws(() => projectAdd(cfg, 'ok', {}), /--name/);
  assert.throws(() => projectAdd(cfg, 'ok', { name: 'x', paths: ['rel/dir'] }), /not absolute/);
  assert.throws(() => projectAdd(cfg, 'ok', { name: 'x', paths: [cfg.serverHome] }), /refused/);
  assert.throws(() => projectAdd(cfg, 'ok', { name: 'x', paths: [`${d}/home`] }), /platform data/);
  assert.throws(() => projectAdd(cfg, 'ok', { name: 'x', icon: `${d}/x.gif` }), /png, jpg or webp/);
  assert.throws(() => projectAdd(cfg, 'ok', { name: 'x', icon: `${d}/big.png` }), /1 MB/);
  assert.ok(!fs.existsSync(`${d}/home/_projects.json`));
});

test('assign sets and clears project; remove reports bots and drops the icon', () => {
  const { d, cfg } = setup();
  projectAdd(cfg, 'one', { name: 'One', icon: `${d}/icon.png` });
  assert.throws(() => projectAssign(cfg, 'a1', 'nope'), /no such project/);
  assert.throws(() => projectAssign(cfg, 'ghost', 'one'), /no such bot/);
  projectAssign(cfg, 'a1', 'one');
  assert.equal(JSON.parse(fs.readFileSync(`${d}/home/a1/bot.json`)).project, 'one');
  assert.deepEqual(projectList(cfg).projects[0].bots, ['a1']);
  const r = projectRemove(cfg, 'one');
  assert.deepEqual(r.bots, ['a1']);
  assert.equal(r.mirror, `${d}/data/_mirror/one`);
  assert.ok(!fs.existsSync(`${d}/home/_projects/one.png`));
  assert.equal(JSON.parse(fs.readFileSync(`${d}/home/_projects.json`)).one, undefined);
  assert.throws(() => projectRemove(cfg, 'one'), /no such project/);
  projectAdd(cfg, 'one', { name: 'One' }); projectAssign(cfg, 'a1', 'one'); projectAssign(cfg, 'a1', 'none');
  assert.equal(JSON.parse(fs.readFileSync(`${d}/home/a1/bot.json`)).project, undefined);
});

test('CLI: add, list, assign, remove and --dry-run', () => {
  const { d, env } = setup();
  const run = (...a) => spawnSync('node', [bin, ...a], { env, encoding: 'utf8' });
  assert.equal(run('project', 'add', 'one', '--name', 'One', '--path', `${d}/src/app`, '--dry-run').status, 0);
  assert.ok(!fs.existsSync(`${d}/home/_projects.json`));
  assert.equal(run('project', 'add', 'one', '--name', 'One', '--path', `${d}/src/app`).status, 0);
  assert.equal(run('project', 'add', 'one', '--name', 'One').status, 1);
  assert.equal(run('project', 'assign', 'a1', 'one').status, 0);
  assert.match(run('project', 'list').stdout, /one\tOne\tpaths=1\tbots=a1/);
  assert.match(run('project', 'remove', 'one').stdout, /bots still referencing it.*a1/);
});

test('order puts a project first, none clears it, --update keeps it, bad numbers are refused', () => {
  const { cfg } = setup();
  projectAdd(cfg, 'one', { name: 'One' }); projectAdd(cfg, 'two', { name: 'Two' }); projectAdd(cfg, 'three', { name: 'Three' });
  const ids = () => projectList(cfg).projects.map(p => p.id).join();
  assert.equal(ids(), 'one,two,three');
  projectOrder(cfg, 'three', '1'); projectOrder(cfg, 'two', '0');
  assert.equal(ids(), 'two,three,one');
  projectAdd(cfg, 'two', { name: 'Two b', update: true });
  assert.equal(ids(), 'two,three,one');
  projectOrder(cfg, 'two', 'none');
  assert.equal(ids(), 'three,one,two');
  assert.throws(() => projectOrder(cfg, 'one', 'abc'), /number/);
  assert.throws(() => projectOrder(cfg, 'nope', '1'), /no such project/);
});
