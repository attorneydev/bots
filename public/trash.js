// "Manage bots": trash active bots, restore or permanently delete trashed ones.
import { el, api, enc, when, menu, sheet, icon } from './core.js';

const s = sheet('trash-manage', 'Manage bots');
const err = el('div', 'err-text');

const NAME_RE = /^[a-z][a-z0-9-]{0,30}[a-z0-9]$/;
let busy = false;
const run = async (fn) => {
  if (busy) return;
  busy = true;
  for (const b of s.main.querySelectorAll('button')) { b.disabled = true; b.textContent = '…'; }
  err.textContent = '';
  try { await fn(); } catch (e) { err.textContent = e.message; }
  busy = false;
  await render();
};

function card(name, sub, buttons) {
  const c = el('div', 'card');
  const body = el('div', 'body');
  body.append(el('div', 'name', name), el('div', 'sub', sub));
  c.append(body);
  if (buttons.length) { const actions = el('div', 'actions'); actions.append(...buttons); c.append(actions); }
  return c;
}

// label: text, or an icon node (then it is the trash button)
function btn(label, cls, fn) {
  const b = el('button', cls, typeof label === 'string' ? label : null); b.onclick = fn;
  if (typeof label !== 'string') { b.append(label); b.setAttribute('aria-label', 'Move to trash'); b.title = 'Move to trash'; }
  return b;
}

async function render() {
  let st, trash;
  try { [st, trash] = await Promise.all([api('/state'), api('/trash')]); } catch (e) { err.textContent = e.message; s.main.replaceChildren(err); return; }
  const list = el('div');
  list.append(err, el('div', 'hint', 'Active bots'));
  const active = [...st.bots, ...(st.errors || []).filter(e => NAME_RE.test(e.name)).map(e => ({ name: e.name, description: 'Description unreadable' }))];
  for (const b of active) {
    list.append(card(b.name, b.description || '', b.name === 'builder' ? [] : [
      btn(icon('trash', 18), 'danger ico', () => { if (confirm(`Move ${b.name} to trash? It can be restored within 7 days.`)) run(() => api(`/bots/${enc(b.name)}/trash`, {})); }),
    ]));
  }
  list.append(el('div', 'hint', 'Trash'));
  if (!trash.length) list.append(el('div', 'empty', 'Trash is empty'));
  for (const t of trash) {
    list.append(card(t.name, `${t.description || ''} · permanently deleted on ${when(t.purgeAt)}`.replace(/^ · /, ''), [
      btn('Restore', 'pri', () => run(() => api(`/trash/${enc(t.name)}/restore`, {}))),
      btn('Delete permanently', 'danger', () => {
        const typed = prompt(`To delete permanently, type the bot name: ${t.name}`);
        if (typed === null) return;
        if (typed !== t.name) { err.textContent = 'Name did not match; not deleted.'; return; }
        run(() => api(`/trash/${enc(t.name)}/purge`, { confirm: typed }));
      }),
    ]));
  }
  s.main.replaceChildren(list);
}

menu('Manage bots', () => { s.open(); render(); });
