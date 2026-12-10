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

function toEvents(m) {
  const items = m?.message?.content;
  switch (m?.type) {
    case 'system':
      return m.subtype === 'init' ? [{ type: 'init', sessionId: m.session_id, model: m.model }] : [];
    case 'assistant':
      return [...(typeof m.error === 'string' ? [{ type: 'api_error', error: m.error }] : []), ...(Array.isArray(items) ? items : []).flatMap((c) => {
        if (c?.type === 'text') return [{ type: 'text', text: c.text }];
        if (c?.type === 'tool_use') return [{ type: 'tool', name: c.name, input: (JSON.stringify(c.input) ?? '').slice(0, 200), summary: toolSummary(c.name, c.input) }];
        return [];
      })];
    case 'user':
      if (!Array.isArray(items)) return [];
      return items.filter((c) => c?.type === 'tool_result').map((c) => {
        const t = Array.isArray(c.content)
          ? c.content.filter((x) => x?.type === 'text').map((x) => x.text).join('')
          : String(c.content ?? '');
        return { type: 'tool_result', isError: c.is_error === true, text: t.slice(0, 500) };
      });
    case 'result':
      return [{ type: 'result', subtype: m.subtype, isError: m.is_error === true, text: m.result,
        numTurns: m.num_turns, costUsd: m.total_cost_usd, sessionId: m.session_id }];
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
