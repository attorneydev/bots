// Claude Code CLI adapter. Owns the launch contract (arguments, credential delivery,
// environment and control files) and the stream-json protocol: parsing, normalized
// events and finish classification. Only normalized events leave this module.
import fs from 'node:fs';
import path from 'node:path';
import { toolSummary, resetTime, AUTH_RE } from '../stream.js';
import { controlFilesFor } from '../policy.js';

export const driver = 'claude';
export const executable = true;
// Presets whose command, filesystem and network restrictions this adapter can enforce
// through the CLI settings, hooks and the systemd unit built in lib/unit.js.
export const presets = new Set(['ops', 'draft', 'sre']);
// Pinned to the CLI the release ships in /opt/bots/claude (lib/admin.js claudeUpdateSteps).
export const cli = 'claude';

export function supportsPreset(preset) {
  return presets.has(preset ?? 'ops');
}

// Browser-safe availability: tells the catalog/health whether the pinned CLI and release
// wrapper exist without exposing paths. A missing binary is a clear status, not a failed run.
export function probe({ cfg }) {
  if (!cfg) return { status: 'ready' };
  try { fs.accessSync(path.join(cfg.claudeBinDir, cli), fs.constants.X_OK); } catch { return { status: 'missing_binary', detail: 'claude CLI is not installed' }; }
  try { fs.accessSync(cfg.wrap, fs.constants.X_OK); } catch { return { status: 'missing_binary', detail: 'claude wrapper is not installed' }; }
  return { status: 'ready' };
}

// The files the runner writes to the bot's control directory before launch.
export function controlFiles({ bot, common, project = null, cfg }) {
  return controlFilesFor(bot, common, cfg, project);
}

// Native session arguments. A resume continues the provider session; a new run gets its own id and label.
export function sessionArgs({ bot, run }) {
  if (run.resume) return ['--resume', run.sessionId];
  const stamp = run.unit.slice(`bots-${bot.name}-`.length);
  return ['--session-id', run.sessionId, '-n', `${bot.name} ${stamp}`];
}

// systemd credential props, environment and CLI argv for one run. Isolation props,
// stdio files and the systemd-run skeleton stay in lib/unit.js (shared by every driver).
export function launch({ bot, run, cfg, project = null, selection }) {
  if (!supportsPreset(bot.preset)) throw new Error(`provider ${driver} does not support preset ${bot.preset}`);
  const sre = bot.preset === 'sre';
  const n = bot.name;
  const data = `${cfg.data}/${n}`;
  const ctl = `${cfg.ctlDir}/${n}`;
  const model = selection.model;
  const effort = selection.options?.effort ?? 'medium';
  const fallbackModel = selection.options?.fallbackModel;
  const props = [
    `LoadCredential=claude-token:${cfg.tokenPath}`,
  ];
  const env = [
    `HOME=${sre ? cfg.serverHome : data}`,
    `PATH=${cfg.claudeBinDir}:${cfg.binDir}:${sre ? `${cfg.serverHome}/.local/bin:/usr/local/sbin:/usr/local/bin:/usr/sbin:/usr/bin:/sbin:/bin:/snap/bin` : '/usr/bin:/bin'}`,
    'LANG=C.UTF-8',
    `TZ=${cfg.tz}`,
    `CLAUDE_CONFIG_DIR=${data}/claude`,
    'DISABLE_AUTOUPDATER=1',
    // -p ends at the first result line; a background subagent would still be running and get stopped
    'CLAUDE_CODE_DISABLE_BACKGROUND_TASKS=1',
    // scrub mode forces the default permission mode and a no-new-privileges Bash sandbox; sre passes the token by fd instead
    ...(sre ? ['BOTS_TOKEN_FD=1'] : ['CLAUDE_CODE_SUBPROCESS_ENV_SCRUB=1']),
    `BOTS_BOT=${n}`,
    `BOTS_SOCK=${ctl}/bots.sock`,
  ];
  const argv = [
    cfg.wrap, '-p', '--output-format', 'stream-json', '--verbose',
    '--permission-mode', sre ? 'bypassPermissions' : 'dontAsk', '--setting-sources', '', '--settings', `${ctl}/policy.json`,
    '--append-system-prompt-file', `${ctl}/system.md`,
    '--strict-mcp-config', '--mcp-config', `${ctl}/mcp.json`,
    ...(bot.preset === 'draft' ? [] : ['--agents', `${ctl}/agents.json`]),
    '--model', model,
    ...(fallbackModel ? ['--fallback-model', fallbackModel] : []),
    '--effort', effort,
    ...sessionArgs({ bot, run }),
  ];
  return { props, env, argv };
}

// ---- stream-json parsing

// the longer copy of a cut text, only when there is more than the short field holds
const full = (t, short, long, key) => t.length > short ? { [key]: t.slice(0, long) } : {};

// A structured reset hint on an event or its rate_limit_info (never the human text).
function resetOf(o) {
  if (!o || typeof o !== 'object') return null;
  return resetTime(o.resetsAt ?? o.resets_at ?? o.resetAt ?? o.reset_at ?? o.quota_reset_at ?? o.quotaResetAt);
}
const eventReset = m => resetOf(m?.rate_limit_info) ?? resetOf(m);

function toEvents(m) {
  // ids link a sub-agent's Task/Agent call to its steps (`parent`) and its end; `at` is the stream's own timestamp
  const link = {};
  if (m?.parent_tool_use_id) link.parent = m.parent_tool_use_id;
  const ts = Date.parse(m?.timestamp ?? m?.written_at);
  if (ts) link.at = ts;
  const items = m?.message?.content;
  const resetAt = eventReset(m);
  switch (m?.type) {
    case 'system':
      if (m.subtype === 'init') return [{ type: 'init', sessionId: m.session_id, model: m.model }];
      // background sub-agent lifecycle: id = the lead's Agent/Task tool_use_id; taskId is all `task_updated` carries
      if (/^task_(started|progress|notification)$/.test(m.subtype)) return [{ type: 'task', subtype: m.subtype.slice(5), id: m.tool_use_id, taskId: m.task_id, status: m.status,
        background: m.is_backgrounded === true, description: String(m.description ?? '').slice(0, 120), summary: String(m.summary ?? '').slice(0, 4000),
        toolUses: m.usage?.tool_uses, lastTool: m.last_tool_name, ...link }];
      return [];
    case 'rate_limit_event': {
      // informational unless the provider rejects the request; keep the structured reset, drop the raw payload
      const info = m.rate_limit_info && typeof m.rate_limit_info === 'object' ? m.rate_limit_info : {};
      const status = String(info.status ?? info.state ?? m.status ?? '').toLowerCase();
      const limited = status === 'rejected' || status === 'limited' || status === 'exceeded';
      if (!resetAt && !limited) return [];
      return [{ type: 'quota', limited, ...(resetAt ? { resetAt } : {}) }];
    }
    case 'assistant':
      return [...(typeof m.error === 'string' ? [{ type: 'api_error', error: m.error, ...(resetAt ? { resetAt } : {}) }] : []), ...(Array.isArray(items) ? items : []).flatMap((c) => {
        if (c?.type === 'text') return [{ type: 'text', text: c.text }];
        if (c?.type === 'tool_use') return [{ type: 'tool', name: c.name, input: (JSON.stringify(c.input) ?? '').slice(0, 200), ...full(JSON.stringify(c.input) ?? '', 200, 2000, 'inputFull'), summary: toolSummary(c.name, c.input), id: c.id, ...link,
          ...(c.input?.run_in_background === true ? { background: true } : {}),
          ...(c.name === 'Task' || c.name === 'Agent' ? { agent: { type: String(c.input?.subagent_type ?? ''), description: String(c.input?.description ?? '').slice(0, 120) } } : {}) }];
        return [];
      })];
    case 'user':
      if (!Array.isArray(items)) return [];
      return items.filter((c) => c?.type === 'tool_result').map((c) => {
        const t = Array.isArray(c.content)
          ? c.content.filter((x) => x?.type === 'text').map((x) => x.text).join('')
          : String(c.content ?? '');
        return { type: 'tool_result', isError: c.is_error === true, text: t.slice(0, 500), ...full(t, 500, 4000, 'resultFull'), id: c.tool_use_id, ...link };
      });
    case 'result':
      return [{ type: 'result', subtype: m.subtype, isError: m.is_error === true, text: m.result,
        numTurns: m.num_turns, costUsd: m.total_cost_usd, sessionId: m.session_id, ...(resetAt ? { resetAt } : {}) }];
    default:
      return [];
  }
}

function parseLine(line) {
  if (!line.trim()) return [];
  try { return toEvents(JSON.parse(line)); } catch { return []; }
}

export function createParser() {
  let buf = '';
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

// ---- finish classification

const LIMIT_RE = /usage limit|rate limit|limit reached/i;

export function outcome(events) {
  const result = events.findLast((e) => e.type === 'result') ?? null;
  const authFailed = events.some((e) => e.type === 'api_error' && e.error === 'authentication_failed')
    || (result?.isError === true && AUTH_RE.test(result.text ?? ''));
  const text = String(result?.text ?? '');
  const limited = !authFailed && result?.isError === true && !/context/i.test(text)
    && (events.some((e) => e.type === 'api_error' && e.error === 'rate_limit') || LIMIT_RE.test(text));
  // the newest structured reset hint wins; the human-readable text is never parsed for a time
  const resetAt = limited ? (events.findLast((e) => (e.type === 'quota' || e.type === 'api_error' || e.type === 'result') && e.resetAt)?.resetAt ?? null) : null;
  const quota = limited ? { limited: true, resetAt } : null;
  if (!result) return { status: 'interrupted', result: null, authFailed, limited, quota };
  if (!limited && result.subtype === 'error_during_execution' && result.isError && result.numTurns === 0) return { status: 'gone', result, authFailed, limited, quota };
  return { status: result.isError ? 'error' : 'done', result, authFailed, limited, quota };
}
