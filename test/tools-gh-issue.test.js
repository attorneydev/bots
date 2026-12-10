import test from 'node:test';
import assert from 'node:assert/strict';
import { parseArgs, validate, shapeIssues, footer, run } from '../opt/tools/gh-issue.mjs';

const env = { GITHUB_TOKEN: 'ghp_tokenvalue', BOTS_BOT: 'pm' };
const resp = (status, body) => ({ status, ok: status < 300, json: async () => body });
const args = (cmd, o) => [cmd, ...Object.entries(o).flatMap(([k, v]) => ['--' + k, String(v)])];

test('validate: repo, state, search, title, number, labels, body', () => {
  const ok = { repo: 'acme/my-app', title: 'T' };
  assert.doesNotThrow(() => validate('create', { ...ok, labels: 'bug,help wanted' }, 'body'));
  assert.doesNotThrow(() => validate('list', { repo: 'a/b.c_d', state: 'all', search: 'crash' }));
  assert.doesNotThrow(() => validate('comment', { repo: 'a/b', number: '12' }, 'x'));
  for (const repo of ['a', 'a/b/c', 'a b/c', '../x', 'a/b;x', undefined]) assert.throws(() => validate('list', { repo }), /repo/);
  assert.throws(() => validate('list', { repo: 'a/b', state: 'x' }), /state/);
  assert.throws(() => validate('list', { repo: 'a/b', search: '' }), /search/);
  assert.throws(() => validate('create', { ...ok, title: '' }, 'b'), /title/);
  assert.throws(() => validate('create', { ...ok, title: 'x'.repeat(201) }, 'b'), /title/);
  assert.throws(() => validate('create', { ...ok, labels: 'a$' }, 'b'), /labels/);
  assert.throws(() => validate('create', ok, ''), /body/);
  assert.throws(() => validate('create', ok, 'x'.repeat(60001)), /body/);
  assert.doesNotThrow(() => validate('create', ok, 'x'.repeat(60000)));
  for (const number of ['', 'a', '1x', '1234567890']) assert.throws(() => validate('comment', { repo: 'a/b', number }, 'x'), /number/);
  assert.throws(() => validate('list', { repo: 'a/b', junk: '1' }), /unknown option/);
  assert.throws(() => validate('delete', {}), /usage/);
  assert.throws(() => parseArgs(['list', '--repo']));
});

test('footer names the bot only when it looks like one', () => {
  assert.equal(footer('pm'), '\n\n---\nOpened by the bots platform (pm).');
  assert.equal(footer(undefined), '\n\n---\nOpened by the bots platform.');
  assert.equal(footer('x y'), '\n\n---\nOpened by the bots platform.');
});

test('shapeIssues drops pull requests', () => {
  const r = shapeIssues([{ number: 1, title: 'a', state: 'open', labels: [{ name: 'bug' }], created_at: 'c', html_url: 'u' }, { number: 2, pull_request: {} }]);
  assert.deepEqual(r, { issues: [{ number: 1, title: 'a', state: 'open', labels: ['bug'], created: 'c', url: 'u' }] });
  assert.throws(() => shapeIssues({}));
});

test('list: plain and search URLs, token only in the header', async () => {
  const seen = [];
  const f = async (url, o) => { seen.push([url, o]); return resp(200, url.includes('/search/') ? { items: [{ number: 3, title: 't', state: 'open', labels: [], created_at: 'c', html_url: 'u' }] } : []); };
  assert.equal((await run(args('list', { repo: 'a/b' }), env, { fetchFn: f })).code, 0);
  assert.equal(seen[0][0], 'https://api.github.com/repos/a/b/issues?state=open&per_page=50');
  const r = await run(args('list', { repo: 'a/b', search: 'app crash', state: 'closed' }), env, { fetchFn: f });
  assert.equal(JSON.parse(r.stdout).issues[0].number, 3);
  assert.equal(new URL(seen[1][0]).searchParams.get('q'), 'repo:a/b is:issue is:closed app crash');
  assert.equal(seen[1][1].headers.Authorization, 'Bearer ghp_tokenvalue');
  assert.ok(!r.stdout.includes('ghp_tokenvalue'));
});

test('create: body gets the footer; unknown labels retry once without labels', async () => {
  const bodies = [];
  const f = async (url, o) => { const b = JSON.parse(o.body); bodies.push(b); return b.labels ? resp(422, { message: 'Validation Failed' }) : resp(201, { number: 7, html_url: 'https://github.com/a/b/issues/7' }); };
  const r = await run(args('create', { repo: 'a/b', title: 'T', labels: 'nope' }), env, { fetchFn: f, stdin: 'details' });
  assert.deepEqual(JSON.parse(r.stdout), { number: 7, url: 'https://github.com/a/b/issues/7' });
  assert.equal(bodies.length, 2);
  assert.deepEqual(bodies[0].labels, ['nope']);
  assert.equal(bodies[1].labels, undefined);
  assert.equal(bodies[1].body, 'details\n\n---\nOpened by the bots platform (pm).');
});

test('comment, errors and missing token', async () => {
  let call;
  const ok = async (url, o) => { call = [url, JSON.parse(o.body)]; return resp(201, { html_url: 'u' }); };
  assert.equal((await run(args('comment', { repo: 'a/b', number: 4 }), env, { fetchFn: ok, stdin: 'more' })).code, 0);
  assert.deepEqual(call, ['https://api.github.com/repos/a/b/issues/4/comments', { body: 'more' }]);
  const bad = await run(args('comment', { repo: 'a/b', number: 4 }), env, { fetchFn: async () => resp(404, { message: 'Not Found' }), stdin: 'x' });
  assert.deepEqual([bad.code, JSON.parse(bad.stdout).status], [1, 404]);
  assert.equal((await run(args('list', { repo: 'a/b' }), {}, { fetchFn: ok })).code, 2);
  assert.equal((await run(args('create', { repo: 'a/b', title: 'T' }), env, { fetchFn: ok, stdin: '' })).code, 2);
  const boom = await run(args('list', { repo: 'a/b' }), env, { fetchFn: async () => { throw new Error('net'); } });
  assert.equal(boom.code, 1);
});
