// Shared PWA helpers and the extension points feature screens plug into.
export const $ = id => document.getElementById(id);
export const el = (tag, cls, text) => { const e = document.createElement(tag); if (cls) e.className = cls; if (text != null) e.textContent = text; return e; };
export const when = iso => iso ? new Date(iso).toLocaleString('en-GB', { weekday: 'short', day: 'numeric', month: 'short', hour: '2-digit', minute: '2-digit' }) : '—';
export const enc = encodeURIComponent;

// POST (any body incl. {}) when `body` is given, else GET (or `method`, e.g. DELETE, which also needs the JSON header).
export async function api(path, body, method) {
  const r = await fetch('/api' + path, method ? { method, headers: { 'content-type': 'application/json' } } : body === undefined ? {} : { method: 'POST', headers: { 'content-type': 'application/json' }, body: JSON.stringify(body) });
  const data = await r.json().catch(() => ({}));
  if (!r.ok) throw new Error(data.error || 'HTTP ' + r.status);
  return data;
}

// Inline SVG icons (24x24 grid). [paths, stroke width, filled?]
const ICONS = {
  back: ['M15 5l-7 7 7 7', 2], chev: ['M9 6l6 6-6 6', 2.4], dots: ['M5 12h.01M12 12h.01M19 12h.01', 3.6],
  down: ['M12 5v14M5 12l7 7 7-7', 2.4], send: ['M12 19V5M5 12l7-7 7 7', 2.4], stop: ['M8 5h8a3 3 0 0 1 3 3v8a3 3 0 0 1-3 3H8a3 3 0 0 1-3-3V8a3 3 0 0 1 3-3z', 0, 1],
  plus: ['M12 5v14M5 12h14', 2.4], pause: ['M8 5v14M16 5v14', 3.4], play: ['M7 4.5v15l12-7.5z', 0, 1],
  clock: ['M12 3a9 9 0 1 0 0 18 9 9 0 0 0 0-18zM12 7v5l3 2', 2], check: ['M5 12.5l4.5 4.5L19 7.5', 2.4],
  tool: ['M14.7 6.3a4 4 0 0 0-5.4 5.4L3 18l3 3 6.3-6.3a4 4 0 0 0 5.4-5.4l-2.6 2.6-2.4-2.4z', 2],
  spark: ['M12 3l2.2 5.3L20 9l-4.4 3.9L17 19l-5-3-5 3 1.4-6.1L4 9l5.8-.7z', 2],
  shield: ['M12 3l8 3v6c0 4.5-3.2 7.8-8 9-4.8-1.2-8-4.5-8-9V6z', 2], folder: ['M3 6h6l2 2h10v11H3z', 2],
  chip: ['M7 7h10v10H7zM10 3v4M14 3v4M10 17v4M14 17v4M3 10h4M3 14h4M17 10h4M17 14h4', 2], tag: ['M3 12V4h8l10 10-8 8zM7.5 8h.01', 2],
  gear: ['M12 15a3 3 0 1 0 0-6 3 3 0 0 0 0 6zM19.4 15a1.7 1.7 0 0 0 .3 1.8l.1.1a2 2 0 1 1-2.8 2.8l-.1-.1a1.7 1.7 0 0 0-1.8-.3 1.7 1.7 0 0 0-1 1.5V21a2 2 0 1 1-4 0v-.1a1.7 1.7 0 0 0-1.1-1.5 1.7 1.7 0 0 0-1.8.3l-.1.1a2 2 0 1 1-2.8-2.8l.1-.1a1.7 1.7 0 0 0 .3-1.8 1.7 1.7 0 0 0-1.5-1H3a2 2 0 1 1 0-4h.1a1.7 1.7 0 0 0 1.5-1.1 1.7 1.7 0 0 0-.3-1.8l-.1-.1a2 2 0 1 1 2.8-2.8l.1.1a1.7 1.7 0 0 0 1.8.3H9a1.7 1.7 0 0 0 1-1.5V3a2 2 0 1 1 4 0v.1a1.7 1.7 0 0 0 1 1.5 1.7 1.7 0 0 0 1.8-.3l.1-.1a2 2 0 1 1 2.8 2.8l-.1.1a1.7 1.7 0 0 0-.3 1.8V9a1.7 1.7 0 0 0 1.5 1H21a2 2 0 1 1 0 4h-.1a1.7 1.7 0 0 0-1.5 1z', 1.8],
  bell: ['M6 9a6 6 0 0 1 12 0c0 6 2.5 7.5 2.5 7.5h-17S6 15 6 9zM10 20a2 2 0 0 0 4 0', 2],
  trash: ['M4 7h16M9 7V4h6v3M6 7l1 13h10l1-13M10 11v6M14 11v6', 2],
  key: ['M15 4a5 5 0 1 0 .5 9.9L19 17.5V20h2.5v-2.5H19V15l-2-2M7.5 9h.01', 2],
  mic: ['M12 3a3 3 0 0 0-3 3v6a3 3 0 0 0 6 0V6a3 3 0 0 0-3-3zM5 11a7 7 0 0 0 14 0M12 18v3', 2],
  copy: ['M9 9h10a2 2 0 0 1 2 2v8a2 2 0 0 1-2 2H9a2 2 0 0 1-2-2v-8a2 2 0 0 1 2-2zM5 15a2 2 0 0 1-2-2V5a2 2 0 0 1 2-2h8a2 2 0 0 1 2 2', 2],
  clip: ['M21 11.5l-8.6 8.6a5 5 0 0 1-7.1-7.1l8.6-8.6a3.3 3.3 0 0 1 4.7 4.7l-8.6 8.6a1.7 1.7 0 0 1-2.4-2.4l7.9-7.9', 2],
  search: ['M11 4a7 7 0 1 0 0 14 7 7 0 0 0 0-14zM20 20l-4-4', 2],
  star: ['M12 3l2.8 5.7 6.2.9-4.5 4.4 1.1 6.2L12 17.3 6.4 20.2l1.1-6.2L3 9.6l6.2-.9z', 2],
};
export function icon(name, size = 20) {
  const [d, sw, fill] = ICONS[name];
  const NS = 'http://www.w3.org/2000/svg', s = document.createElementNS(NS, 'svg'), p = document.createElementNS(NS, 'path');
  for (const [k, v] of Object.entries({ viewBox: '0 0 24 24', width: size, height: size, 'aria-hidden': 'true', fill: fill ? 'currentColor' : 'none',
    stroke: fill ? 'none' : 'currentColor', 'stroke-width': sw, 'stroke-linecap': 'round', 'stroke-linejoin': 'round' })) s.setAttribute(k, v);
  p.setAttribute('d', d); s.append(p);
  return s;
}
// <button data-icon="back"> gets its icon prepended.
for (const n of document.querySelectorAll('[data-icon]')) n.prepend(icon(n.dataset.icon, +n.dataset.size || 22));

// Schedule entry as text: "Every day 09:00", "Every week Monday 09:00". Takes a draft's {freq, time: "HH:MM", day?}
// or the server's parsed {freq, hour, minute, day}. Throws on a bad entry.
const DAYS = ['Sunday', 'Monday', 'Tuesday', 'Wednesday', 'Thursday', 'Friday', 'Saturday'];
const FREQ = { hourly: 'Every hour', daily: 'Every day', weekly: 'Every week', monthly: 'Every month' };
export function schedWhen(e) {
  if (!e || typeof e !== 'object' || !FREQ[e.freq]) throw new Error('bad entry');
  const p2 = n => String(n).padStart(2, '0');
  const time = typeof e.time === 'string' ? e.time : Number.isInteger(e.minute) ? `${p2(e.hour ?? 0)}:${p2(e.minute)}` : null;
  if (time === null) throw new Error('bad entry');
  const at = e.freq === 'hourly' ? 'at :' + time.slice(3)
    : (e.freq === 'weekly' ? (DAYS[e.day] ?? e.day) + ' ' : e.freq === 'monthly' ? 'day ' + e.day + ' ' : '') + time;
  if (e.every) return `Every ${e.every} days at ${time}`;
  return `${FREQ[e.freq]} ${at}`;
}

// Avatar colour pairs [background, letter]; picked by a stable hash of the bot name.
const PAIRS = [['#1A1A1A', '#E5E5E5'], ['#141414', '#D4D4D4'], ['#202020', '#F5F5F5'], ['#171717', '#BDBDBD']];
export function paintAvatar(node, name) {
  let h = 0;
  for (const c of name) h = (Math.imul(h, 31) + c.codePointAt(0)) >>> 0;
  h = Math.imul(h ^ (h >>> 15), 2246822519) >>> 0; h = Math.imul(h ^ (h >>> 13), 3266489917) >>> 0; // mix so short names spread
  const [bg, fg] = PAIRS[(h >>> 16) % PAIRS.length];
  node.setAttribute('aria-hidden', 'true');
  node.textContent = ([...name][0] || '?').toUpperCase(); node.style.background = bg; node.style.color = fg;
  return node;
}
export const avatar = (name, cls = 'av') => paintAvatar(el('div', cls), name);

// Full-screen panel with a back button. Created once per id; open()/close() toggle it.
export function sheet(id, title) {
  let s = $(id);
  if (!s) {
    s = el('div', 'sheet'); s.id = id;
    const back = el('button', 'icon-btn'); back.setAttribute('aria-label', 'Back'); back.append(icon('back', 22)); back.onclick = () => s.classList.remove('open');
    const h = el('header', 'bar'); h.append(back, el('b', 'title', title));
    s.append(h, el('main'));
    document.body.append(s);
  }
  return { main: s.querySelector('main'), open: () => { s.classList.add('open'); s.scrollTop = 0; }, close: () => s.classList.remove('open') };
}

// Entries of the header "⋯" menu: menu(label, onOpen).
const entries = [];
export const menu = (label, onOpen) => { entries.push({ label, onOpen }); };
$('more').onclick = () => {
  const m = sheet('menu', 'Settings');
  const list = el('div');
  for (const e of entries) {
    const b = el('button', 'menu-item'); b.append(el('span', null, e.label), icon('chev', 18));
    b.onclick = () => {
      m.close(); e.onOpen();
      const sub = document.querySelector('.sheet.open:not(#menu):not(#chat)'); // Back from the page returns to Settings
      if (sub) new MutationObserver((_, o) => { if (!sub.classList.contains('open')) { o.disconnect(); m.open(); } }).observe(sub, { attributes: true, attributeFilter: ['class'] });
    };
    list.append(b);
  }
  if (!entries.length) list.append(el('div', 'empty', 'Nothing here yet'));
  m.main.replaceChildren(list);
  m.open();
};

// Each fn(run, el) is called for every finished bot message rendered in a chat.
export const hooks = { botMessage: [], renamed: [] };
// app.js fills this in: nav.openChat(name) opens a bot's chat.
export const nav = { openChat: () => {}, projects: () => [], botExists: () => false }; // projects(): [{id, name}] from the last /state

// Wide screens show sheets as a panel over a dimmed backdrop (app.css): a tap on the backdrop or Escape closes the top one.
// Breakpoints must match app.css: panels = min-width 744px, split view = min-width 744px and min-height 600px.
const panels = () => matchMedia('(min-width:744px)').matches;
document.addEventListener('click', e => { if (panels() && e.target.classList?.contains('sheet') && e.target.id !== 'chat') e.target.classList.remove('open'); });
document.addEventListener('keydown', ({ key }) => { if (key === 'Escape' && panels()) [...document.querySelectorAll('.sheet.open:not(#chat)')].pop()?.classList.remove('open'); });
