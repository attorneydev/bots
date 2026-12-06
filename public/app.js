import { renderMarkdown } from './md.js';
import { $, el, api, enc, when, hooks, nav } from './core.js';

const STATUS = { queued: 'sırada', running: 'çalışıyor…', done: 'bitti', error: 'hata', stopped: 'durduruldu', interrupted: 'yarıda kaldı', gone: 'oturum yok', limited: 'limit doldu' };
const REASON = { unknown_bot: 'Bot bulunamadı', paused: 'Duraklatıldı', queue_full: 'Kuyruk dolu', breaker: 'Bot geçici olarak durduruldu (saatlik çalışma sınırı doldu)', bad_reply: 'Yanıtlanan mesaj geçersiz' };

let lastSig = null; // renderChat skips a rebuild when nothing changed (keeps hook-added inputs and focus)
let state = null, cur = null, replyTo = null, es = null, chatTimer = null;

// ---- Botlar list
function dotClass(b) {
  if (b.status === 'running' || b.status === 'queued') return 'run';
  if (b.status === 'paused') return '';
  return b.lastRun && (b.lastRun.status === 'error' || b.lastRun.status === 'limited' || b.lastRun.status === 'gone') ? 'error' : 'ok';
}

async function loadList() {
  try { state = await api('/state'); } catch (e) { $('list').replaceChildren(el('div', 'banner', 'Hata: ' + e.message)); return; }
  try { renderList(); } catch (e) { console.error(e); }
}

function renderList() {
  const list = $('list'); list.replaceChildren();
  $('all').textContent = state.paused ? 'Hepsini başlat' : 'Hepsini durdur';
  for (const e of state.errors || []) list.append(el('div', 'banner', e.name + ': ' + e.error));
  for (const n of state.notices || []) list.append(el('div', 'banner', n));
  if (!state.bots.length) list.append(el('div', 'empty', 'Henüz bot yok'));
  for (const b of state.bots) {
    const c = el('div', 'card'), body = el('div', 'body');
    body.append(el('div', 'name', b.name), el('div', 'sub', b.description || ''));
    const st = el('div', 'sub');
    st.append(el('span', 'dot ' + dotClass(b)), (STATUS[b.status] || (b.status === 'paused' ? 'duraklatıldı' : 'boşta'))
      + (b.lastRun ? ' · son: ' + when(b.lastRun.createdAt) : '') + (b.nextRun ? ' · sonraki: ' + when(b.nextRun) : ''));
    body.append(st);
    c.append(body); c.onclick = () => openChat(b.name); list.append(c);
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
  es.onmessage = m => { try { addEvent(box, JSON.parse(m.data)); } catch { /* ignore bad frame */ } };
  es.addEventListener('end', () => { closeStream(); loadChat(); });
  es.onerror = () => { closeStream(); lastSig = null; setTimeout(() => cur && loadChat(), 3000); };
}

// ---- chat
function meta(run) {
  const m = el('div', 'meta');
  m.append(el('span', null, (STATUS[run.status] || run.status) + (run.costUsd != null ? ' · $' + run.costUsd.toFixed(3) : '') + ' · ' + when(run.createdAt)));
  const r = el('button', null, 'Yanıtla'); r.onclick = () => { replyTo = run.id; showChip(); $('text').focus(); };
  const d = el('button', null, 'Detay'); d.onclick = () => openRun(run);
  m.append(r, d);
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
  $('ctitle').textContent = d.bot.name;
  $('pause').checked = d.bot.status === 'paused'; // always: resets the switch after a failed toggle
  $('pause').disabled = !!state?.paused; // global pause-all: lift it with the main button
  const sig = JSON.stringify([d.bot.name, d.runs.map(r => [r.id, r.status])]);
  if (sig === lastSig) return;
  lastSig = sig;
  const box = $('msgs'), atEnd = innerHeight + scrollY >= document.body.scrollHeight - 80;
  box.replaceChildren();
  const runs = [...d.runs].sort((a, b) => (a.createdAt < b.createdAt ? -1 : a.createdAt > b.createdAt ? 1 : a.id < b.id ? -1 : 1));
  let active = null, live = null;
  for (const run of runs) {
    box.append(el('div', 'msg me', (run.trigger && run.trigger !== 'user' && run.trigger !== 'chat' ? '[' + run.trigger + '] ' : '') + run.prompt));
    const b = el('div', 'msg bot');
    if (run.status === 'queued' || run.status === 'running') {
      const lv = el('div'); b.append(lv, el('div', 'meta', STATUS[run.status]));
      if (!active || (run.status === 'running' && active.status !== 'running')) { active = run; live = lv; }
    }
    else {
      if (run.resultText) { const t = el('div'); t.innerHTML = renderMarkdown(run.resultText); b.append(t); }
      if (run.error) b.append(el('div', 'line err', run.error));
      b.append(meta(run));
      for (const fn of hooks.botMessage) { try { fn(run, b); } catch (e) { console.error(e); } }
    }
    box.append(b);
  }
  if (!runs.length) box.append(el('div', 'empty', 'Henüz mesaj yok'));
  if (active) stream(active, live); else closeStream();
  $('stop').hidden = !active; $('stop').onclick = active ? () => api(`/runs/${enc(active.bot)}/${enc(active.id)}/stop`, {}).catch(e => alert(e.message)) : null;
  if (atEnd || active) scrollTo(0, document.body.scrollHeight);
}

function openChat(name) {
  for (const s of document.querySelectorAll('.sheet.open')) if (s.id !== 'chat') s.classList.remove('open');
  if (name === cur && $('chat').classList.contains('open')) { loadChat(); return; } // keep a half-typed message
  cur = name; replyTo = null; lastSig = null; showChip(); $('ctitle').textContent = name;
  $('text').value = ''; $('newses').checked = false; $('cerr').textContent = '';
  $('msgs').replaceChildren(); $('chat').classList.add('open'); scrollTo(0, 0);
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
    $('text').value = ''; $('newses').checked = false; replyTo = null; showChip();
    await loadChat();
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
  $('run').classList.add('open'); scrollTo(0, 0);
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
