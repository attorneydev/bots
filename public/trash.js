// "Delete bots": pick bots and move them to the trash together; restore or permanently delete trashed ones.
import { el, api, enc, when, menu, sheet, avatar } from './core.js';

const s = sheet('trash-manage', 'Delete bots');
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

function btn(label, cls, fn) { const b = el('button', cls, label); b.onclick = fn; return b; }

async function render() {
  let st, trash;
  try { [st, trash] = await Promise.all([api('/state'), api('/trash')]); } catch (e) { err.textContent = e.message; s.main.replaceChildren(err); return; }
  const list = el('div');
  list.append(err, el('div', 'hint', 'Select bots to delete'));
  const active = [...st.bots, ...(st.errors || []).filter(e => NAME_RE.test(e.name)).map(e => ({ name: e.name, description: 'Description unreadable' }))]
    .filter(b => b.name !== 'builder' && b.preset !== 'sre'); // the builder makes new bots; sre is managed from the repo
  const picked = new Set();
  const del = btn('Delete selected', 'danger wide', () => {
    const names = [...picked];
    if (!confirm(`Move ${names.length} bot${names.length > 1 ? 's' : ''} to the trash? ${names.join(', ')}\nThey can be restored within 7 days.`)) return;
    run(async () => {
      const failed = [];
      for (const n of names) { try { await api(`/bots/${enc(n)}/trash`, {}); } catch (e) { failed.push(`${n}: ${e.message}`); } }
      if (failed.length) throw new Error(failed.join('\n'));
    });
  });
  const sync = () => { del.disabled = !picked.size; del.textContent = picked.size ? `Delete selected (${picked.size})` : 'Delete selected'; };
  const group = el('div', 'group');
  for (const b of active) {
    const row = el('label', 'grow selrow'), box = el('input'), body = el('div', 'body');
    box.type = 'checkbox'; box.onchange = () => { box.checked ? picked.add(b.name) : picked.delete(b.name); sync(); };
    body.append(el('div', 'name', b.name), el('div', 'sub', b.description || ''));
    row.append(box, avatar(b.name, 'av sm'), body); group.append(row);
  }
  if (active.length) list.append(group, del); else list.append(el('div', 'empty', 'No bots to delete'));
  sync();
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

menu('Delete bots', () => { s.open(); render(); });
