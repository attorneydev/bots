import { test } from 'node:test';
import assert from 'node:assert';
import fs from 'node:fs';
import { subagents, toolCounts, lite } from '../lib/stream.js';
import { createParser, parseAll, outcome } from '../lib/providers/claude.js';

const L = (o) => JSON.stringify(o) + '\n';
const SID = '8784e58b-1111-2222-3333-444455556666';
const FIXTURE =
  L({ type: 'system', subtype: 'init', session_id: SID, model: 'claude-haiku-5-5', cwd: '/x' }) +
  L({ type: 'rate_limit_event', session_id: SID }) +
  L({ type: 'assistant', session_id: SID, message: { content: [
    { type: 'text', text: 'hello' },
    { type: 'tool_use', name: 'Bash', input: { command: 'x'.repeat(300) } },
  ] } }) +
  L({ type: 'user', session_id: SID, message: { content: [
    { type: 'tool_result', tool_use_id: 't1', content: 'boom', is_error: true },
    { type: 'tool_result', tool_use_id: 't2', content: [{ type: 'text', text: 'a' }, { type: 'text', text: 'b' }], is_error: false },
  ] } }) +
  L({ type: 'result', subtype: 'success', is_error: false, result: 'fin', num_turns: 2, total_cost_usd: 0.5, session_id: SID });

test('parses init, text, tool, tool_result and result', () => {
  const ev = parseAll(FIXTURE);
  assert.equal(ev.length, 6);
  assert.deepEqual(ev[0], { type: 'init', sessionId: SID, model: 'claude-haiku-5-5' });
  assert.deepEqual(ev[1], { type: 'text', text: 'hello' });
  assert.equal(ev[2].type, 'tool');
  assert.equal(ev[2].name, 'Bash');
  assert.equal(ev[2].input.length, 200);
  assert.deepEqual(ev[3], { type: 'tool_result', isError: true, text: 'boom', id: 't1' });
  assert.deepEqual(ev[4], { type: 'tool_result', isError: false, text: 'ab', id: 't2' });
  assert.deepEqual(ev[5], { type: 'result', subtype: 'success', isError: false, text: 'fin', numTurns: 2, costUsd: 0.5, sessionId: SID });
});

test('tool_result text is cut to 500 chars', () => {
  const ev = parseAll(L({ type: 'user', message: { content: [{ type: 'tool_result', content: 'y'.repeat(900) }] } }));
  assert.equal(ev[0].text.length, 500);
  assert.equal(ev[0].isError, false);
});

test('chunked input', () => {
  const p = createParser();
  const out = [];
  for (let i = 0; i < FIXTURE.length; i += 7) out.push(...p.push(FIXTURE.slice(i, i + 7)));
  out.push(...p.end());
  assert.deepEqual(out, parseAll(FIXTURE));
});

test('skips invalid lines anywhere', () => {
  const ev = parseAll('{"type":"assistant","mess\n' + FIXTURE + 'not json\n' + L({ type: 'assistant', message: { content: [{ type: 'text', text: 'late' }] } }));
  assert.equal(ev.length, 7);
  assert.deepEqual(ev[6], { type: 'text', text: 'late' });
});

test('truncated last line without newline', () => {
  const good = JSON.stringify({ type: 'assistant', message: { content: [{ type: 'text', text: 'z' }] } });
  let p = createParser();
  assert.deepEqual(p.push(good), []);
  assert.deepEqual(p.end(), [{ type: 'text', text: 'z' }]);
  p = createParser();
  p.push(good.slice(0, 20));
  assert.deepEqual(p.end(), []);
});

test('outcome', () => {
  const r = (o) => ({ type: 'result', subtype: 'success', isError: false, text: 't', numTurns: 1, costUsd: 0, sessionId: 's', ...o });
  assert.deepEqual(outcome([{ type: 'text', text: 'x' }]), { status: 'interrupted', result: null, authFailed: false, limited: false, quota: null });
  assert.equal(outcome([r({ subtype: 'error_during_execution', isError: true, numTurns: 0 })]).status, 'gone');
  assert.equal(outcome([r({ isError: true, numTurns: 3 })]).status, 'error');
  const lim = outcome([r({ subtype: 'error_during_execution', isError: true, numTurns: 0, text: 'Usage limit reached' })]);
  assert.deepEqual([lim.status, lim.limited], ['error', true]); // a limit is not a lost session
  const o = outcome([r({ text: 'old' }), r({ text: 'answer' })]);
  assert.equal(o.status, 'done');
  assert.equal(o.result.text, 'answer');
});


test('auth failure fixture sets authFailed', () => {
  assert.equal(outcome(parseAll(fs.readFileSync(new URL('./fixtures/auth-fail.jsonl', import.meta.url), 'utf8'))).authFailed, true);
  assert.equal(outcome(parseAll(L({ type: 'result', subtype: 'success', is_error: false, result: 'ok' }))).authFailed, false);
  // no bare 401 rule
  assert.equal(outcome(parseAll(L({ type: 'result', subtype: 'success', is_error: true, result: 'Tool failed: HTTP 401 from example.com' }))).authFailed, false);
  const evs = parseAll(L({ type: 'assistant', error: 'rate_limit', message: { content: [] } }));
  assert.deepEqual(evs, [{ type: 'api_error', error: 'rate_limit' }]);
  assert.equal(outcome(evs).authFailed, false);
});

test('the fixture result text alone is detected; an error line without content is kept', () => {
  const text = parseAll(fs.readFileSync(new URL('./fixtures/auth-fail.jsonl', import.meta.url), 'utf8')).findLast(e => e.type === 'result').text;
  assert.equal(outcome(parseAll(L({ type: 'result', subtype: 'success', is_error: true, result: text }))).authFailed, true);
  assert.deepEqual(parseAll(L({ type: 'assistant', error: 'authentication_failed' })), [{ type: 'api_error', error: 'authentication_failed' }]);
});

test('limit fixture, auth failure and normal error', () => {
  const lim = outcome(parseAll(fs.readFileSync(new URL('./fixtures/limit.jsonl', import.meta.url), 'utf8')));
  assert.equal(lim.limited, true);
  assert.equal(lim.authFailed, false);
  assert.equal(lim.status, 'error');
  const auth = outcome(parseAll(fs.readFileSync(new URL('./fixtures/auth-fail.jsonl', import.meta.url), 'utf8')));
  assert.equal(auth.limited, false);
  assert.equal(outcome(parseAll(L({ type: 'result', subtype: 'success', is_error: true, result: 'Tool failed: HTTP 500' }))).limited, false);
  assert.equal(outcome(parseAll(L({ type: 'result', subtype: 'success', is_error: true, result: 'Rate limit hit' }))).limited, true);
  assert.equal(outcome(parseAll(L({ type: 'result', subtype: 'success', is_error: false, result: 'usage limit docs' }))).limited, false);
});

test('limited: auth wins, error result required, context limit is not a usage limit', () => {
  const e = (extra) => parseAll(L({ type: 'assistant', error: 'authentication_failed', message: { content: [] } }) + L({ type: 'result', subtype: 'success', is_error: true, result: 'usage limit reached', num_turns: 1 }) + extra);
  assert.equal(outcome(e('')).limited, false);
  const ev = parseAll(L({ type: 'assistant', error: 'rate_limit', message: { content: [] } }) + L({ type: 'result', subtype: 'success', is_error: true, result: 'API Error: 500', num_turns: 1 }));
  assert.equal(outcome(ev).limited, true); // event + error result
  const ok = parseAll(L({ type: 'assistant', error: 'rate_limit', message: { content: [] } }) + L({ type: 'result', subtype: 'success', is_error: false, result: 'fine', num_turns: 1 }));
  assert.equal(outcome(ok).limited, false);
  assert.equal(outcome(parseAll(L({ type: 'result', subtype: 'success', is_error: true, result: 'Context limit reached' }))).limited, false);
});

test('toolSummary: plain lines per tool', async () => {
  const { toolSummary } = await import('../lib/stream.js');
  assert.equal(toolSummary('Bash', { command: 'ls -la', description: 'List project files' }), 'List project files');
  assert.equal(toolSummary('Bash', { command: 'ls' }), 'Running a command');
  assert.equal(toolSummary('WebFetch', { url: 'https://apps.apple.com/app/id1' }), 'Reading apps.apple.com');
  assert.equal(toolSummary('Read', { file_path: '/srv/x/project/app/README.md' }), 'Reading README.md');
  assert.equal(toolSummary('TodoWrite', { todos: [{ content: 'a', status: 'completed' }, { content: 'b', activeForm: 'Checking ranks', status: 'in_progress' }] }), 'Checking ranks');
  assert.equal(toolSummary('mcp__mixpanel__Run-Query', {}), 'mixpanel: Run Query');
  assert.equal(toolSummary('Weird', null), 'Weird');
});

test('subagents: parallel cards from Task/Agent calls, their steps stay out of the lead, old runs give none', () => {
  const A = (c, parent, t) => L({ type: 'assistant', parent_tool_use_id: parent, timestamp: t, message: { content: c } });
  const R = (id, err, parent, t, txt) => L({ type: 'user', parent_tool_use_id: parent, timestamp: t, message: { content: [{ type: 'tool_result', tool_use_id: id, content: txt ?? 'x', is_error: err }] } });
  const ev = parseAll(
    A([{ type: 'tool_use', id: 'a', name: 'Agent', input: { subagent_type: 'coder', description: 'Fix it', prompt: 'p' } }, { type: 'tool_use', id: 'b', name: 'Task', input: { subagent_type: 'reviewer', description: 'Review it' } }], null, '2026-12-11T10:00:00.000Z') +
    A([{ type: 'tool_use', id: 'a1', name: 'Read', input: { file_path: '/x/unit.js' } }], 'a', '2026-12-11T10:00:05.000Z') +
    R('a1', false, 'a') +
    A([{ type: 'tool_use', id: 'a2', name: 'Bash', input: { description: 'Running npm test' } }], 'a') +
    R('a', false, null, '2026-12-11T10:00:30.000Z', '  The fix is\n\ncommitted.  ') +
    A([{ type: 'tool_use', id: 'z', name: 'Bash', input: {} }], null));
  const s = subagents(ev);
  assert.equal(s.length, 2);
  assert.deepEqual(lite(s)[0], { id: 'a', type: 'coder', description: 'Fix it', status: 'done', steps: 2, lastStep: 'Running npm test', startedAt: Date.parse('2026-12-11T10:00:00Z'), endedAt: Date.parse('2026-12-11T10:00:30Z'), summary: 'The fix is committed.' });
  assert.equal(s[1].summary, '');
  assert.equal(subagents(parseAll(A([{ type: 'tool_use', id: 'q', name: 'Agent', input: {} }]) + R('q', true, null, null, 'boom ' + 'y'.repeat(900)))).at(0).summary.length, 500);
  assert.equal(s[1].status, 'running');
  assert.equal(s[1].steps, 0);
  assert.equal(subagents(parseAll(R('b', true, null))).length, 0);
  assert.equal(subagents(parseAll(A([{ type: 'tool_use', id: 'q', name: 'Agent', input: {} }]) + R('q', true))).at(0).status, 'failed');
  assert.deepEqual(subagents(parseAll(FIXTURE)), []);
});

test('subagents: background agent stays running after the ACK until its task_notification; result and stepList', () => {
  const A = (c, parent, t) => L({ type: 'assistant', parent_tool_use_id: parent, timestamp: t, message: { content: c } });
  const R = (id, content, parent, t) => L({ type: 'user', parent_tool_use_id: parent, timestamp: t, message: { content: [{ type: 'tool_result', tool_use_id: id, content }] } });
  const S = (o) => L({ type: 'system', ...o });
  const head = A([{ type: 'tool_use', id: 'bg', name: 'Agent', input: { subagent_type: 'coder', description: 'Slow', run_in_background: true } },
    { type: 'tool_use', id: 'fg', name: 'Agent', input: { subagent_type: 'reviewer', description: 'Quick' } }], null, '2026-12-11T10:00:00.000Z') +
    S({ subtype: 'task_started', task_id: 'T1', tool_use_id: 'bg', is_backgrounded: true, description: 'Slow' }) +
    R('bg', 'Async agent launched', null, '2026-12-11T10:00:01.000Z') +
    A([{ type: 'tool_use', id: 's1', name: 'Bash', input: { description: 'Running tests' } }], 'bg', '2026-12-11T10:00:05.000Z') +
    R('s1', 'boom', 'bg') +
    R('fg', 'y'.repeat(5000), null, '2026-12-11T10:00:20.000Z') +
    S({ subtype: 'task_progress', task_id: 'T1', tool_use_id: 'bg', description: 'Reading x', usage: { tool_uses: 3 } }) +
    S({ subtype: 'task_updated', task_id: 'T1', patch: { status: 'completed' } });
  let s = subagents(parseAll(head));
  assert.equal(s[0].status, 'running');
  assert.equal(s[0].steps, 3);
  assert.equal(s[0].lastStep, 'Reading x');
  assert.deepEqual(s[0].stepList, [{ tool: 'Bash', summary: 'Running tests', at: Date.parse('2026-12-11T10:00:05Z'), ok: true }]);
  assert.equal(s[1].status, 'done');
  assert.equal(s[1].result.length, 4000);
  s = subagents(parseAll(head + S({ subtype: 'task_notification', task_id: 'T1', tool_use_id: 'bg', status: 'completed', summary: 'all done' })));
  assert.equal(s[0].status, 'done');
  assert.equal(s[0].result, 'all done');
  s = subagents(parseAll(head + S({ subtype: 'task_notification', task_id: 'T1', tool_use_id: 'bg', status: 'stopped', summary: 'x' })));
  assert.equal(s[0].status, 'failed');
  assert.deepEqual(Object.keys(lite(s, true)[0]).includes('stepList'), false);
});

test('tool events: short fields unchanged, long copies only when longer', () => {
  const ev = parseAll(L({ type: 'assistant', message: { content: [{ type: 'tool_use', id: 'x', name: 'Bash', input: { command: 'c'.repeat(3000) } }] } }) +
    L({ type: 'user', message: { content: [{ type: 'tool_result', tool_use_id: 'x', content: 'r'.repeat(6000) }, { type: 'tool_result', tool_use_id: 'y', content: 'ok' }] } }));
  assert.equal(ev[0].input.length, 200);
  assert.equal(ev[0].inputFull.length, 2000);
  assert.equal(ev[1].text.length, 500);
  assert.equal(ev[1].resultFull.length, 4000);
  assert.ok(!('resultFull' in ev[2]));
});

test('structured quota signal and reset time', () => {
  const reset = '2026-12-17T18:00:00.000Z';
  const secs = Date.parse(reset) / 1000;
  const evs = parseAll(L({ type: 'rate_limit_event', rate_limit_info: { status: 'rejected', resetsAt: secs } }));
  assert.deepEqual(evs, [{ type: 'quota', limited: true, resetAt: reset }]);
  const limit = fs.readFileSync(new URL('./fixtures/limit.jsonl', import.meta.url), 'utf8');
  const out = outcome([...evs, ...parseAll(limit)]);
  assert.equal(out.limited, true);
  assert.deepEqual(out.quota, { limited: true, resetAt: reset });
  assert.deepEqual(parseAll(L({ type: 'rate_limit_event', session_id: SID, rate_limit_info: { status: 'allowed', resetsAt: secs } })), [{ type: 'quota', limited: false, resetAt: reset }]);
  // only a structured hint is used: the fixture's "reset at 3pm" text is not parsed
  assert.deepEqual(outcome(parseAll(limit)).quota, { limited: true, resetAt: null });
  const fromResult = outcome(parseAll(L({ type: 'result', subtype: 'success', is_error: true, result: 'usage limit reached', num_turns: 1, resets_at: reset })));
  assert.deepEqual(fromResult.quota, { limited: true, resetAt: reset });
});

test('toolCounts: lead tool calls by category, sub-agent launches and their own calls left out, failed results counted', () => {
  const A = (c, parent) => L({ type: 'assistant', parent_tool_use_id: parent, message: { content: c } });
  const R = (id, err, parent) => L({ type: 'user', parent_tool_use_id: parent, message: { content: [{ type: 'tool_result', tool_use_id: id, content: 'x', is_error: err }] } });
  const u = (id, name) => ({ type: 'tool_use', id, name, input: {} });
  const c = toolCounts(parseAll(A([u('1', 'Read'), u('2', 'Read'), u('3', 'Edit'), u('4', 'Bash'), u('5', 'Grep'), u('6', 'WebFetch'), u('7', 'mcp__x__y'), u('8', 'Agent')]) +
    A([u('9', 'Read')], '8') + R('9', true, '8') + R('4', true, null) + R('1', false, null)));
  assert.deepEqual(c, { read: 2, edit: 1, command: 1, search: 1, web: 1, other: 1, failed: 1 });
});
