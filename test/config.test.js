import { test } from 'node:test';
import assert from 'node:assert';
import { loadConfig, NAME_RE, RUN_ID_RE, MODEL_RE } from '../lib/config.js';

test('loadConfig defaults and overrides', () => {
  const c = loadConfig({});
  assert.equal(c.serverDir, '/srv/apps/bots-data/_server');
  assert.equal(c.operatorClaudeMd, '/srv/apps/CLAUDE.md');
  assert.equal(c.providersFile, '/srv/apps/bots-home/_providers.json');
  assert.equal(loadConfig({ BOTS_HOME: '/tmp/h' }).providersFile, '/tmp/h/_providers.json');
  assert.equal(c.port, 8787);
  assert.deepEqual(c.hosts, ['127.0.0.1:8787', 'localhost:8787']);
  assert.equal(c.tsUser, null);
  assert.ok(Object.isFrozen(c));
  assert.equal(loadConfig({ PORT: '9000', BOTS_DATA: '/x/d' }).hosts[0], '127.0.0.1:9000');
  assert.throws(() => loadConfig({ PORT: 'x' }));
  assert.throws(() => loadConfig({ BOTS_MAX_PARALLEL: 'x' }));
});
test('loadConfig validates BOTS_MAX_PARALLEL and BOTS_TZ', () => {
  assert.throws(() => loadConfig({ BOTS_MAX_PARALLEL: '0' }), /BOTS_MAX_PARALLEL/);
  assert.throws(() => loadConfig({ BOTS_TZ: 'Mars/Base' }), /BOTS_TZ/);
  assert.equal(loadConfig({ BOTS_TZ: 'Asia/Kolkata' }).tz, 'Asia/Kolkata');
  assert.equal(loadConfig({ BOTS_TZ: 'Europe/Kyiv' }).tz, 'Europe/Kyiv');
  assert.throws(() => loadConfig({ BOTS_TZ: 'europe/amsterdam' }), /BOTS_TZ/);
  assert.throws(() => loadConfig({ BOTS_TZ: '../../etc/passwd' }), /BOTS_TZ/);
  assert.throws(() => loadConfig({ BOTS_TZ: '+05:30' }), /BOTS_TZ/);
  assert.equal(loadConfig({ BOTS_MAX_PARALLEL: '1' }).maxParallel, 1);
  assert.equal(loadConfig({ PORT: '0' }).port, 0);
});
test('regexes', () => {
  assert.ok(NAME_RE.test('my-bot') && !NAME_RE.test('a') && !NAME_RE.test('Bad') && !NAME_RE.test('x-'));
  assert.ok(RUN_ID_RE.test('20261205-101500-ab12') && !RUN_ID_RE.test('../x'));
  assert.ok(MODEL_RE.test('claude-opus-4[1m]') && MODEL_RE.test('opus') && MODEL_RE.test('sonnet[1m]') && !MODEL_RE.test('-x') && !MODEL_RE.test('a b') && !MODEL_RE.test('opes'));
});

test('limitHoldMin', () => {
  assert.equal(loadConfig({}).limitHoldMin, 30);
  assert.equal(loadConfig({ BOTS_LIMIT_HOLD_MIN: '5' }).limitHoldMin, 5);
  assert.throws(() => loadConfig({ BOTS_LIMIT_HOLD_MIN: '0' }));
});
