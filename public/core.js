// Shared PWA helpers and the extension points feature screens plug into.
export const $ = id => document.getElementById(id);
export const el = (tag, cls, text) => { const e = document.createElement(tag); if (cls) e.className = cls; if (text != null) e.textContent = text; return e; };
export const when = iso => iso ? new Date(iso).toLocaleString('tr-TR', { weekday: 'short', day: 'numeric', month: 'short', hour: '2-digit', minute: '2-digit' }) : '—';
export const enc = encodeURIComponent;

// POST (any body incl. {}) when `body` is given, else GET.
export async function api(path, body) {
  const r = await fetch('/api' + path, body === undefined ? {} : { method: 'POST', headers: { 'content-type': 'application/json' }, body: JSON.stringify(body) });
  const data = await r.json().catch(() => ({}));
  if (!r.ok) throw new Error(data.error || 'HTTP ' + r.status);
  return data;
}

// Full-screen panel with a back button. Created once per id; open()/close() toggle it.
export function sheet(id, title) {
  let s = $(id);
  if (!s) {
    s = el('div', 'sheet'); s.id = id;
    const back = el('button', null, '‹ Geri'); back.onclick = () => s.classList.remove('open');
    const h = el('header'); h.append(back, el('b', 'grow', title), el('span'));
    s.append(h, el('main'));
    document.body.append(s);
  }
  return { main: s.querySelector('main'), open: () => { s.classList.add('open'); scrollTo(0, 0); }, close: () => s.classList.remove('open') };
}

// Entries of the header "⋯" menu: menu(label, onOpen).
const entries = [];
export const menu = (label, onOpen) => { entries.push({ label, onOpen }); };
$('more').onclick = () => {
  const m = sheet('menu', 'Menü');
  const list = el('div');
  for (const e of entries) {
    const b = el('button', 'menu-item', e.label);
    b.onclick = () => { m.close(); e.onOpen(); };
    list.append(b);
  }
  if (!entries.length) list.append(el('div', 'empty', 'Henüz bir şey yok'));
  m.main.replaceChildren(list);
  m.open();
};

// Each fn(run, el) is called for every finished bot message rendered in a chat.
export const hooks = { botMessage: [] };
// app.js fills this in: nav.openChat(name) opens a bot's chat.
export const nav = { openChat: () => {} };
