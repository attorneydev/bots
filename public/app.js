import { renderMarkdown } from './md.js';
import { $, el, api, enc, when, hooks, nav, icon, avatar, paintAvatar, menu, sheet } from './core.js';
import { createDictation } from './dictate.js';
import { catalog, picker, selectionChip } from './provider-picker.js';

let messagePicker = null, pickerBot = null, pickerGeneration = 0, chatGeneration = 0, pickerEntries = [], chatBot = null;
const botDefault = bot => bot.activeSelection ?? bot.primary ?? { providerId: 'claude', model: bot.model ?? 'opus',
  options: { effort: bot.effort ?? 'medium', ...(bot.fallbackModel ? { fallbackModel: bot.fallbackModel } : {}) } };
const arrow = (from, to) => [selectionChip(pickerEntries, from), el('span', 'handoff-arrow', '→'), selectionChip(pickerEntries, to)];
// T3 Code's notice: the next message goes to another provider, so the conversation is handed over to it.
function showHandoff() {
  const box = $('handoff'), from = chatBot?.sessionSelection;
  const to = chatBot && (messagePicker?.value() ?? botDefault(chatBot));
  box.hidden = !from || !to || $('newses').checked || from.providerId === to.providerId;
  if (!box.hidden) box.replaceChildren(el('span', 'handoff-icon', '⇄'), el('span', 'handoff-text', 'Context handoff pending'), ...arrow(from, to));
}
function resetProviderPicker() {
  pickerGeneration++;
  pickerBot = null;
  messagePicker?.destroy();
  messagePicker = null;
}
function loadProviderPicker(bot) {
  const key = `${bot.name}:${bot.preset}`;
  const defaultSelection = botDefault(bot);
  if (pickerBot === key) { messagePicker?.setDefault(defaultSelection); return; }
  resetProviderPicker();
  pickerBot = key;
  const generation = pickerGeneration;
  catalog().then(entries => {
    if (cur !== bot.name || generation !== pickerGeneration) return;
    if (!entries?.length) { pickerBot = null; return; }
    pickerEntries = entries;
    messagePicker = picker(entries, null, 'Bot default', { defaultSelection, docked: true, preset: bot.preset, onChange: showHandoff });
    $('chatmodel').replaceChildren(messagePicker.root);
    showHandoff();
  });
}

const STATUS = { queued: 'queued', running: 'running…', done: 'done', error: 'error', stopped: 'stopped', interrupted: 'interrupted', gone: 'session gone', limited: 'limit reached' };
const REASON = { unknown_bot: 'Bot not found', paused: 'Paused', queue_full: 'Queue full', breaker: 'Bot temporarily stopped (hourly run limit reached)', bad_reply: 'Reply target is invalid', not_queued: 'That message has already started', no_maintainer: 'There is no maintainer bot', already_sent: 'Already sent to the maintainer' };

let lastSig = null; // renderChat skips a rebuild when nothing changed (keeps hook-added inputs and focus)
let drawn = new Set(), forceEnd = false; // run ids already on screen (no re-animation); scroll to end after own send
let state = null, cur = null, editId = null, replyTo = null, replyLabel = '', es = null, chatTimer = null;
let files = []; // chat attachments { name, path }; up here because openChat may run (from #bot=) before the attachment code

// ---- Bots list
const full = iso => new Date(iso).toLocaleString('en-GB', { weekday: 'short', day: 'numeric', month: 'short', year: 'numeric', hour: '2-digit', minute: '2-digit' }).replace(',', ''); // title of a time: "Fri 11 Dec 2026, 23:07"
const clock = iso => new Date(iso).toLocaleTimeString('en-GB', { hour: '2-digit', minute: '2-digit' });
// Short last-activity stamp: time today, "Yesterday", else day + month.
function short(iso) {
  if (!iso) return '';
  const d = new Date(iso), day = x => new Date(x).setHours(0, 0, 0, 0), diff = Math.round((day(Date.now()) - day(d)) / 864e5);
  return diff === 0 ? clock(iso) : diff === 1 ? 'Yesterday' : d.toLocaleDateString('en-GB', { day: 'numeric', month: 'short' });
}
const dayKey = iso => new Date(iso).toDateString();
function dayLabel(iso) {
  const diff = Math.round((new Date().setHours(0, 0, 0, 0) - new Date(iso).setHours(0, 0, 0, 0)) / 864e5);
  return diff === 0 ? 'Today' : diff === 1 ? 'Yesterday' : new Date(iso).toLocaleDateString('en-GB', { weekday: 'long', day: 'numeric', month: 'long' });
}
const stat = (cls, text, dot) => { const s = el('div', 'stat ' + cls); if (dot) s.append(el('i', 'dot ' + dot)); s.append(text); return s; };

// Status line of a bot row: running > queued > error/limit (paused is a prefix) > paused > next scheduled run.
function statusLine(b) {
  const last = b.lastRun?.status;
  if (b.status === 'running') return stat('run', 'running', 'pulse');
  if (b.status === 'queued') return stat('run', 'queued', 'pulse');
  const paused = b.status === 'paused' ? 'paused · ' : '';
  if (last === 'error' || last === 'gone') return stat('err', paused + STATUS[last] + ' · last: ' + when(b.lastRun.createdAt), 'err');
  if (last === 'limited') return stat('warn', paused + STATUS.limited + ' · last: ' + when(b.lastRun.createdAt), 'warn');
  if (paused) return stat('mut', 'paused');
  if (!b.nextRun) return null;
  const s = stat('', 'next: ' + when(b.nextRun)); s.prepend(icon('clock', 12));
  return s;
}

hooks.renamed.push(() => loadList());
// Unread: a bot's last finished reply is newer than when its chat was last open (kept on the server, so every device agrees).
const unread = b => ['done', 'error'].includes(b.lastRun?.status) && Date.parse(b.lastRun.endedAt || b.lastRun.createdAt) > (b.seenAt ? Date.parse(b.seenAt) : 0);
function markSeen(bot) { // bot: a fresh bot view; tells the server only when something was unread
  if (document.hidden || !unread(bot)) return;
  const at = new Date().toISOString(), inList = state?.bots.find(x => x.name === bot.name);
  bot.seenAt = at; if (inList) { inList.seenAt = at; inList.lastRun = bot.lastRun; renderList(); }
  api(`/bots/${enc(bot.name)}/seen`, {}).catch(() => {});
}
async function loadList() {
  try { state = await api('/state'); } catch (e) { $('list').replaceChildren(el('div', 'banner', 'Error: ' + e.message)); return; }
  try { renderList(); } catch (e) { console.error(e); }
}

function renderList() {
  const list = $('list'); list.replaceChildren();
  $('pausedbar').hidden = !state.paused;
  for (const e of state.errors || []) list.append(el('div', 'banner', e.name + ': ' + e.error));
  for (const n of state.notices || []) list.append(el('div', 'banner warn', n));
  const bots = state.bots.filter(b => b.name !== 'builder'); // the builder opens from "+", not from the list
  if (!bots.length) list.append(el('div', 'empty', 'No bots yet'));
  const n = bots.filter(unread).length; // home-screen icon badge where supported
  try { n ? navigator.setAppBadge?.(n) : navigator.clearAppBadge?.(); } catch { /* unsupported */ }
  const known = new Map((state.projects || []).map(p => [p.id, { p, bots: [] }])), other = [];
  for (const b of bots) (known.get(b.project)?.bots ?? other).push(b);
  const groups = [...known.values()].filter(g => g.bots.length);
  if (other.length) groups.push({ p: known.size ? { id: '', name: 'Other' } : null, bots: other }); // no header without projects
  const folded = new Set(JSON.parse(localStorage.getItem('bots.folded') || '[]'));
  for (const { p, bots } of groups) {
    if (p) {
      const h = el('h2', 'phead'), t = el('button', 'ptoggle'), fold = folded.has(p.id);
      t.setAttribute('aria-expanded', String(!fold));
      if (p.id) t.append(p.hasIcon ? Object.assign(el('img', 'pico'), { src: '/api/projects/' + enc(p.id) + '/icon', alt: '' }) : avatar(p.name, 'pico pav'));
      t.append(el('span', null, p.name), icon('chev', 14));
      t.onclick = () => { fold ? folded.delete(p.id) : folded.add(p.id); localStorage.setItem('bots.folded', JSON.stringify([...folded])); renderList(); };
      h.append(t); list.append(h);
      if (fold) continue;
    }
    for (const b of bots) listRow(list, b);
  }
}
// Subtitle: the latest message in the chat, plain text: the bot's reply, or your message while it has none yet.
const plainText = t => String(t || '').replace(/```[\s\S]*?```/g, ' ').replace(/\[([^\]]*)\]\([^)]*\)/g, '$1').replace(/[*`#>|]+/g, '').replace(/\s+/g, ' ').trim();
const preview = b => {
  const r = b.lastRun;
  if (!r) return b.description || '';
  const reply = plainText(r.resultText || r.error);
  return (reply || 'You: ' + plainText(r.prompt)).slice(0, 160);
};
function listRow(list, b) {
  const row = el('a', 'brow' + (b.name === cur ? ' sel' : '') + (unread(b) ? ' unread' : '')), body = el('div', 'body'), top = el('div', 'l1');
  row.href = '#bot=' + enc(b.name); row.onclick = ev => { ev.preventDefault(); openChat(b.name); };
  top.append(el('span', 'name', b.displayName || b.name), el('span', 'when', short(b.lastRun?.createdAt)));
  body.append(top, el('div', 'sub', preview(b)));
  const st = statusLine(b); if (st) body.append(st);
  if (unread(b)) row.setAttribute('aria-label', (b.displayName || b.name) + ', new reply');
  row.append(avatar(b.displayName || b.name), body); list.append(row);
}
$('unpause').onclick = async () => { try { await api('/unpause', {}); } catch (e) { alert(e.message); } loadList(); };
const split = () => matchMedia('(min-width:744px) and (min-height:600px)').matches; // sidebar + chat side by side; keep in sync with app.css
setInterval(() => { if ((!cur || split()) && !document.hidden) loadList(); }, 10000);
// Presence for push: tells the server which chat this screen shows, so that bot does not push. Expires server-side after 45 s.
const pid = Math.random().toString(36).slice(2) + Date.now().toString(36);
const presence = () => fetch('/api/push/presence', { method: 'POST', keepalive: true, headers: { 'content-type': 'application/json' }, body: JSON.stringify({ id: pid, bot: cur && !document.hidden ? cur : null }) }).catch(() => {});
setInterval(() => { if (cur && !document.hidden) presence(); }, 20000);
addEventListener('pagehide', presence);
document.addEventListener('visibilitychange', () => { presence(); if (!document.hidden) { checkUpdate(); cur ? loadChat() : loadList(); if (cur && split()) loadList(); } });

// A home-screen app has no reload button: when the server has a new build (a deploy), reload on coming to the front.
// Not while a message is half-typed; an open chat reopens through #bot=.
let build = null;
async function checkUpdate() {
  let b;
  try { b = (await api('/state')).build; } catch { return; }
  if (build && b !== build && !files.length) { flushDraft(); if (cur) history.replaceState(null, '', '#bot=' + enc(cur)); location.reload(); } // replaceState: no hashchange
  build = b;
}
checkUpdate();

// ---- events (shared by live stream and run detail)
// Live status line (shimmering): the latest tool step, or the bot's newest words when they are newer than the last tool call.
function setDoing(box, text) {
  let d = box.querySelector(':scope > .doing');
  if (!d) { d = el('div', 'doing'); d.setAttribute('role', 'status'); }
  d.textContent = text; box.append(d);
}
// First **bold heading** or first sentence of a text chunk, markdown stripped, max 120 chars.
function thought(text) {
  const s = String(text || '').trim(), h = s.match(/\*\*([^*\n]+)\*\*/);
  let t = h ? h[1] : s.split(/\n/).map(x => x.trim()).find(x => x && !/^```/.test(x)) || '';
  if (!h) t = t.replace(/^(#+|[-*>]|\d+\.)\s+/, '').replace(/([.!?])\s.*$/, '$1');
  t = t.replace(/!?\[([^\]]*)\]\([^)]*\)/g, '$1').replace(/[*_`~#]/g, '').replace(/\s+/g, ' ').trim();
  return t.length > 120 ? t.slice(0, 119).trimEnd() + '…' : t;
}
// One shared 1 s ticker for all elapsed-time text: data-since (ISO or ms), optional data-until, data-pre prefix. Stops when none are on screen or the page is hidden.
const dur = ms => { const s = Math.max(0, Math.round(ms / 1000)), p = n => String(n).padStart(2, '0');
  return s >= 3600 ? `${Math.floor(s / 3600)}h ${p(Math.floor(s / 60) % 60)}m` : s >= 60 ? `${Math.floor(s / 60)}m ${p(s % 60)}s` : s + 's'; };
const tms = v => /^\d+$/.test(v) ? +v : Date.parse(v);
let tickTimer = null;
function tickAll() {
  const els = document.querySelectorAll('[data-since]');
  if (!els.length || document.hidden || !cur) { clearInterval(tickTimer); tickTimer = null; return; }
  for (const x of els) { const a = tms(x.dataset.since); if (a) x.textContent = (x.dataset.pre || '') + dur((x.dataset.until ? tms(x.dataset.until) : Date.now()) - a); }
}
function ticker() { tickAll(); if (!tickTimer && cur && !document.hidden && document.querySelector('[data-since]')) tickTimer = setInterval(tickAll, 1000); }
function timed(tag, cls, since, pre, until) { const x = el(tag, cls); x.dataset.since = String(since); x.dataset.pre = pre; if (until) x.dataset.until = String(until); return x; }
document.addEventListener('visibilitychange', ticker);
function addEvent(box, e, chat = false) {
  if (chat && e.type === 'subagents') return subCards(box, e.list, box.run);
  if (chat && e.parent) return; // a sub-agent's own steps show on its card, not as the lead's line
  if (chat && e.type === 'tool_result') return; // commands and their output only in the run detail
  if (chat && e.type === 'tool' && e.agent) return; // the card says it
  if (chat && e.type !== 'api_error' && e.type !== 'init') box.querySelector(':scope > .apierr')?.remove(); // progress after an API error: it recovered
  if (chat && e.type === 'api_error') { // the run keeps going (the CLI retries); say so
    let w = box.querySelector(':scope > .apierr');
    if (!w) { w = el('div', 'line apierr'); w.setAttribute('role', 'status'); box.append(w); }
    w.textContent = 'API error, retrying… ' + (e.error || ''); return;
  }
  if (chat && e.type === 'tool') { // one plain line about what the bot is doing, replaced as it goes
    box.lastText = false; setDoing(box, e.summary || e.name); return;
  }
  if (e.type === 'text') {
    let t = chat ? (box.lastText ? box.lastTxt : null) : box.lastElementChild;
    if (!t || !t.classList.contains('txt')) { t = el('div', 'txt'); t.raw = ''; const d = chat && box.querySelector(':scope > .doing'); d ? box.insertBefore(t, d) : box.append(t); }
    t.raw += (t.raw ? '\n\n' : '') + e.text; t.innerHTML = renderMarkdown(t.raw); // renderMarkdown escapes first
    if (chat) { box.lastText = true; box.lastTxt = t; const th = thought(e.text); if (th) setDoing(box, th); }
  } else if (e.type === 'tool') box.append(el('div', 'line', '▸ ' + e.name + ' ' + e.input));
  else if (e.type === 'tool_result') box.append(el('div', 'line' + (e.isError ? ' err' : ''), '◂ ' + e.text.replace(/\s+/g, ' ').slice(0, 160)));
  else if (e.type === 'result' && e.isError) box.append(el('div', 'line err', 'error: ' + (e.text || e.subtype)));
}

// Sub-agents: one task row each (avatar with status dot, title, current step or report start, status and time). Tap a row for its details.
// The live bubble keeps them first; a finished reply folds them into one "n sub-agents" row.
const STATE = { running: 'Running', done: 'Finished', failed: 'Failed' };
const subOpen = new Set(); // ids of rows the reader unfolded; live updates rebuild the rows and keep them open
const subFull = new Map(); // id -> full sub-agent (steps, report) from the run detail; finished ones stay cached, running ones are re-fetched on each open
const subBusy = new Set();
function subItem(a, run) {
  const item = el('div', 'subitem ' + a.status), btn = el('button', 'subbtn'), av = el('span', 'subav'), mid = el('span', 'submid'), end = el('span', 'subend');
  const title = el('span', 'subtitle', a.description || a.type || 'Sub-agent'), line = el('span', 'subline');
  const time = el('span', 'subtime'), det = el('div', 'subdet');
  av.append(icon('spark', 17), el('i', a.status === 'running' ? 'subdot subpulse' : 'subdot'));
  if (a.status === 'running') av.prepend(el('i', 'subring'));
  line.textContent = a.status === 'running' ? a.lastStep || 'Starting' : a.summary || STATE[a.status] || '';
  const sr = el('span', 'subsr', (STATE[a.status] || '') + ': ');
  mid.append(title, line);
  if (a.startedAt) { // shared ticker (data-since) drives the text
    const x = timed('span', 'subtime', a.startedAt, a.status === 'running' ? 'Running ' : a.status === 'failed' ? 'Failed after ' : 'Completed in ', a.status === 'running' ? '' : a.endedAt);
    time.dataset.since = x.dataset.since; time.dataset.pre = x.dataset.pre; if (x.dataset.until) time.dataset.until = x.dataset.until;
  }
  time.textContent = STATE[a.status] || '';
  if (a.status === 'running') time.setAttribute('aria-hidden', 'true'); // ticking every second would be read out again and again
  end.append(time, icon('chev', 13));
  btn.append(av, mid, end); btn.prepend(sr);
  const facts = [a.type && ['Type', a.type], ['Steps', String(a.steps ?? 0)], a.startedAt && ['Duration', dur((a.endedAt ?? Date.now()) - a.startedAt)]].filter(Boolean);
  const dl = el('dl', 'subfacts'); for (const [k, v] of facts) dl.append(el('dt', null, k), el('dd', null, v));
  det.append(dl);
  const rep = a.summary ? el('p', 'subreport', a.summary) : null, ext = el('div', 'subext');
  if (rep) det.append(rep);
  det.append(ext);
  const fill = () => { // steps + full report once loaded; ids/stepList can be missing on old runs
    const d = subFull.get(a.id), kids = [];
    if (subBusy.has(a.id) && !d) kids.push(el('div', 'step', 'Loading…'));
    else if (d?.error) kids.push(el('div', 'step err', d.error));
    else if (d) {
      if (d.stepList?.length) {
        const ul = el('ul', 'substeps'); ul.setAttribute('aria-label', 'Steps');
        for (const s of d.stepList) {
          const m = s.ok === true ? ['✓', 'ok'] : s.ok === false ? ['✕', 'failed'] : ['…', 'pending'], li = el('li', 'substep ' + m[1]);
          const mk = el('span', 'submark', m[0]); mk.setAttribute('aria-hidden', 'true');
          li.append(mk, el('span', 'subsr', m[1] + ': '), el('span', 'subsum', s.summary || s.tool || 'Step'));
          if (s.at) li.append(el('span', 'subat', clock(s.at)));
          ul.append(li);
        }
        kids.push(ul);
      }
      if (d.result) {
        if (rep) rep.hidden = true;
        const r = el('div', 'subfull'), t = el('div', 'txt'); t.innerHTML = renderMarkdown(d.result); // renderMarkdown escapes first
        r.append(t, copyBtn(d.result)); kids.push(r);
      }
    }
    ext.replaceChildren(...kids);
  };
  const load = async () => {
    if (!run?.id || !a.id || subBusy.has(a.id)) return;
    subBusy.add(a.id); fill();
    try { const { subagents = [] } = await api(`/runs/${enc(run.bot)}/${enc(run.id)}`); const d = subagents.find(x => x.id === a.id); subFull.set(a.id, d ?? { error: 'No details saved for this sub-agent.' }); }
    catch (e) { subFull.set(a.id, { error: e.message }); }
    subBusy.delete(a.id); const d = subFull.get(a.id); d.stale = d.status === 'running' || !!d.error; // finished ones stay cached
    document.querySelectorAll('.subitem').forEach(x => x.refill?.(a.id));
  };
  item.refill = id => { if (id === a.id) fill(); };
  const sync = () => {
    const o = subOpen.has(a.id); det.hidden = !o; btn.setAttribute('aria-expanded', String(o));
    if (o) { fill(); if (!subFull.has(a.id)) load(); }
  };
  btn.onclick = () => {
    const was = subOpen.has(a.id); was ? subOpen.delete(a.id) : subOpen.add(a.id);
    sync(); if (!was && subFull.get(a.id)?.stale) load(); // running or failed before: fetch again
  };
  sync(); item.append(btn, det);
  return item;
}
function subCards(box, list, run) {
  let w = box.querySelector(':scope > .subs');
  if (!w) { w = el('div', 'subs'); box.prepend(w); }
  w.replaceChildren(...list.map(a => subItem(a, run))); ticker();
}
// Finished reply: "2 sub-agents" row, unfolds to the task rows (the run record keeps them).
function subRow(run) {
  const list = run.subagents ?? [];
  if (!list.length) return null;
  const wrap = el('div', 'stepswrap'), b = el('button', 'toolchip'), box = el('div', 'subs');
  const txt = list.length + (list.length === 1 ? ' sub-agent' : ' sub-agents');
  b.setAttribute('aria-expanded', 'false'); b.setAttribute('aria-label', 'Show sub-agents: ' + txt);
  b.append(icon('spark', 14), txt, icon('chev', 12));
  box.hidden = true; box.append(...list.map(a => subItem(a, run))); ticker();
  b.onclick = () => { box.hidden = !box.hidden; b.setAttribute('aria-expanded', String(!box.hidden)); };
  wrap.append(b, box);
  return wrap;
}

function closeStream() { if (es) es.close(); es = null; }

function stream(run, box) {
  closeStream(); box.run = run;
  es = new EventSource(`/api/runs/${enc(run.bot)}/${enc(run.id)}/events`);
  es.onmessage = m => {
    try {
      const sc = $('msgs'), end = sc.scrollHeight - sc.scrollTop - sc.clientHeight < 80; // follow only a reader who is at the end
      addEvent(box, JSON.parse(m.data), true);
      if (end) sc.scrollTop = sc.scrollHeight; else unseen = true;
      jumpBtn();
    } catch { /* ignore bad frame */ }
  };
  es.addEventListener('end', () => { closeStream(); loadChat(); });
  es.onerror = () => { closeStream(); lastSig = null; setTimeout(() => cur && loadChat(), 3000); };
}

// ---- chat
// One compact chip per finished run; tapping it unfolds the steps in place (what the bot did, one line each).
// Steps under replies, per device: 'all' | 'failed' | 'answer'. The old "Answer only" toggle migrates to 'answer'.
const stepView = () => { try {
  const v = localStorage.getItem('bots.stepView'); if (v === 'all' || v === 'failed' || v === 'answer') return v;
  if (localStorage.getItem('bots.answerOnly') === '1') { localStorage.setItem('bots.stepView', 'answer'); return 'answer'; }
} catch { /* blocked */ } return 'all'; };
const plural = (n, one, many) => n + ' ' + (n === 1 ? one : many);
// "Read 3 files, ran 2 commands, edited 1 file": from run.tools (counts saved at finish); null for old runs or no tools.
function toolSummary(t) {
  if (!t) return null;
  const P = [['read', n => 'read ' + plural(n, 'file', 'files')], ['edit', n => 'edited ' + plural(n, 'file', 'files')], ['command', n => 'ran ' + plural(n, 'command', 'commands')],
    ['search', n => 'searched ' + plural(n, 'time', 'times')], ['web', n => 'fetched ' + plural(n, 'page', 'pages')], ['other', n => 'used ' + plural(n, 'tool', 'tools')]]
    .filter(([k]) => t[k] > 0).map(([k, f]) => f(t[k]));
  if (!P.length) return null;
  const txt = P.slice(0, 3).join(', ') + (P.length > 3 ? ` +${P.length - 3} more` : '');
  return txt[0].toUpperCase() + txt.slice(1);
}
// Tap-for-detail row of one tool step: input (pretty JSON when it parses) and its output.
function stepRow(e, res) {
  const wrap = el('div', 'stepd'), b = el('button', 'step stepbtn' + (res?.isError ? ' err' : ''), e.summary || e.name), d = el('div', 'stepdet');
  b.type = 'button'; b.setAttribute('aria-expanded', 'false'); d.hidden = true;
  b.onclick = () => {
    d.hidden = !d.hidden; b.setAttribute('aria-expanded', String(!d.hidden));
    if (d.hidden || d.firstChild) return;
    let inp = e.inputFull ?? e.input ?? ''; try { inp = JSON.stringify(JSON.parse(inp), null, 2); } catch { /* truncated or not JSON: show as is */ }
    d.append(el('div', 'cap', 'Input'), el('pre', null, inp || '(none)'));
    d.append(el('div', 'cap', res?.isError ? 'Error' : 'Output'), el('pre', res?.isError ? 'err' : null, res ? res.resultFull ?? res.text ?? '' : '(no output)'));
  };
  wrap.append(b, d);
  return wrap;
}
// One compact chip per finished run; tapping it unfolds the steps in place (what the bot did, one line each).
function toolChip(run, onlyFailed) {
  const secs = run.startedAt && run.endedAt ? Math.max(0, Math.round((Date.parse(run.endedAt) - Date.parse(run.startedAt)) / 1000)) : null;
  const dur = secs == null ? '' : secs >= 60 ? ` · ${Math.floor(secs / 60)} min ${secs % 60} s` : ` · ${secs} s`;
  const sum = toolSummary(run.tools), failed = run.tools?.failed > 0 && sum ? plural(run.tools.failed, 'failed', 'failed') : '';
  const txt = (sum ?? (run.numTurns != null ? run.numTurns + ' steps' : 'Details')) + dur;
  const wrap = el('div', 'stepswrap'), b = el('button', 'toolchip'), list = el('div', 'steps');
  b.setAttribute('aria-expanded', 'false'); b.setAttribute('aria-label', 'Show steps: ' + txt + (failed ? ', ' + failed : ''));
  b.append(icon('tool', 14), el('span', 'ctxt', txt));
  if (failed) b.append(el('span', 'failed', failed));
  b.append(icon('chev', 12));
  list.hidden = true;
  let loaded = false;
  b.onclick = async () => {
    const open = list.hidden; list.hidden = !open; b.setAttribute('aria-expanded', String(open));
    if (!open || loaded) return;
    loaded = true; list.replaceChildren(el('div', 'step', 'Loading…'));
    try {
      const { events } = await api(`/runs/${enc(run.bot)}/${enc(run.id)}`);
      const lead = events.filter(e => !e.parent), res = new Map(lead.filter(e => e.type === 'tool_result').map(e => [e.id, e]));
      const rows = lead.flatMap(e => e.type === 'tool' ? (onlyFailed && !res.get(e.id)?.isError ? [] : [stepRow(e, res.get(e.id))])
        : (e.type === 'tool_result' && e.isError) || (e.type === 'result' && e.isError) ? [el('div', 'step err', (e.text || e.subtype || 'error').replace(/\s+/g, ' ').slice(0, 160))] : []);
      list.replaceChildren(...(rows.length ? rows : [el('div', 'step', onlyFailed ? 'No failed steps.' : 'No tool steps; the bot only answered.')]));
    } catch (e) { loaded = false; list.replaceChildren(el('div', 'step err', e.message)); }
  };
  wrap.append(b, list);
  return wrap;
}

// Copy button for a message: writes text to the clipboard (textarea fallback for old iOS / insecure contexts), shows a check for 1.5 s.
async function copyText(text) {
  try { await navigator.clipboard.writeText(text); return; } catch { /* fall through */ }
  const prev = document.activeElement, ta = el('textarea');
  ta.value = text; ta.readOnly = true; ta.style.cssText = 'position:fixed;top:0;left:0;opacity:0;font-size:16px';
  document.body.append(ta); ta.select(); ta.setSelectionRange(0, text.length);
  const ok = document.execCommand('copy'); ta.remove();
  if (prev && prev !== document.body) prev.focus({ preventScroll: true });
  if (!ok) throw new Error('copy failed');
}
function copyBtn(text) {
  const b = el('button', 'mini cpy'); b.type = 'button'; b.setAttribute('aria-label', 'Copy message'); b.append(icon('copy', 15));
  b.addEventListener('mousedown', (e) => e.preventDefault()); // keep focus (and the keyboard) where it is
  b.onclick = async () => {
    try { await copyText(text); } catch { return; }
    b.setAttribute('aria-label', 'Copied'); b.replaceChildren(icon('check', 15)); clearTimeout(b.t);
    b.t = setTimeout(() => { b.setAttribute('aria-label', 'Copy message'); b.replaceChildren(icon('copy', 15)); }, 1500);
  };
  return b;
}

// Small muted line under a bot bubble: time, status, reply button.
function under(run) {
  const m = el('div', 'under');
  const tm = el('span', null, clock(run.endedAt || run.createdAt) + (run.status === 'done' ? '' : ' · ' + (STATUS[run.status] || run.status))); tm.title = full(run.endedAt || run.createdAt); m.append(tm);
  const r = el('button', 'mini reply', 'Reply'); r.onclick = () => { replyTo = run.id; replyLabel = (run.resultText || '').replace(/[*_`#>|]/g, '').replace(/\s+/g, ' ').slice(0, 60); showChip(); $('text').focus(); };
  m.append(r);
  if (run.status === 'done' && run.resultText) m.append(copyBtn(run.resultText));
  return m;
}

// Under an owner message: the time, and while it is still queued, Edit and Cancel.
function queuedUnder(run, q) {
  const m = el('div', 'under', clock(run.createdAt) + (q ? ' · Queued' : ''));
  if (run.prompt) m.append(copyBtn(run.prompt));
  if (!q) return m;
  const ed = el('button', 'mini qedit', 'Edit'), cn = el('button', 'mini qcancel', 'Cancel');
  ed.onclick = () => { editId = run.id; replyTo = null; $('text').value = run.prompt; grow(); showChip(); $('text').focus(); };
  cn.onclick = () => { if (editId === run.id) { editId = null; showChip(); } api(`/runs/${enc(run.bot)}/${enc(run.id)}/stop`, {}).then(loadChat).catch(e => alert(REASON[e.message] || e.message)); };
  m.append(ed, cn);
  return m;
}

function showChip() {
  $('chip').hidden = !replyTo && !editId;
  $('chip').textContent = editId ? 'Editing queued message  ✕' : replyTo ? '↩ ' + (replyLabel || 'Reply') + '…  ✕' : '';
}
$('chip').onclick = () => { if (editId) { editId = null; $('text').value = ''; grow(); } else replyTo = null; showChip(); };

// Touch screens: swipe a bot reply to the right to answer it (the Reply button stays for mouse users, app.css).
let swipe = null;
$('msgs').addEventListener('touchstart', (e) => {
  const turn = e.target.closest('.turn'), btn = turn?.querySelector(':scope > .under .reply');
  swipe = btn && e.touches.length === 1 && !e.target.closest('table, pre') ? { turn, btn, x: e.touches[0].clientX, y: e.touches[0].clientY, dx: 0, on: null } : null;
}, { passive: true });
$('msgs').addEventListener('touchmove', (e) => {
  if (!swipe) return;
  const dx = e.touches[0].clientX - swipe.x, dy = e.touches[0].clientY - swipe.y;
  if (swipe.on === null && Math.abs(dx) + Math.abs(dy) > 10) swipe.on = dx > Math.abs(dy); // a rightward swipe, not a scroll
  if (!swipe.on) return;
  swipe.dx = Math.max(0, Math.min(80, dx));
  swipe.turn.classList.add('swiping'); swipe.turn.classList.toggle('swipe-ready', swipe.dx >= 56);
  swipe.turn.style.transform = `translateX(${swipe.dx}px)`;
}, { passive: true });
const endSwipe = () => {
  if (!swipe) return;
  if (swipe.on && swipe.dx >= 56) swipe.btn.click();
  swipe.turn.classList.remove('swiping', 'swipe-ready'); swipe.turn.style.transform = '';
  swipe = null;
};
$('msgs').addEventListener('touchend', endSwipe);
$('msgs').addEventListener('touchcancel', endSwipe);

async function loadChat() {
  if (!cur) return;
  const generation = chatGeneration;
  let d;
  try { d = await api('/bots/' + enc(cur)); } catch (e) { if (generation === chatGeneration) $('cerr').textContent = e.message; return; }
  if (generation !== chatGeneration || cur !== d.bot.name) return;
  loadProviderPicker(d.bot);
  try { renderChat(d); } catch (e) { console.error(e); }
}

// The bot asked for a secret by name: the value goes straight to the vault, the bot never sees it.
function secretCard(bot, r) {
  const card = el('div', 'card secret-request'), head = el('div', 'row'), inp = el('input');
  const save = el('button', 'pri', 'Save securely'), decline = el('button', 'mini', 'Decline');
  const reveal = el('button', 'mini', 'Show'), err = el('div', 'err-text'), form = el('form', 'secret-request-form');
  head.append(icon('key', 20), el('div', 'name body', r.label));
  inp.type = 'password'; inp.autocomplete = 'off'; inp.setAttribute('aria-label', r.label);
  inp.placeholder = 'Paste the secret'; inp.required = true; inp.spellcheck = false;
  reveal.type = decline.type = 'button'; save.type = 'submit';
  reveal.onclick = () => {
    const show = inp.type === 'password';
    inp.type = show ? 'text' : 'password';
    reveal.textContent = show ? 'Hide' : 'Show';
  };
  const finish = async (action, message) => {
    for (const control of form.elements) control.disabled = true;
    inp.type = 'password'; reveal.textContent = 'Show'; err.textContent = '';
    try { await action(); inp.value = ''; card.replaceChildren(el('div', 'sub', message)); }
    catch (e) {
      err.textContent = e.message;
      for (const control of form.elements) control.disabled = false;
    }
  };
  form.onsubmit = event => {
    event.preventDefault();
    void finish(() => api('/secrets', { scope: bot, name: r.name, value: inp.value }), 'Saved to vault');
  };
  decline.onclick = () => finish(() => api(`/bots/${enc(bot)}/secret-requests/${enc(r.name)}/decline`, { at: r.at }), 'Request declined');
  const field = el('div', 'secret-request-field'); field.append(inp, reveal);
  err.setAttribute('role', 'status');
  form.append(field, save, decline);
  card.append(head, ...(r.why ? [el('div', 'sub', r.why)] : []), el('div', 'sub', 'Stored in this bot’s vault. The value stays out of chat.'), form, err);
  return card;
}

// The bot asked a multiple-choice question: a tap sends the option as the owner's next message (the server then drops the question).
function questionCard(bot, q) {
  const card = el('div', 'card ask'), head = el('div', 'row'), x = el('button', 'mini', 'Dismiss'), err = el('div', 'err-text'), opts = el('div', 'ask-opts');
  const id = 'q-' + q.id;
  card.setAttribute('role', 'group'); card.setAttribute('aria-labelledby', id);
  head.append(Object.assign(el('div', 'name body', q.question), { id }), x);
  const done = async fn => {
    for (const b of card.querySelectorAll('button')) b.disabled = true;
    err.textContent = '';
    try { await fn(); card.remove(); forceEnd = true; try { await loadChat(); } finally { forceEnd = false; } }
    catch (e) { err.textContent = 'Error: ' + (REASON[e.message] || e.message); for (const b of card.querySelectorAll('button')) b.disabled = false; }
  };
  x.setAttribute('aria-label', 'Dismiss question'); x.onclick = () => done(() => api(`/bots/${enc(bot)}/question`, undefined, 'DELETE'));
  for (const o of q.options) { const b = el('button', 'pri', o); b.onclick = () => done(() => api(`/bots/${enc(bot)}/messages`, { text: o })); opts.append(b); }
  card.append(head, opts, err);
  return card;
}

// The bot asked for an operator command it cannot run yet: Approve grants it (until the operator changes the command), Reject drops it.
const commandNotices = new Map();
function commandCard(bot, r) {
  const card = el('div', 'card ask'), head = el('div', 'row'), err = el('div', 'err-text'), acts = el('div', 'row');
  const id = 'cr-' + r.id;
  card.setAttribute('role', 'group'); card.setAttribute('aria-labelledby', id);
  const title = Object.assign(el('div', 'name body', r.new ? `${bot} needs a new command: ${r.id}` : `${bot} wants to use ${r.id}`), { id });
  head.append(icon('shield', 20), title);
  const body = el('div', 'body');
  if (r.description) body.append(el('div', 'sub', r.description));
  body.append(el('div', 'sub', "Bot's reason: " + (r.why || '—')));
  if (r.new) return newCommandCard(bot, r, { card, head, body, acts, err });
  const lines = [`command: ${(r.argv ?? []).map(a => JSON.stringify(a)).join(' ')}`];
  const secs = (r.secrets ?? []).map(s => `${s.env} = ${s.ref}`);
  lines.push('secrets: ' + (secs.length ? secs.join(', ') : 'none'));
  const envs = Object.entries(r.env ?? {}).map(([k, v]) => `${k} = ${JSON.stringify(v)}`);
  if (envs.length) lines.push('env: ' + envs.join(', '));
  const argEntries = Object.entries(r.args ?? {});
  const args = argEntries.map(([k, rule]) => rule && Array.isArray(rule.enum) ? `${k} one of [${rule.enum.join(', ')}]` : rule && rule.pattern !== undefined ? `${k} matches /${rule.pattern}/` : k);
  lines.push('inputs: ' + (args.length ? args.join('; ') : 'none') + (r.stdin ? ' (stdin allowed)' : '') + (r.timeoutSec ? ` · timeout ${r.timeoutSec}s` : ''));
  body.append(el('pre', 'cmdsum', lines.join('\n')));
  body.append(el('div', 'hint', 'Grant stays until you revoke it or the command changes'));
  const approve = el('button', 'pri', 'Approve'), reject = el('button', 'mini', 'Reject');
  const notice = commandNotices.get(bot + '/' + r.id);
  if (notice) { err.textContent = notice; commandNotices.delete(bot + '/' + r.id); }
  const done = async fn => {
    for (const b of card.querySelectorAll('button')) b.disabled = true;
    err.textContent = '';
    try { await fn(); card.remove(); forceEnd = true; try { await loadChat(); } finally { forceEnd = false; } }
    catch (e) {
      if (e.message === 'stale') {
        commandNotices.set(bot + '/' + r.id, 'The command changed, check again');
        err.textContent = 'The command changed, check again';
        forceEnd = true; try { await loadChat(); } finally { forceEnd = false; }
        return;
      }
      err.textContent = 'Error: ' + (REASON[e.message] || e.message);
      for (const b of card.querySelectorAll('button')) b.disabled = false;
    }
  };
  approve.onclick = () => done(() => api(`/bots/${enc(bot)}/command-requests/${enc(r.id)}`, { rev: r.rev }));
  reject.onclick = () => done(() => api(`/bots/${enc(bot)}/command-requests/${enc(r.id)}`, undefined, 'DELETE'));
  acts.append(approve, reject);
  card.append(head, body, acts, err);
  return card;
}

// No such operator command yet: the maintainer bot can build it; the card then turns into the normal approval card.
function newCommandCard(bot, r, { card, head, body, acts, err }) {
  body.append(el('div', 'hint', r.sent ? 'Bot Maintainer is building it; you approve it here when it is ready' : 'Bot Maintainer builds it; you approve it here afterwards'));
  const build = el('button', 'pri', 'Have it built'), reject = el('button', 'mini', r.sent ? 'Cancel' : 'Reject');
  const done = async fn => {
    for (const b of card.querySelectorAll('button')) b.disabled = true;
    err.textContent = '';
    try { await fn(); forceEnd = true; try { await loadChat(); } finally { forceEnd = false; } }
    catch (e) { err.textContent = 'Error: ' + (REASON[e.message] || e.message); for (const b of card.querySelectorAll('button')) b.disabled = false; }
  };
  build.onclick = () => done(() => api(`/bots/${enc(bot)}/command-requests/${enc(r.id)}`, {}));
  reject.onclick = () => done(() => api(`/bots/${enc(bot)}/command-requests/${enc(r.id)}`, undefined, 'DELETE'));
  if (!r.sent) acts.append(build);
  acts.append(reject);
  card.append(head, body, acts, err);
  return card;
}

function renderChat(d) {
  markSeen(d.bot);
  chatBot = d.bot; showHandoff();
  $('ctitle').textContent = d.bot.displayName || d.bot.name; $('ctitle').dataset.name = d.bot.name; paintAvatar($('cav'), d.bot.displayName || d.bot.name);
  const busy = d.bot.status === 'running' || d.bot.status === 'queued';
  $('cstat').className = 'stat ' + (busy ? 'run' : 'mut');
  $('cstat').replaceChildren(...(busy ? [el('i', 'dot pulse'), 'running']
    : [d.bot.status === 'paused' ? 'paused' : 'idle' + (d.bot.nextRun ? ' · next: ' + when(d.bot.nextRun) : '')]));
  const sig = JSON.stringify([new Date().toDateString(), d.bot.name, d.runs.map(r => [r.id, r.status]), (d.secretRequests ?? []).map(r => [r.name, r.at]), (d.commandRequests ?? []).map(r => [r.id, r.rev, r.sent]), d.granted ?? [], d.question && [d.question.id, d.question.question], stepView()]);
  if (sig === lastSig) return;
  lastSig = sig;
  const box = $('msgs'), atEnd = box.scrollHeight - box.scrollTop - box.clientHeight < 80;
  box.replaceChildren();
  // the builder is one bot per session: "+" starts a fresh one and only that session's messages show
  const since = d.bot.name === 'builder' ? localStorage.getItem('bots.builderSince') || '' : '';
  const runs = d.runs.filter(r => r.createdAt >= since).sort((a, b) => (a.createdAt < b.createdAt ? -1 : a.createdAt > b.createdAt ? 1 : a.id < b.id ? -1 : 1));
  let active = null, live = null, prevDay = null, prevSelection = null;
  for (const run of runs) {
    if (dayKey(run.createdAt) !== prevDay) { prevDay = dayKey(run.createdAt); box.append(el('div', 'day', dayLabel(run.createdAt))); }
    if (run.handoff && run.selection) {
      const note = el('div', 'handoff done');
      note.append(el('span', 'handoff-icon', '⇄'), el('span', 'handoff-text', 'Context handed off'), ...(prevSelection ? arrow(prevSelection, run.selection) : [selectionChip(pickerEntries, run.selection)]));
      box.append(note);
    }
    if (run.selection) prevSelection = run.selection;
    const fresh = drawn.has(run.id) ? '' : ' new';
    drawn.add(run.id);
    const me = el('div', 'turn me' + fresh);
    // a run the owner did not type (schedule, night job, ...) shows only its reply, under a small label
    const q = run.status === 'queued'; // queued: no bot turn yet, the status sits under the owner's message
    if (run.trigger && run.trigger !== 'user' && run.trigger !== 'chat') box.append(el('div', 'day auto' + fresh, (run.trigger === 'schedule' ? 'Scheduled' : run.trigger) + ' · ' + clock(run.createdAt) + (q ? ' · queued' : '')));
    else { const u = queuedUnder(run, q); u.title = full(run.createdAt); me.append(el('div', 'bubble', run.prompt), u); box.append(me); }
    if (q) { active ||= run; continue; } // Stop still works; the next poll (no stream open) sees it running
    const b = el('div', 'turn' + fresh);
    if (run.status === 'running') {
      const lv = el('div', 'bubble bot live'), dots = el('div', 'typing');
      dots.setAttribute('role', 'status'); dots.setAttribute('aria-label', 'Bot is typing'); dots.append(el('i'), el('i'), el('i'));
      b.append(lv, dots, timed('div', 'under', run.startedAt || run.createdAt, 'Working '));
      if (!active || active.status !== 'running') { active = run; live = lv; }
    }
    else {
      const sv = stepView();
      if (sv === 'all' || (sv === 'failed' && (run.tools ? run.tools.failed > 0 : true))) b.append(toolChip(run, sv === 'failed'));
      if (sv === 'all' || (sv === 'failed' && (run.subagents ?? []).some(a => a.status === 'failed'))) { const sr = subRow(run); if (sr) b.append(sr); }
      const bub = el('div', 'bubble bot');
      if (run.resultText) { const t = el('div', 'txt'); t.innerHTML = renderMarkdown(run.resultText); bub.append(t); }
      if (run.error) bub.append(el('div', 'line err', run.error));
      if (!run.resultText && !run.error) bub.append(el('div', 'line', STATUS[run.status] || run.status));
      if (run.selection) bub.append(el('div', 'hint', `${run.selection.providerId} · ${run.selection.model}`));
      b.append(bub, under(run));
      if (run.status === 'limited' && !run.continuedBy) {
        const button = el('button', 'mini', 'Continue with selected model');
        button.onclick = async () => {
          const selection = messagePicker?.value();
          if (!selection) { alert('Select a provider and model first.'); return; }
          if (!confirm('Continue this limited run with the selected model?')) return;
          button.disabled = true;
          try { await api(`/runs/${enc(run.bot)}/${enc(run.id)}/continue`, { selection, confirm: true }); await loadChat(); }
          catch (e) { alert(e.message); button.disabled = false; }
        };
        b.append(button);
      }
      for (const fn of hooks.botMessage) { try { fn(run, b); } catch (e) { console.error(e); } }
    }
    box.append(b);
  }
  if (!runs.length) box.append(el('div', 'empty', d.bot.name === 'builder' ? 'Describe the bot you want: what it should do, how often, and for which project.' : 'No messages yet'));
  for (const r of d.secretRequests ?? []) box.append(secretCard(d.bot.name, r));
  for (const r of d.commandRequests ?? []) box.append(commandCard(d.bot.name, r));
  if (d.question) box.append(questionCard(d.bot.name, d.question));
  if (live) stream(active, live); else closeStream();
  ticker();
  $('stop').hidden = !active; $('stop').onclick = active ? () => api(`/runs/${enc(active.bot)}/${enc(active.id)}/stop`, {}).catch(e => alert(e.message)) : null;
  syncSendExpand();
  for (const bub of box.querySelectorAll('.bubble:not(.live)')) hug(bub);
  if (restoreTop != null && runs.length) { box.scrollTop = restoreTop; restoreTop = null; }
  else if (atEnd || forceEnd) box.scrollTop = box.scrollHeight;
  else unseen = true;
  forceEnd = false; jumpBtn();
}

// A wrapped bubble stays as wide as its max-width with empty space after the text; shrink it to its widest line.
// Bubbles with tables or code blocks keep the full width (those scroll sideways).
function hug(bub) {
  bub.style.width = '';
  if (bub.querySelector('table, pre')) return;
  const left = bub.getBoundingClientRect().left, walk = document.createTreeWalker(bub, NodeFilter.SHOW_TEXT), r = document.createRange();
  let right = 0, lines = new Set();
  for (let n; (n = walk.nextNode());) { r.selectNodeContents(n); for (const x of r.getClientRects()) { right = Math.max(right, x.right); lines.add(Math.round(x.top)); } }
  if (lines.size < 2 || !right) return; // one line already fits its text
  const cs = getComputedStyle(bub);
  bub.style.width = Math.ceil(right - left + parseFloat(cs.paddingRight) + parseFloat(cs.borderRightWidth)) + 'px';
}
addEventListener('resize', () => { for (const bub of document.querySelectorAll('#msgs .bubble:not(.live)')) hug(bub); });

// Per-bot drafts: the composer text is kept in localStorage per bot (debounced), restored by openChat, dropped when empty or sent.
const draftKey = name => 'bots.draft.' + name;
function saveDraft(name, text) { try { text.trim() ? localStorage.setItem(draftKey(name), text.slice(0, 20000)) : localStorage.removeItem(draftKey(name)); } catch { /* storage full or blocked */ } }
let draftTimer = null;
function saveDraftSoon() { clearTimeout(draftTimer); if (!cur) return; const n = cur, t = $('text').value; draftTimer = setTimeout(() => saveDraft(n, t), 300); }
function flushDraft() { clearTimeout(draftTimer); if (cur) saveDraft(cur, $('text').value); }
addEventListener('pagehide', flushDraft);

// Scroll: each bot's position is remembered in memory (null = was at the end); a button jumps back to the latest when scrolled up.
const scrollPos = new Map(); let restoreTop = null, unseen = false;
const farFromEnd = (box = $('msgs')) => box.scrollHeight - box.scrollTop - box.clientHeight;
function rememberScroll() { if (cur) scrollPos.set(cur, farFromEnd() < 80 ? null : $('msgs').scrollTop); }
function jumpBtn() { const far = farFromEnd() > 300; if (!far) unseen = false; $('jump').hidden = !far; $('jump').classList.toggle('new', unseen); }
$('msgs').addEventListener('scroll', jumpBtn, { passive: true });
$('jump').onclick = () => $('msgs').scrollTo({ top: $('msgs').scrollHeight, behavior: 'smooth' });

// Auto-growing composer: one line up to about six (the cap lives in CSS max-height).
// Height is measured only while visible (hidden: scrollHeight 0 -> field stuck at one line). field-sizing does it natively where supported.
const nativeGrow = CSS.supports('field-sizing', 'content');
function fit() {
  const t = $('text'); if (nativeGrow || !t.clientWidth) return;
  t.style.height = 'auto'; t.style.height = t.scrollHeight + 'px'; // the browser keeps the caret in view
}
function syncSendExpand() {
  const s = document.querySelector('.send'); if (!s) return;
  const t = $('text');
  if (document.activeElement === t || t.value.trim() !== '' || s.classList.contains('listening') || !$('stop').hidden) s.classList.add('expanded');
  else if (!s.contains(document.activeElement)) s.classList.remove('expanded'); // don't collapse under a tap on a control
}
function grow() { fit(); syncSendExpand(); mShow(); saveDraftSoon(); } // mShow: a cleared field closes the @ list
for (const ev of ['input', 'change', 'focus', 'compositionend']) $('text').addEventListener(ev, grow);
document.addEventListener('focusin', () => syncSendExpand());
document.addEventListener('focusout', () => setTimeout(syncSendExpand, 0));
let lastW = 0; new ResizeObserver(() => { const w = $('text').clientWidth; if (w !== lastW) { lastW = w; fit(); } }).observe($('text')); // opening the sheet, rotation, mic/attach hiding
// Keyboard (iOS pans the page): pin #chat to the visual viewport so the header stays on screen and the composer sits on the keyboard.
function fitVV(vv = window.visualViewport) {
  const c = $('chat'); if (!vv || !c.classList.contains('open')) return;
  const atEnd = farFromEnd() < 80;
  // always pin: in a Home Screen app iOS can shrink innerHeight with the keyboard too, so comparing the two misses it
  c.style.setProperty('--vvtop', vv.offsetTop + 'px'); c.style.setProperty('--vvh', vv.height + 'px');
  if (scrollY) window.scrollTo(0, 0);
  if (atEnd) $('msgs').scrollTop = $('msgs').scrollHeight;
}
nav.fitVV = fitVV;
if (window.visualViewport) for (const ev of ['resize', 'scroll']) visualViewport.addEventListener(ev, () => fitVV());
$('text').addEventListener('focus', () => { for (const ms of [100, 350, 700]) setTimeout(fitVV, ms); }); // the keyboard animates in; resize events can come late or not at all

// Dictation: tap to record, tap again to stop; text arrives piece by piece from the server's whisper (public/dictate.js).
let base = '';
const dict = createDictation({
  api,
  onText: (t, wait) => { $('text').value = base + t + (wait ? (t ? ' …' : '…') : ''); grow(); }, // … = a piece is being transcribed
  onLevel: (v) => { const l = Math.min(1, v * 12).toFixed(2); $('mic').style.setProperty('--lvl', l); $('listen').style.setProperty('--lvl', l); },
  onState: (st) => {
    const m = $('mic'), on = st !== 'idle';
    m.classList.toggle('rec', st === 'rec'); m.classList.toggle('busy', st === 'busy'); m.disabled = st === 'busy'; m.setAttribute('aria-pressed', String(st === 'rec'));
    m.setAttribute('aria-label', st === 'rec' ? 'Done dictating' : 'Dictate');
    // listening mode (like voice input in Claude's app): the field only shows the words, so no keyboard opens; Done ends it
    const t = $('text'); t.readOnly = on; if (on) t.blur();
    document.querySelector('.send').classList.toggle('listening', on);
    $('listen').hidden = !on; $('listenmsg').textContent = st === 'busy' ? 'Finishing…' : 'Listening…';
    syncSendExpand();
  },
  onError: (msg) => { $('cerr').textContent = 'Dictation: ' + msg; },
});
$('mic').onclick = () => {
  if (dict.state() === 'rec') return dict.stop();
  const t = $('text').value;
  base = t.trim() ? t.replace(/\s*$/, ' ') : '';
  $('cerr').textContent = '';
  dict.start();
};
api('/dictation').then(r => { $('mic').hidden = !r.available; }).catch(() => {});

function openChat(name) {
  for (const s of document.querySelectorAll('.sheet.open')) if (s.id !== 'chat') s.classList.remove('open');
  if (name === cur && $('chat').classList.contains('open')) { loadChat(); return; } // keep a half-typed message
  flushDraft(); rememberScroll(); restoreTop = scrollPos.get(name) ?? null; unseen = false;
  chatGeneration++; resetProviderPicker();
  cur = name; replyTo = null; editId = null; lastSig = null; drawn = new Set(); showChip(); const shown = state?.bots.find(x => x.name === name)?.displayName || name; $('ctitle').textContent = shown; $('ctitle').dataset.name = name; paintAvatar($('cav'), shown); $('cstat').replaceChildren();
  let d = ''; try { d = localStorage.getItem(draftKey(name)) || ''; } catch { /* blocked */ }
  $('text').value = d; grow(); syncSendExpand(); $('newses').checked = false; $('cerr').textContent = ''; files = []; showFiles();
  $('msgs').replaceChildren(); $('chat').classList.add('open'); requestAnimationFrame(() => { fit(); fitVV(); }); presence();
  loadChat(); if (state) renderList();
  clearInterval(chatTimer); chatTimer = setInterval(() => { if (cur && !es && !document.hidden) loadChat(); }, 10000);
}
nav.openChat = openChat;
nav.projects = () => state?.projects || [];
nav.botExists = name => (state?.bots || []).some(b => b.name === name);
$('back').onclick = () => { flushDraft(); rememberScroll(); chatGeneration++; resetProviderPicker(); cur = null; presence(); closeStream(); clearInterval(chatTimer); $('chat').classList.remove('open'); loadList(); };

// ---- attachments: uploaded at once into the bot's read-only upload dir; the message names their paths
const MAX_FILE = 10 * 1024 * 1024;
function showFiles() {
  $('files').hidden = !files.length;
  $('files').replaceChildren(...files.map((f, i) => {
    const x = el('button', 'icon-btn', '×'); x.setAttribute('aria-label', 'Remove ' + f.name);
    x.onclick = () => { files.splice(i, 1); showFiles(); };
    const c = el('span', 'file'); c.append(el('span', 'fname', f.path ? f.name : f.name + ' …'), x); return c;
  }));
}
const b64 = file => new Promise((ok, no) => { const r = new FileReader(); r.onload = () => ok(String(r.result).split(',')[1] || ''); r.onerror = () => no(r.error); r.readAsDataURL(file); });
$('attach').onclick = () => $('fileinput').click();
$('fileinput').onchange = () => { const picked = [...$('fileinput').files]; $('fileinput').value = ''; addFiles(picked); };
// Pasted files become attachments; so does a long paste (iOS pastes a copied CSV as its text), like a file would.
const LONG_PASTE = 2000;
$('text').addEventListener('paste', e => {
  if ($('attach').hidden) return; // builder takes no files
  const dt = e.clipboardData, picked = [...(dt?.files ?? [])];
  const text = picked.length ? '' : dt?.getData('text/plain') ?? '';
  if (!picked.length && text.length < LONG_PASTE) return;
  e.preventDefault();
  if (!picked.length) {
    const lines = text.split('\n', 3), sep = [',', ';', '\t'].find(s => lines.length > 1 && lines[0].split(s).length > 2 && lines[0].split(s).length === lines[1].split(s).length);
    picked.push(new File([text], `pasted-${new Date().toTimeString().slice(0, 8).replaceAll(':', '')}.${sep ? 'csv' : 'txt'}`, { type: 'text/plain' }));
  }
  addFiles(picked);
});
async function addFiles(picked) {
  const bot = cur; $('cerr').textContent = '';
  for (const file of picked) {
    if (file.size > MAX_FILE) { $('cerr').textContent = `${file.name} is larger than 10 MB`; continue; }
    const f = { name: file.name }; files.push(f); showFiles();
    try { f.path = (await api(`/bots/${enc(bot)}/files`, { name: file.name, data: await b64(file) })).path; }
    catch (e) { files = files.filter(x => x !== f); $('cerr').textContent = `${file.name}: ${e.message}`; }
    if (cur === bot) showFiles();
  }
};

// Enter sends, Shift+Enter = newline (also on phones); keyCode 229 = IME/autocorrect composition
// @ in the message: pick another bot; the server then hands this bot that bot's recent chat as context
let mItems = [], mHl = 0;
const mQuery = () => { const t = $('text'); return /(?:^|\s)@([\w-]*)$/.exec(t.value.slice(0, t.selectionStart)); };
function mShow() {
  const m = mQuery(), box = $('mention');
  mItems = !m ? [] : (state?.bots || []).filter(b => b.name !== cur && b.name !== 'builder' && (b.name + ' ' + (b.displayName || '')).toLowerCase().includes(m[1].toLowerCase())).slice(0, 6);
  mHl = Math.min(mHl, Math.max(0, mItems.length - 1));
  box.hidden = !mItems.length; box.replaceChildren();
  mItems.forEach((b, i) => {
    const row = el('div', 'mention-item' + (i === mHl ? ' on' : '')), av = el('div', 'av sm'); paintAvatar(av, b.displayName || b.name);
    row.setAttribute('role', 'option'); row.setAttribute('aria-selected', i === mHl);
    row.append(av, el('b', '', b.displayName || b.name), el('span', 'mention-name', '@' + b.name));
    row.onpointerdown = e => e.preventDefault(); // keep focus in the textarea: the keyboard stays open
    row.onclick = () => mPick(i);
    box.append(row);
  });
}
function mPick(i) {
  const t = $('text'), m = mQuery(), b = mItems[i]; if (!m || !b) return;
  const at = t.selectionStart - m[1].length - 1, rest = t.value.slice(t.selectionStart);
  t.value = t.value.slice(0, at) + '@' + b.name + ' ' + rest; t.selectionStart = t.selectionEnd = at + b.name.length + 2;
  grow(); mShow(); t.focus();
}
$('text').addEventListener('input', () => { mHl = 0; mShow(); });
$('text').addEventListener('click', mShow);
$('text').addEventListener('keydown', e => {
  if ($('mention').hidden) return;
  if (e.key === 'ArrowDown' || e.key === 'ArrowUp') { e.preventDefault(); mHl = (mHl + (e.key === 'ArrowDown' ? 1 : mItems.length - 1)) % mItems.length; mShow(); }
  else if (e.key === 'Enter' && !e.shiftKey && !e.isComposing && e.keyCode !== 229) { e.preventDefault(); e.stopImmediatePropagation(); mPick(mHl); } // registered first: runs before the send handler below
  else if (e.key === 'Escape') { e.preventDefault(); $('mention').hidden = true; }
});
$('text').addEventListener('keydown', e => { if (e.key === 'Enter' && !e.shiftKey && !e.isComposing && e.keyCode !== 229) { e.preventDefault(); if (!$('send').disabled) $('send').click(); } });
$('send').addEventListener('pointerdown', e => e.preventDefault()); // keep focus in the textarea: the keyboard stays open and the tap is not lost to the layout shift
$('newses').addEventListener('change', showHandoff);
$('send').onclick = async () => {
  if (dict.state() !== 'idle') { $('cerr').textContent = 'Dictation is still running: tap the mic to finish it first.'; return; }
  if (files.some(f => !f.path)) { $('cerr').textContent = 'Still uploading…'; return; }
  let text = $('text').value.trim();
  if (files.length) text = (text ? text + '\n\n' : '') + 'Attached (read with the Read tool; deleted after 7 days, copy what you need to keep):\n' + files.map(f => `- ${f.path}`).join('\n');
  if (!text) return;
  if (editId) { // one send path: while editing a queued message, Send saves the text instead of sending a new one
    $('send').disabled = true; $('cerr').textContent = '';
    try { await api(`/runs/${enc(cur)}/${enc(editId)}/edit`, { text }); } catch (e) { $('cerr').textContent = 'Error: ' + (e.message === 'not_queued' ? REASON.not_queued : e.message); }
    if (!$('cerr').textContent || $('cerr').textContent.includes('already started')) { editId = null; $('text').value = ''; grow(); showChip(); files = []; showFiles(); try { await loadChat(); } catch { /* next poll */ } }
    $('send').disabled = false; return;
  }
  const body = { text };
  const selection = messagePicker?.value(); if (selection) body.selection = selection;
  if (replyTo) body.replyTo = replyTo;
  if ($('newses').checked) body.newSession = true;
  $('send').disabled = true; $('cerr').textContent = '';
  try {
    await api(`/bots/${enc(cur)}/messages`, body);
    $('text').value = ''; grow(); $('newses').checked = false; replyTo = null; showChip(); files = []; showFiles();
    forceEnd = true; try { await loadChat(); } finally { forceEnd = false; }
  } catch (e) { $('cerr').textContent = 'Error: ' + (REASON[e.message] || e.message); }
  $('send').disabled = false;
};

// ---- run detail

// #bot=<name> opens that bot's chat (links from push notifications)
function openFromHash() {
  const m = /^#bot=(.+)$/.exec(location.hash);
  if (!m) return;
  history.replaceState(null, '', location.pathname + location.search); // a repeated tap must fire again
  let name;
  try { name = decodeURIComponent(m[1]); } catch { return; } // bad escape
  openChat(name);
}
addEventListener('hashchange', openFromHash);

if ('serviceWorker' in navigator) navigator.serviceWorker.register('sw.js');
loadList();
// after every feature script has registered its hooks (builder.js): a cold #bot=... load must see them
addEventListener('DOMContentLoaded', openFromHash);


// Settings > View: which steps show under finished replies (this device only).
menu('View', () => {
  const s = sheet('view', 'View'), fs = el('fieldset', 'viewset'), g = el('div', 'group'), cur0 = stepView();
  fs.append(el('legend', null, 'Steps under replies'));
  for (const [v, t] of [['all', 'Show all steps and sub-agents'], ['failed', 'Only failed steps'], ['answer', 'Answer only']]) {
    const row = el('label', 'grow'), r = el('input');
    r.type = 'radio'; r.name = 'stepview'; r.value = v; r.checked = v === cur0;
    r.onchange = () => { try { localStorage.setItem('bots.stepView', v); } catch { /* blocked */ } lastSig = null; if (cur) loadChat(); };
    row.append(el('span', null, t), r); g.append(row);
  }
  fs.append(g); s.main.replaceChildren(fs); s.open();
});
