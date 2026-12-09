import { test } from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import net from 'node:net';
import { spawn } from 'node:child_process';
import { createConnectorsFeature } from '../lib/connectors.js';
import { parseBot, BotDefError } from '../lib/botdef.js';
import { policyFor, mcpFor, MCP_EMPTY } from '../lib/policy.js';
import { loadConfig } from '../lib/config.js';

const CONN = { url: 'https://mcp.example.com/mcp', auth: { scheme: 'Bearer Basic', user: 'shared:mp-user', secret: 'bot:mp-secret' }, allowTools: ['Run-Query', 'Get-Projects'] };

function setup({ reply, connectors = ['mp'], conn = CONN } = {}) {
  const tmp = fs.mkdtempSync(path.join(os.tmpdir(), 'conn-'));
  const cfg = loadConfig({ BOTS_HOME: path.join(tmp, 'home'), BOTS_DATA: path.join(tmp, 'data'), BOTS_SECRETS: path.join(tmp, 'sec'), BOTS_CTL: path.join(tmp, 'ctl') });
  fs.mkdirSync(cfg.home, { recursive: true });
  fs.mkdirSync(path.join(cfg.secrets, '_shared'), { recursive: true });
  fs.mkdirSync(path.join(cfg.secrets, 'alpha'), { recursive: true });
  fs.writeFileSync(path.join(cfg.secrets, '_shared/mp-user'), 'svc-user\n');
  fs.writeFileSync(path.join(cfg.secrets, 'alpha/mp-secret'), 'p:ss');
  fs.writeFileSync(path.join(cfg.home, '_connectors.json'), JSON.stringify({ mp: conn }));
  const calls = [];
  const fetchFn = async (url, init) => { calls.push({ url, init }); return reply(init); };
  const f = createConnectorsFeature({ cfg, engine: { botDef: n => (n === 'alpha' ? { connectors } : null) }, fetchFn });
  return { cfg, calls, mcp: (data, bot = 'alpha', id = 'mp') => f.ctl.mcp(bot, [id], data) };
}
const json = (o, headers = {}) => new Response(JSON.stringify(o), { headers: { 'content-type': 'application/json', ...headers } });

test('botdef: connectors default empty, validated', () => {
  assert.deepEqual(parseBot('alpha', { description: 'x' }).connectors, []);
  assert.deepEqual(parseBot('alpha', { description: 'x', connectors: ['mixpanel'] }).connectors, ['mixpanel']);
  for (const bad of ['mixpanel', ['Bad'], [1], Array(11).fill('abc')]) assert.throws(() => parseBot('alpha', { description: 'x', connectors: bad }), BotDefError);
});

test('mcp.json and policy allow entries only for bots with a connector', () => {
  const s = setup({ reply: () => json({}) });
  const with_ = parseBot('alpha', { description: 'x', connectors: ['mp'] });
  const without = parseBot('alpha', { description: 'x' });
  assert.deepEqual(mcpFor(without, s.cfg), MCP_EMPTY);
  assert.deepEqual(mcpFor(with_, s.cfg), { mcpServers: { mp: { type: 'stdio', command: path.join(s.cfg.binDir, 'bots'), args: ['mcp', 'mp'], env: { BOTS_SOCK: `${s.cfg.ctlDir}/alpha/bots.sock` } } } });
  assert.ok(policyFor(with_, s.cfg).permissions.allow.includes('mcp__mp__Run-Query'));
  assert.ok(!policyFor(without, s.cfg).permissions.allow.some(a => a.startsWith('mcp__')));
});

test('rejects a bot without the connector and an unknown connector', async () => {
  const s = setup({ reply: () => json({}), connectors: [] });
  assert.deepEqual(await s.mcp({ message: { jsonrpc: '2.0', id: 1, method: 'ping' } }), { ok: false, error: 'connector not allowed' });
  const t = setup({ reply: () => json({}), connectors: ['nope'] });
  assert.deepEqual(await t.mcp({ message: {} }, 'alpha', 'nope'), { ok: false, error: 'unknown connector' });
  assert.equal(s.calls.length + t.calls.length, 0);
});

test('disallowed tools/call is answered locally; notifications get nothing', async () => {
  const s = setup({ reply: () => json({}) });
  const r = await s.mcp({ message: { jsonrpc: '2.0', id: 7, method: 'tools/call', params: { name: 'Delete-Everything' } } });
  assert.equal(r.messages[0].id, 7);
  assert.ok(r.messages[0].error);
  assert.deepEqual((await s.mcp({ message: { jsonrpc: '2.0', method: 'tools/call', params: { name: 'X' } } })).messages, []);
  assert.equal(s.calls.length, 0);
});

test('upstream call: auth header, session round trip, JSON reply', async () => {
  const s = setup({ reply: () => json({ jsonrpc: '2.0', id: 1, result: { ok: 1 } }, { 'mcp-session-id': 'S1' }) });
  const r = await s.mcp({ message: { jsonrpc: '2.0', id: 1, method: 'tools/call', params: { name: 'Run-Query' } }, session: 'S0' });
  assert.deepEqual(r, { ok: true, session: 'S1', messages: [{ jsonrpc: '2.0', id: 1, result: { ok: 1 } }] });
  const { url, init } = s.calls[0];
  assert.equal(url, CONN.url);
  assert.equal(init.headers.Authorization, 'Bearer Basic ' + Buffer.from('svc-user:p:ss').toString('base64'));
  assert.equal(init.headers['Mcp-Session-Id'], 'S0');
  assert.equal(init.headers.Accept, 'application/json, text/event-stream');
  assert.equal(init.headers['Content-Type'], 'application/json');
});

test('SSE reply is split into messages, 202 gives none, failures never leak', async () => {
  const sse = new Response('event: message\ndata: {"jsonrpc":"2.0","id":1,"result":{}}\n\ndata: {"jsonrpc":"2.0","method":"x"}\n\n', { headers: { 'content-type': 'text/event-stream' } });
  const a = setup({ reply: () => sse });
  assert.equal((await a.mcp({ message: { jsonrpc: '2.0', id: 1, method: 'ping' } })).messages.length, 2);
  const b = setup({ reply: () => new Response(null, { status: 202 }) });
  assert.deepEqual((await b.mcp({ message: { jsonrpc: '2.0', method: 'notifications/initialized' } })).messages, []);
  const c = setup({ reply: () => { throw new Error('boom Bearer Basic SECRET'); } });
  const r = await c.mcp({ message: { jsonrpc: '2.0', id: 3, method: 'ping' } });
  assert.equal(r.messages[0].id, 3);
  assert.ok(!JSON.stringify(r).includes('SECRET'));
});

test('tools/list is filtered to the allow list', async () => {
  const s = setup({ reply: () => json({ jsonrpc: '2.0', id: 2, result: { tools: [{ name: 'Run-Query' }, { name: 'Delete-Thing' }] } }) });
  const r = await s.mcp({ message: { jsonrpc: '2.0', id: 2, method: 'tools/list' } });
  assert.deepEqual(r.messages[0].result.tools, [{ name: 'Run-Query' }]);
});

test('parseConnector: http url and bad refs are rejected', async () => {
  const { parseConnector } = await import('../lib/connectors.js');
  assert.ok(parseConnector(CONN));
  assert.equal(parseConnector({ ...CONN, url: 'http://x.example/mcp' }), null);
  assert.equal(parseConnector({ ...CONN, auth: { ...CONN.auth, user: '../x' } }), null);
});

test('bots mcp bridge: line in, ctl request out, reply lines back, session kept', async () => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'bridge-'));
  const sock = path.join(dir, 's.sock');
  const reqs = [];
  const srv = net.createServer(c => {
    let b = '';
    c.on('data', d => { b += d; if (b.includes('\n')) { const r = JSON.parse(b); reqs.push(r); c.end(JSON.stringify({ ok: true, session: 'S9', messages: [{ jsonrpc: '2.0', id: r.data.message.id, result: {} }] }) + '\n'); } });
  });
  await new Promise(r => srv.listen(sock, r));
  const p = spawn(path.resolve('opt/bin/bots'), ['mcp', 'mp'], { env: { PATH: process.env.PATH, BOTS_SOCK: sock } });
  let out = '';
  p.stdout.on('data', d => { out += d; });
  p.stdin.end('{"jsonrpc":"2.0","id":1,"method":"a"}\n{"jsonrpc":"2.0","id":2,"method":"b"}\n');
  assert.equal(await new Promise(r => p.on('close', r)), 0);
  srv.close();
  assert.deepEqual(reqs.map(r => [r.cmd, r.args, r.data.session]), [['mcp', ['mp'], undefined], ['mcp', ['mp'], 'S9']]);
  assert.deepEqual(out.trim().split('\n').map(l => JSON.parse(l).id), [1, 2]);
});
