import test from 'node:test';
import assert from 'node:assert/strict';
import { parseArgs, validate, shapeCount, shapeProjects, buildUrl, run } from '../opt/tools/mixpanel.mjs';

const env = { MIXPANEL_USER: 'u', MIXPANEL_SECRET: 'sekret-value' };
const resp = (status, body) => ({ status, ok: status < 300, json: async () => body });
const count = o => ['count', ...Object.entries({ project: '1', event: 'E', from: '2026-12-01', to: '2026-12-01', ...o }).flatMap(([k, v]) => ['--' + k, String(v)])];

test('parseArgs and validate', () => {
  const { cmd, opts } = parseArgs(['count', '--project', '12', '--event', 'Onboarding Done', '--from', '2026-12-01', '--to', '2026-12-07']);
  assert.doesNotThrow(() => validate(cmd, opts));
  assert.throws(() => validate(cmd, { ...opts, to: '2027-06-01' }), /range/);
  assert.throws(() => validate(cmd, { ...opts, from: '2026-12-08' }), /range/);
  assert.throws(() => validate(cmd, { ...opts, type: 'x' }));
  assert.throws(() => validate(cmd, { ...opts, event: 'a&b#' }), /event/);
  assert.throws(() => validate(cmd, { ...opts, from: '2026-02-31', to: '2026-03-01' }), /from/);
  assert.throws(() => validate(cmd, { ...opts, junk: '1' }), /unknown option/);
  assert.throws(() => validate('events', { project: 'abc' }));
  assert.throws(() => validate('events', { project: '1', region: 'xx' }));
  assert.throws(() => parseArgs(['events', '--project']));
});

test('92 day boundary: 91 days apart passes, 92 fails', () => {
  assert.doesNotThrow(() => validate('count', { project: '1', event: 'E', from: '2026-01-01', to: '2026-04-02' }));
  assert.throws(() => validate('count', { project: '1', event: 'E', from: '2026-01-01', to: '2026-04-03' }), /range/);
});

test('buildUrl hosts, query and encoding', () => {
  assert.equal(buildUrl('events', { project: '5' }), 'https://eu.mixpanel.com/api/query/events/names?project_id=5&type=general&limit=255');
  assert.match(buildUrl('events', { project: '5', region: 'us' }), /^https:\/\/mixpanel\.com\//);
  assert.match(buildUrl('events', { project: '5', region: 'in' }), /^https:\/\/in\.mixpanel\.com\//);
  const u = buildUrl('count', { project: '5', event: 'A b', from: '2026-12-01', to: '2026-12-02' });
  assert.match(u, /segmentation\?project_id=5&event=A\+b&from_date=2026-12-01&to_date=2026-12-02&unit=day&type=unique$/);
  assert.ok(new URL(buildUrl('count', { project: '5', event: 'a&from_date=1999-01-01#x', from: '2026-12-01', to: '2026-12-02' })).searchParams.getAll('from_date').length === 1);
});

test('shapeCount: unique has no total, general does, bad shapes throw', () => {
  const j = { data: { series: [], values: { E: { '2026-12-01': 3, '2026-12-02': 4 } } } };
  assert.deepEqual(shapeCount('E', 'unique', j), { event: 'E', type: 'unique', days: { '2026-12-01': 3, '2026-12-02': 4 }, total: null, dailySum: 7 });
  assert.deepEqual(shapeCount('E', 'general', j), { event: 'E', type: 'general', days: { '2026-12-01': 3, '2026-12-02': 4 }, total: 7 });
  assert.equal(shapeCount('E', 'general', { data: { values: {} } }).total, 0);
  for (const bad of [{}, null, { data: {} }, { data: { values: [] } }, { data: { values: 'x' } }]) assert.throws(() => shapeCount('E', 'unique', bad), /unexpected/);
});

test('run: events, count, errors, usage', async () => {
  let init;
  const f = r => async (url, i) => { init = i; return r; };
  const ev = await run(['events', '--project', '1'], env, { fetchFn: f(resp(200, ['A', 'B'])) });
  assert.deepEqual(JSON.parse(ev.stdout), { events: ['A', 'B'] });
  assert.equal(init.headers.Authorization, `Basic ${Buffer.from('u:sekret-value').toString('base64')}`);
  assert.ok(init.signal);
  const c = await run(count({ type: 'general' }), env, { fetchFn: f(resp(200, { data: { values: { E: { '2026-12-01': 2 } } } })) });
  assert.equal(JSON.parse(c.stdout).total, 2);
  const bad = await run(['events', '--project', '1'], env, { fetchFn: f(resp(401, { error: 'nope' })) });
  assert.deepEqual([bad.code, JSON.parse(bad.stdout).status, JSON.parse(bad.stdout).detail], [1, 401, 'nope']);
  for (const odd of [resp(200, { results: [] }), { status: 200, ok: true, json: async () => { throw new Error('not json'); } }]) {
    const r = await run(['events', '--project', '1'], env, { fetchFn: f(odd) });
    assert.deepEqual([r.code, JSON.parse(r.stdout).error], [1, 'unexpected response']);
  }
  const noValues = await run(count(), env, { fetchFn: f(resp(200, { data: {} })) });
  assert.deepEqual([noValues.code, JSON.parse(noValues.stdout).error], [1, 'unexpected response']);
  const boom = await run(['events', '--project', '1'], env, { fetchFn: async () => { throw new Error('offline'); } });
  assert.equal(boom.code, 1);
  assert.ok(!boom.stdout.includes('sekret-value'));
  assert.equal((await run(['events'], env)).code, 2);
  assert.equal((await run(['events', '--project', '1'], {})).code, 2);
});

test('projects: needs no --project, lists ids and names only', () => {
  validate('projects', { region: 'eu' });
  assert.throws(() => validate('projects', { project: '5' }), /unknown option/);
  assert.equal(buildUrl('projects', {}), 'https://eu.mixpanel.com/api/app/me');
  assert.deepEqual(shapeProjects({ results: { name: 'x', projects: { 12: { name: 'Habitown', token: 't' } } } }), { projects: [{ id: 12, name: 'Habitown' }] });
  assert.throws(() => shapeProjects({ results: {} }), /unexpected/);
});
