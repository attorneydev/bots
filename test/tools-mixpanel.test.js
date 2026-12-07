import test from 'node:test';
import assert from 'node:assert/strict';
import { parseArgs, validate, shapeCount, buildUrl, run } from '../opt/tools/mixpanel.mjs';

const env = { MIXPANEL_USER: 'u', MIXPANEL_SECRET: 'sekret-value' };
const resp = (status, body) => ({ status, ok: status < 300, json: async () => body });

test('parseArgs and validate', () => {
  const { cmd, opts } = parseArgs(['count', '--project', '12', '--event', 'Onboarding Done', '--from', '2026-12-01', '--to', '2026-12-07']);
  assert.equal(cmd, 'count');
  assert.doesNotThrow(() => validate(cmd, opts));
  assert.throws(() => validate(cmd, { ...opts, to: '2027-06-01' }), /range/);
  assert.throws(() => validate(cmd, { ...opts, from: '2026-12-08' }), /range/);
  assert.throws(() => validate(cmd, { ...opts, type: 'x' }));
  assert.throws(() => validate('events', { project: 'abc' }));
  assert.throws(() => validate('events', { project: '1', region: 'xx' }));
  assert.throws(() => parseArgs(['events', '--project']));
});

test('buildUrl hosts and query', () => {
  assert.equal(buildUrl('events', { project: '5' }), 'https://eu.mixpanel.com/api/query/events/names?project_id=5&type=general&limit=255');
  assert.match(buildUrl('events', { project: '5', region: 'us' }), /^https:\/\/mixpanel\.com\//);
  assert.match(buildUrl('events', { project: '5', region: 'in' }), /^https:\/\/in\.mixpanel\.com\//);
  const u = buildUrl('count', { project: '5', event: 'A b', from: '2026-12-01', to: '2026-12-02' });
  assert.match(u, /segmentation\?project_id=5&event=A\+b&from_date=2026-12-01&to_date=2026-12-02&unit=day&type=unique$/);
});

test('shapeCount takes the single series', () => {
  assert.deepEqual(shapeCount('E', 'unique', { data: { series: [], values: { E: { '2026-12-01': 3, '2026-12-02': 4 } } } }),
    { event: 'E', type: 'unique', days: { '2026-12-01': 3, '2026-12-02': 4 }, total: 7 });
  assert.deepEqual(shapeCount('E', 'unique', {}).total, 0);
});

test('run: events, count, errors, usage', async () => {
  let init;
  const f = r => async (url, i) => { init = i; return r; };
  const ev = await run(['events', '--project', '1'], env, { fetchFn: f(resp(200, ['A', 'B'])) });
  assert.deepEqual(JSON.parse(ev.stdout), { events: ['A', 'B'] });
  assert.equal(init.headers.Authorization, `Basic ${Buffer.from('u:sekret-value').toString('base64')}`);
  const c = await run(['count', '--project', '1', '--event', 'E', '--from', '2026-12-01', '--to', '2026-12-01'], env,
    { fetchFn: f(resp(200, { data: { values: { E: { '2026-12-01': 2 } } } })) });
  assert.equal(JSON.parse(c.stdout).total, 2);
  const bad = await run(['events', '--project', '1'], env, { fetchFn: f(resp(401, { error: 'nope' })) });
  assert.deepEqual([bad.code, JSON.parse(bad.stdout).status, JSON.parse(bad.stdout).detail], [1, 401, 'nope']);
  const boom = await run(['events', '--project', '1'], env, { fetchFn: async () => { throw new Error('offline'); } });
  assert.equal(boom.code, 1);
  assert.ok(!boom.stdout.includes('sekret-value'));
  assert.equal((await run(['events'], env)).code, 2);
  assert.equal((await run(['events', '--project', '1'], {})).code, 2);
});
