// Codex CLI adapter — normalization prototype only.
//
// Task 2 requires reusable provider authentication to live in a trusted process or a
// narrowly scoped inference broker outside the bot execution identity, and requires the
// adapter to enforce a preset's command, filesystem and network restrictions before it
// may run one. Neither exists yet, so this adapter is deliberately NOT executable:
// lib/providers/index.js only exposes it to fixture tests, lib/providers.js keeps the
// driver out of SUPPORTED_DRIVERS, and loadProviderCatalog forces configured instances
// of it to `enabled: false`. Do not add it to the executable registry before the
// credential and preset checks in the plan pass.
//
// The fixtures under test/fixtures/codex-*.jsonl are synthetic, derived from the
// documented `codex exec --json` event shapes; no captured run is used.
import { toolSummary, resetTime, AUTH_RE } from '../stream.js';

export const driver = 'codex';
export const executable = false;
export const prototype = true;
// No preset can be enforced until the adapter owns an equivalent of Claude's settings,
// hooks, MCP config and systemd restrictions.
export const presets = new Set();
export const cli = 'codex';
export const pinnedCli = null; // set together with the credential broker before enabling

export function supportsPreset() {
  return false;
}

export function controlFiles() {
  return [];
}

export function launch() {
  throw new Error('codex adapter is not executable: credential isolation and preset enforcement are not implemented');
}

export function sessionArgs() {
  throw new Error('codex native session resume is not implemented');
}

// ---- codex exec --json normalization

const LIMIT_RE = /usage limit|rate limit|limit reached|quota exceeded|too many requests/i;
const cut = (s, n) => String(s ?? '').slice(0, n);
const full = (t, short, long, key) => t.length > short ? { [key]: t.slice(0, long) } : {};

function errorText(e) {
  if (typeof e === 'string') return e;
  if (e && typeof e === 'object') return String(e.message ?? e.detail ?? e.code ?? '');
  return '';
}

function errorReset(e) {
  if (!e || typeof e !== 'object') return null;
  return resetTime(e.resets_at ?? e.resetsAt ?? e.reset_at ?? e.resetAt ?? e.quota_reset_at);
}

// Normalized error code: the runner's classification only needs auth vs quota vs other.
function errorCode(e) {
  const text = `${errorText(e)} ${typeof e === 'object' && e ? `${e.code ?? ''} ${e.type ?? ''}` : ''}`;
  if (AUTH_RE.test(text) || (typeof e === 'object' && e && e.status === 401)) return 'authentication_failed';
  if (LIMIT_RE.test(text) || (typeof e === 'object' && e && e.status === 429)) return 'rate_limit';
  return 'api_error';
}

function toolEvent(item, id) {
  switch (item?.type) {
    case 'command_execution': {
      const input = JSON.stringify({ command: item.command ?? '' });
      return { type: 'tool', name: 'Bash', input: cut(input, 200), ...full(input, 200, 2000, 'inputFull'), summary: toolSummary('Bash', { command: item.command ?? '' }), id };
    }
    case 'file_change': {
      const paths = (item.changes ?? item.files ?? []).map(c => c?.path ?? c).filter(Boolean);
      const input = JSON.stringify({ file_path: paths[0] ?? '' });
      return { type: 'tool', name: 'Edit', input: cut(input, 200), ...full(input, 200, 2000, 'inputFull'), summary: toolSummary('Edit', { file_path: paths[0] ?? '' }), id };
    }
    case 'mcp_tool_call': {
      const name = `mcp__${item.server ?? 'mcp'}__${item.tool ?? 'call'}`;
      const input = JSON.stringify(item.arguments ?? {});
      return { type: 'tool', name, input: cut(input, 200), ...full(input, 200, 2000, 'inputFull'), summary: toolSummary(name, item.arguments), id };
    }
    case 'web_search': {
      const input = JSON.stringify({ query: item.query ?? '' });
      return { type: 'tool', name: 'WebSearch', input: cut(input, 200), ...full(input, 200, 2000, 'inputFull'), summary: toolSummary('WebSearch', { query: item.query ?? '' }), id };
    }
    default:
      return null;
  }
}

function resultEvent(item, id) {
  if (item?.type === 'command_execution') {
    const text = cut(item.aggregated_output ?? '', 500);
    return { type: 'tool_result', id, isError: (item.exit_code ?? 0) !== 0, text, ...full(text, 500, 4000, 'resultFull') };
  }
  if (item?.type === 'file_change' || item?.type === 'mcp_tool_call' || item?.type === 'web_search') {
    return { type: 'tool_result', id, isError: item.status === 'failed', text: '' };
  }
  return null;
}

// The parser carries the small amount of state Codex reports outside the result line
// (thread id and the last agent message); normalized events themselves stay stateless.
export function createParser() {
  let buf = '';
  let sessionId = null;
  let lastText = '';
  let turns = 0;
  const handle = (m) => {
    switch (m?.type) {
      case 'thread.started':
        sessionId = typeof m.thread_id === 'string' ? m.thread_id : null;
        return sessionId ? [{ type: 'init', sessionId, model: null }] : [];
      case 'turn.started':
        return [];
      case 'item.started': {
        const ev = toolEvent(m.item, m.item?.id);
        return ev ? [ev] : [];
      }
      case 'item.completed': {
        const item = m.item;
        if (item?.type === 'agent_message') {
          lastText = String(item.text ?? '');
          return lastText ? [{ type: 'text', text: lastText }] : [];
        }
        if (item?.type === 'error') {
          return [{ type: 'api_error', error: errorCode(item), ...(errorReset(item) ? { resetAt: errorReset(item) } : {}) }];
        }
        const ev = resultEvent(item, item?.id);
        return ev ? [ev] : [];
      }
      case 'turn.completed':
        turns++;
        return [{ type: 'result', subtype: 'success', isError: false, text: lastText, numTurns: turns, costUsd: null, sessionId }];
      case 'turn.failed': {
        const err = m.error ?? m;
        return [{ type: 'result', subtype: 'error_during_execution', isError: true, text: errorText(err), numTurns: turns, costUsd: null, sessionId,
          ...(errorReset(err) ? { resetAt: errorReset(err) } : {}) }];
      }
      case 'error':
        return [{ type: 'api_error', error: errorCode(m), ...(errorReset(m) ? { resetAt: errorReset(m) } : {}) }];
      default:
        return [];
    }
  };
  const parseLine = (line) => {
    if (!line.trim()) return [];
    try { return handle(JSON.parse(line)); } catch { return []; }
  };
  return {
    push(chunk) {
      buf += chunk;
      const lines = buf.split('\n');
      buf = lines.pop();
      return lines.flatMap(parseLine);
    },
    end() {
      const rest = buf;
      buf = '';
      return parseLine(rest);
    },
  };
}

export function parseAll(text) {
  const p = createParser();
  return [...p.push(text), ...p.end()];
}

export function outcome(events) {
  const result = events.findLast((e) => e.type === 'result') ?? null;
  const authFailed = events.some((e) => e.type === 'api_error' && e.error === 'authentication_failed')
    || (result?.isError === true && AUTH_RE.test(result.text ?? ''));
  const limited = !authFailed && result?.isError === true
    && (events.some((e) => e.type === 'api_error' && e.error === 'rate_limit') || LIMIT_RE.test(result.text ?? ''));
  const resetAt = limited ? (events.findLast((e) => (e.type === 'quota' || e.type === 'api_error' || e.type === 'result') && e.resetAt)?.resetAt ?? null) : null;
  const quota = limited ? { limited: true, resetAt } : null;
  if (!result) return { status: 'interrupted', result: null, authFailed, limited: false, quota: null };
  return { status: result.isError ? 'error' : 'done', result, authFailed, limited, quota };
}
