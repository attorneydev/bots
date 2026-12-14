// Parser for `claude -p --output-format stream-json --verbose` output (jsonl).

// One plain line for the chat about what a tool call is doing (the raw input stays in the run detail).
const base = p => String(p ?? '').split('/').filter(Boolean).pop() ?? '';
const host = u => { try { return new URL(u).host; } catch { return ''; } };
export function toolSummary(name, i = {}) {
  i = i && typeof i === 'object' ? i : {};
  const s = (() => {
    switch (name) {
      case 'TodoWrite': { const t = (i.todos ?? []).find(x => x?.status === 'in_progress'); return t ? t.activeForm || t.content : 'Planning'; }
      case 'Bash': return i.description || 'Running a command';
      case 'Agent': case 'Task': return 'Sub-agent: ' + (i.description || 'working');
      case 'WebSearch': return 'Searching the web: ' + (i.query ?? '');
      case 'WebFetch': return 'Reading ' + (host(i.url) || 'a web page');
      case 'Read': return 'Reading ' + base(i.file_path);
      case 'Write': case 'Edit': case 'MultiEdit': case 'NotebookEdit': return 'Writing ' + base(i.file_path ?? i.notebook_path);
      case 'Glob': case 'Grep': return 'Looking through files' + (i.pattern ? ': ' + i.pattern : '');
      default: {
        const m = /^mcp__([^_]+(?:_[^_]+)*)__(.+)$/.exec(name ?? '');
        return m ? `${m[1]}: ${m[2].replaceAll('-', ' ')}` : String(name ?? 'Working');
      }
    }
  })();
  return String(s).replace(/\s+/g, ' ').trim().slice(0, 120);
}

// the longer copy of a cut text, only when there is more than the short field holds
const full = (t, short, long, key) => t.length > short ? { [key]: t.slice(0, long) } : {};

function toEvents(m) {
  // ids link a sub-agent's Task/Agent call to its steps (`parent`) and its end; `at` is the stream's own timestamp
  const link = {};
  if (m?.parent_tool_use_id) link.parent = m.parent_tool_use_id;
  const ts = Date.parse(m?.timestamp ?? m?.written_at);
  if (ts) link.at = ts;
  const items = m?.message?.content;
  switch (m?.type) {
    case 'system':
      if (m.subtype === 'init') return [{ type: 'init', sessionId: m.session_id, model: m.model }];
      // background sub-agent lifecycle: id = the lead's Agent/Task tool_use_id; taskId is all `task_updated` carries
      if (/^task_(started|progress|notification)$/.test(m.subtype)) return [{ type: 'task', subtype: m.subtype.slice(5), id: m.tool_use_id, taskId: m.task_id, status: m.status,
        background: m.is_backgrounded === true, description: String(m.description ?? '').slice(0, 120), summary: String(m.summary ?? '').slice(0, 4000),
        toolUses: m.usage?.tool_uses, lastTool: m.last_tool_name, ...link }];
      return [];
    case 'assistant':
      return [...(typeof m.error === 'string' ? [{ type: 'api_error', error: m.error }] : []), ...(Array.isArray(items) ? items : []).flatMap((c) => {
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
        numTurns: m.num_turns, costUsd: m.total_cost_usd, sessionId: m.session_id }];
    default:
      return [];
  }
}

// Sub-agents of a run, from its events: [{ id, type, description, status: running|done|failed, steps, lastStep, startedAt, endedAt, summary, result, stepList }].
// `summary` = the final report (or its error), whitespace-collapsed, max 500 chars.
// Their own tool calls (events with `parent`) are counted here and kept out of the lead's chat line. Old runs: no ids, empty list.
// A foreground agent ends with the lead's tool_result. A background one (run_in_background / task_started.is_backgrounded) gets only an
// immediate ACK there; it stays running until its task_notification. `result`: final text (<= 4000 chars); `stepList`: its last 50 tool calls.
export function subagents(events) {
  const by = new Map(), tasks = new Map();
  const end = (a, ok, at, text) => { a.status = ok ? 'done' : 'failed'; a.endedAt = at ?? null; if (text) { a.result = String(text).slice(0, 4000); a.summary = String(text).replace(/\s+/g, ' ').trim().slice(0, 500); } };
  for (const e of events) {
    if (e.type === 'tool' && e.agent && e.id) by.set(e.id, { id: e.id, type: e.agent.type, description: e.agent.description, status: 'running', steps: 0, lastStep: null, startedAt: e.at ?? null, endedAt: null, summary: '', result: '', stepList: [], bg: e.background === true });
    else if (e.type === 'tool' && by.has(e.parent)) { const a = by.get(e.parent); a.steps++; a.lastStep = e.summary; a.stepList.push({ tool: e.name, summary: e.summary, at: e.at ?? null, ok: null, id: e.id }); if (a.stepList.length > 50) a.stepList.shift(); }
    else if (e.type === 'tool_result' && e.parent && by.has(e.parent)) { const st = by.get(e.parent).stepList.findLast(x => x.id === e.id); if (st) st.ok = !e.isError; }
    else if (e.type === 'tool_result' && !e.parent && by.has(e.id)) { const a = by.get(e.id); if (!a.bg || e.isError) end(a, !e.isError, e.at, e.resultFull ?? e.text); }
    else if (e.type === 'task' && by.has(e.id)) {
      const a = by.get(e.id);
      if (e.taskId) tasks.set(e.taskId, a);
      if (e.subtype === 'started' && e.background) a.bg = true;
      if (e.subtype === 'progress' && e.description) { a.lastStep = e.description; if (e.toolUses > a.steps) a.steps = e.toolUses; }
      if (e.subtype === 'notification') end(a, e.status === 'completed', e.at, e.summary);
    }
  }
  return [...by.values()].map(({ bg, ...a }) => { a.stepList = a.stepList.map(({ id, ...s }) => s); return a; });
}
// Lead tool calls by category (sub-agent launches and the agents' own calls are not counted) + failed lead tool results: the chip's one-line summary.
const CAT = { Read: 'read', NotebookRead: 'read', Edit: 'edit', Write: 'edit', MultiEdit: 'edit', NotebookEdit: 'edit', Bash: 'command', BashOutput: 'command', KillShell: 'command', Grep: 'search', Glob: 'search', LS: 'search', WebFetch: 'web', WebSearch: 'web' };
export function toolCounts(events) {
  const c = { read: 0, edit: 0, command: 0, search: 0, web: 0, other: 0, failed: 0 };
  for (const e of events) {
    if (e.parent) continue;
    if (e.type === 'tool' && !e.agent) c[CAT[e.name] ?? 'other']++;
    else if (e.type === 'tool_result' && e.isError) c.failed++;
  }
  return c;
}
// The chat stream and the saved run keep the list small: no stepList, and the saved run no result either.
export const lite = (list, withResult) => list.map(({ stepList, result, ...a }) => withResult ? { ...a, result } : a);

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

export const AUTH_RE = /authentication_failed|invalid api key|oauth token has expired|invalid bearer token|please run \/login|oauth access token is invalid|failed to authenticate/i;

export function outcome(events) {
  const result = events.findLast((e) => e.type === 'result') ?? null;
  const authFailed = events.some((e) => e.type === 'api_error' && e.error === 'authentication_failed')
    || (result?.isError === true && AUTH_RE.test(result.text ?? ''));
  // shortcut: no real capture yet; replace the synthetic fixture with the first real one from <serverDir>/runs
  const text = String(result?.text ?? '');
  const limited = !authFailed && result?.isError === true && !/context/i.test(text)
    && (events.some((e) => e.type === 'api_error' && e.error === 'rate_limit') || /usage limit|rate limit|limit reached/i.test(text));
  if (!result) return { status: 'interrupted', result: null, authFailed, limited };
  if (!limited && result.subtype === 'error_during_execution' && result.isError && result.numTurns === 0) return { status: 'gone', result, authFailed, limited };
  return { status: result.isError ? 'error' : 'done', result, authFailed, limited };
}
