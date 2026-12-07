import { renderMarkdown } from './md.js';
import { $, el, api, enc, when, hooks, nav, icon, avatar, paintAvatar } from './core.js';

const STATUS = { queued: 'sırada', running: 'çalışıyor…', done: 'bitti', error: 'hata', stopped: 'durduruldu', interrupted: 'yarıda kaldı', gone: 'oturum yok', limited: 'limit doldu' };
const REASON = { unknown_bot: 'Bot bulunamadı', paused: 'Duraklatıldı', queue_full: 'Kuyruk dolu', breaker: 'Bot geçici olarak durduruldu (saatlik çalışma sınırı doldu)', bad_reply: 'Yanıtlanan mesaj geçersiz' };

let lastSig = null; // renderChat skips a rebuild when nothing changed (keeps hook-added inputs and focus)
let drawn = new Set(), forceEnd = false; // run ids already on screen (no re-animation); scroll to end after own send
let state = null, cur = null, replyTo = null, es = null, chatTimer = null;

// ---- Botlar list
const clock = iso => new Date(iso).toLocaleTimeString('tr-TR', { hour: '2-digit', minute: '2-digit' });
// Short last-activity stamp: time today, "Dün", else day + month.
function short(iso) {
  if (!iso) return '';
  const d = new Date(iso), day = x => new Date(x).setHours(0, 0, 0, 0), diff = Math.round((day(Date.now()) - day(d)) / 864e5);
  return diff === 0 ? clock(iso) : diff === 1 ? 'Dün' : d.toLocaleDateString('tr-TR', { day: 'numeric', month: 'short' });
}
const dayKey = iso => new Date(iso).toDateString();
function dayLabel(iso) {
  const diff = Math.round((new Date().setHours(0, 0, 0, 0) - new Date(iso).setHours(0, 0, 0, 0)) / 864e5);
  return diff === 0 ? 'Bugün' : diff === 1 ? 'Dün' : new Date(iso).toLocaleDateString('tr-TR', { weekday: 'long', day: 'numeric', month: 'long' });
}
const stat = (cls, text, dot) => { const s = el('div', 'stat ' + cls); if (dot) s.append(el('i', 'dot ' + dot)); s.append(text); return s; };

// Status line of a bot row: running > queued > error/limit (paused is a prefix) > paused > next scheduled run.
function statusLine(b) {
  const last = b.lastRun?.status;
  if (b.status === 'running') return stat('run', 'çalışıyor', 'pulse');
  if (b.status === 'queued') return stat('run', 'sırada', 'pulse');
  const paused = b.status === 'paused' ? 'duraklatıldı · ' : '';
  if (last === 'error' || last === 'gone') return stat('err', paused + STATUS[last] + ' · son: ' + when(b.lastRun.createdAt), 'err');
  if (last === 'limited') return stat('warn', paused + STATUS.limited + ' · son: ' + when(b.lastRun.createdAt), 'warn');
  if (paused) return stat('mut', 'duraklatıldı');
  if (!b.nextRun) return null;
  const s = stat('', 'sonraki: ' + when(b.nextRun)); s.prepend(icon('clock', 12));
  return s;
}

async function loadList() {
  try { state = await api('/state'); } catch (e) { $('list').replaceChildren(el('div', 'banner', 'Hata: ' + e.message)); return; }
  try { renderList(); } catch (e) { console.error(e); }
}

function renderList() {
  const list = $('list'); list.replaceChildren();
  const all = $('all');
  all.replaceChildren(icon(state.paused ? 'play' : 'pause', 12), state.paused ? 'Hepsini başlat' : 'Hepsini durdur');
  all.classList.toggle('warn', !!state.paused);
  $('pausedbar').hidden = !state.paused;
  for (const e of state.errors || []) list.append(el('div', 'banner', e.name + ': ' + e.error));
  for (const n of state.notices || []) list.append(el('div', 'banner warn', n));
  if (!state.bots.length) list.append(el('div', 'empty', 'Henüz bot yok'));
  for (const b of state.bots) {
    const row = el('a', 'brow'), body = el('div', 'body'), top = el('div', 'l1');
    row.href = '#bot=' + enc(b.name); row.onclick = ev => { ev.preventDefault(); openChat(b.name); };
    top.append(el('span', 'name', b.name), el('span', 'when', short(b.lastRun?.createdAt)));
    body.append(top, el('div', 'sub', b.description || ''));
    const st = statusLine(b); if (st) body.append(st);
    row.append(avatar(b.name), body); list.append(row);
  }
}
$('all').onclick = async () => { try { await api(state?.paused ? '/unpause' : '/pause', {}); } catch (e) { alert(e.message); } loadList(); };
setInterval(() => { if (!cur && !document.hidden) loadList(); }, 10000);
document.addEventListener('visibilitychange', () => { if (!document.hidden) cur ? loadChat() : loadList(); });

// ---- events (shared by live stream and run detail)
function addEvent(box, e) {
  if (e.type === 'text') {
    let t = box.lastElementChild;
    if (!t || !t.classList.contains('txt')) { t = el('div', 'txt'); t.raw = ''; box.append(t); }
    t.raw += (t.raw ? '\n\n' : '') + e.text; t.innerHTML = renderMarkdown(t.raw); // renderMarkdown escapes first
  } else if (e.type === 'tool') box.append(el('div', 'line', '▸ ' + e.name + ' ' + e.input));
  else if (e.type === 'tool_result') box.append(el('div', 'line' + (e.isError ? ' err' : ''), '◂ ' + e.text.replace(/\s+/g, ' ').slice(0, 160)));
  else if (e.type === 'result' && e.isError) box.append(el('div', 'line err', 'hata: ' + (e.text || e.subtype)));
}

function closeStream() { if (es) es.close(); es = null; }

function stream(run, box) {
  closeStream();
  es = new EventSource(`/api/runs/${enc(run.bot)}/${enc(run.id)}/events`);
  es.onmessage = m => {
    try {
      const sc = $('msgs'), end = sc.scrollHeight - sc.scrollTop - sc.clientHeight < 80; // follow only a reader who is at the end
      addEvent(box, JSON.parse(m.data));
      if (end) sc.scrollTop = sc.scrollHeight;
    } catch { /* ignore bad frame */ }
  };
  es.addEventListener('end', () => { closeStream(); loadChat(); });
  es.onerror = () => { closeStream(); lastSig = null; setTimeout(() => cur && loadChat(), 3000); };
}

// ---- chat
// One compact chip per finished run: opens the run detail sheet (tool events live there).
function toolChip(run) {
  const secs = run.startedAt && run.endedAt ? Math.max(0, Math.round((Date.parse(run.endedAt) - Date.parse(run.startedAt)) / 1000)) : null;
  const dur = secs == null ? '' : secs >= 60 ? ` · ${Math.floor(secs / 60)} dk ${secs % 60} sn` : ` · ${secs} sn`;
  const txt = (run.numTurns != null ? run.numTurns + ' adım' : 'Ayrıntı') + dur;
  const b = el('button', 'toolchip'); b.setAttribute('aria-label', 'Çalışma ayrıntısını göster: ' + txt);
  b.append(icon('tool', 14), txt, icon('chev', 12));
  b.onclick = () => openRun(run);
  return b;
}

// Small muted line under a bot bubble: time, status, cost, reply button.
function under(run) {
  const m = el('div', 'under');
  m.append(el('span', null, clock(run.endedAt || run.createdAt) + ' · ' + (STATUS[run.status] || run.status) + (run.costUsd != null ? ' · $' + run.costUsd.toFixed(3) : '')));
  const r = el('button', 'mini', 'Yanıtla'); r.onclick = () => { replyTo = run.id; showChip(); $('text').focus(); };
  m.append(r);
  return m;
}

function showChip() {
  $('chip').hidden = !replyTo;
  $('chip').textContent = replyTo ? '↩ Yanıt: ' + replyTo + ' (iptal için dokun)' : '';
}
$('chip').onclick = () => { replyTo = null; showChip(); };

async function loadChat() {
  if (!cur) return;
  let d;
  try { d = await api('/bots/' + enc(cur)); } catch (e) { $('cerr').textContent = e.message; return; }
  if (!cur) return;
  try { renderChat(d); } catch (e) { console.error(e); }
}

function renderChat(d) {
  $('ctitle').textContent = d.bot.name; paintAvatar($('cav'), d.bot.name);
  const busy = d.bot.status === 'running' || d.bot.status === 'queued';
  $('cstat').className = 'stat ' + (busy ? 'run' : 'mut');
  $('cstat').replaceChildren(...(busy ? [el('i', 'dot pulse'), 'çalışıyor']
    : [d.bot.status === 'paused' ? 'duraklatıldı' : 'boşta' + (d.bot.nextRun ? ' · sonraki: ' + when(d.bot.nextRun) : '')]));
  $('pause').checked = d.bot.status === 'paused'; // always: resets the switch after a failed toggle
  $('pause').disabled = !!state?.paused; // global pause-all: lift it with the main button
  const sig = JSON.stringify([new Date().toDateString(), d.bot.name, d.runs.map(r => [r.id, r.status])]);
  if (sig === lastSig) return;
  lastSig = sig;
  const box = $('msgs'), atEnd = box.scrollHeight - box.scrollTop - box.clientHeight < 80;
  box.replaceChildren();
  const runs = [...d.runs].sort((a, b) => (a.createdAt < b.createdAt ? -1 : a.createdAt > b.createdAt ? 1 : a.id < b.id ? -1 : 1));
  let active = null, live = null, prevDay = null;
  for (const run of runs) {
    if (dayKey(run.createdAt) !== prevDay) { prevDay = dayKey(run.createdAt); box.append(el('div', 'day', dayLabel(run.createdAt))); }
    const fresh = drawn.has(run.id) ? '' : ' new';
    drawn.add(run.id);
    const me = el('div', 'turn me' + fresh);
    me.append(el('div', 'bubble', (run.trigger && run.trigger !== 'user' && run.trigger !== 'chat' ? '[' + run.trigger + '] ' : '') + run.prompt),
      el('div', 'under', clock(run.createdAt)));
    box.append(me);
    const b = el('div', 'turn' + fresh);
    if (run.status === 'queued' || run.status === 'running') {
      const lv = el('div', 'bubble bot live'), dots = el('div', 'typing');
      dots.setAttribute('role', 'status'); dots.setAttribute('aria-label', 'Bot yazıyor'); dots.append(el('i'), el('i'), el('i'));
      b.append(lv, dots, el('div', 'under', STATUS[run.status]));
      if (!active || (run.status === 'running' && active.status !== 'running')) { active = run; live = lv; }
    }
    else {
      b.append(toolChip(run));
      const bub = el('div', 'bubble bot');
      if (run.resultText) { const t = el('div', 'txt'); t.innerHTML = renderMarkdown(run.resultText); bub.append(t); }
      if (run.error) bub.append(el('div', 'line err', run.error));
      if (!run.resultText && !run.error) bub.append(el('div', 'line', STATUS[run.status] || run.status));
      b.append(bub, under(run));
      for (const fn of hooks.botMessage) { try { fn(run, b); } catch (e) { console.error(e); } }
    }
    box.append(b);
  }
  if (!runs.length) box.append(el('div', 'empty', 'Henüz mesaj yok'));
  if (active) stream(active, live); else closeStream();
  $('stop').hidden = !active; $('stop').onclick = active ? () => api(`/runs/${enc(active.bot)}/${enc(active.id)}/stop`, {}).catch(e => alert(e.message)) : null;
  if (atEnd || forceEnd) box.scrollTop = box.scrollHeight;
  forceEnd = false;
}

// Auto-growing composer: one line up to about six (the cap lives in CSS max-height).
function grow() { const t = $('text'); t.style.height = 'auto'; t.style.height = t.scrollHeight + 2 + 'px'; }
$('text').addEventListener('input', grow);

function openChat(name) {
  for (const s of document.querySelectorAll('.sheet.open')) if (s.id !== 'chat') s.classList.remove('open');
  if (name === cur && $('chat').classList.contains('open')) { loadChat(); return; } // keep a half-typed message
  cur = name; replyTo = null; lastSig = null; drawn = new Set(); showChip(); $('ctitle').textContent = name; paintAvatar($('cav'), name); $('cstat').replaceChildren();
  $('text').value = ''; grow(); $('newses').checked = false; $('cerr').textContent = '';
  $('msgs').replaceChildren(); $('chat').classList.add('open');
  loadChat();
  clearInterval(chatTimer); chatTimer = setInterval(() => { if (cur && !es && !document.hidden) loadChat(); }, 10000);
}
nav.openChat = openChat;
$('back').onclick = () => { cur = null; closeStream(); clearInterval(chatTimer); $('chat').classList.remove('open'); loadList(); };

$('send').onclick = async () => {
  const text = $('text').value.trim();
  if (!text) return;
  const body = { text };
  if (replyTo) body.replyTo = replyTo;
  if ($('newses').checked) body.newSession = true;
  $('send').disabled = true; $('cerr').textContent = '';
  try {
    await api(`/bots/${enc(cur)}/messages`, body);
    $('text').value = ''; grow(); $('newses').checked = false; replyTo = null; showChip();
    forceEnd = true; try { await loadChat(); } finally { forceEnd = false; }
  } catch (e) { $('cerr').textContent = 'Hata: ' + (REASON[e.message] || e.message); }
  $('send').disabled = false;
};
$('pause').onchange = async () => {
  try { await api(`/bots/${enc(cur)}/${$('pause').checked ? 'pause' : 'unpause'}`, {}); } catch (e) { alert(e.message); }
  loadChat();
};

// ---- run detail
async function openRun(run) {
  $('rtitle').textContent = when(run.createdAt);
  $('rprompt').textContent = ''; $('revents').replaceChildren();
  $('run').classList.add('open'); $('run').scrollTop = 0;
  try {
    const d = await api(`/runs/${enc(run.bot)}/${enc(run.id)}`);
    $('rprompt').textContent = run.prompt;
    for (const e of d.events) addEvent($('revents'), e);
  } catch (e) { $('revents').append(el('div', 'banner', e.message)); }
}
$('rback').onclick = () => $('run').classList.remove('open');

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
