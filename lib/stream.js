// Driver-neutral helpers for the normalized run events. Each provider adapter
// (lib/providers/<driver>.js) turns its own raw CLI output into these events.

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

// A provider-supplied reset hint as an ISO string: epoch seconds, epoch milliseconds or an ISO timestamp.
// Anything else is unknown (null); the engine then falls back to the configured hold delay.
export function resetTime(v) {
  if (typeof v === 'number') {
    if (!Number.isFinite(v) || v <= 0) return null;
    const ms = v < 1e12 ? v * 1000 : v; // 2026 in seconds is ~1.8e9, in milliseconds ~1.8e12
    const d = new Date(ms);
    return Number.isNaN(d.getTime()) ? null : d.toISOString();
  }
  if (typeof v === 'string') {
    const s = v.trim();
    if (!s) return null;
    if (/^\d+$/.test(s)) return resetTime(Number(s));
    const t = Date.parse(s);
    return Number.isNaN(t) ? null : new Date(t).toISOString();
  }
  return null;
}

export const AUTH_RE = /authentication_failed|invalid api key|oauth token has expired|invalid bearer token|please run \/login|oauth access token is invalid|failed to authenticate/i;
