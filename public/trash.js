// "Botları yönet": trash active bots, restore or permanently delete trashed ones.
import { el, api, enc, when, menu, sheet, icon } from './core.js';

const s = sheet('trash-manage', 'Botları yönet');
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
  if (typeof label !== 'string') { b.append(label); b.setAttribute('aria-label', 'Çöpe at'); b.title = 'Çöpe at'; }
  return b;
}

async function render() {
  let st, trash;
  try { [st, trash] = await Promise.all([api('/state'), api('/trash')]); } catch (e) { err.textContent = e.message; s.main.replaceChildren(err); return; }
  const list = el('div');
  list.append(err, el('div', 'hint', 'Aktif botlar'));
  const active = [...st.bots, ...(st.errors || []).filter(e => NAME_RE.test(e.name)).map(e => ({ name: e.name, description: 'Tanım okunamıyor' }))];
  for (const b of active) {
    list.append(card(b.name, b.description || '', b.name === 'builder' ? [] : [
      btn(icon('trash', 18), 'danger ico', () => { if (confirm(`${b.name} çöpe atılsın mı? 7 gün içinde geri yüklenebilir.`)) run(() => api(`/bots/${enc(b.name)}/trash`, {})); }),
    ]));
  }
  list.append(el('div', 'hint', 'Çöp kutusu'));
  if (!trash.length) list.append(el('div', 'empty', 'Çöp kutusu boş'));
  for (const t of trash) {
    list.append(card(t.name, `${t.description || ''} · ${when(t.purgeAt)} tarihinde kalıcı silinir`.replace(/^ · /, ''), [
      btn('Geri yükle', 'pri', () => run(() => api(`/trash/${enc(t.name)}/restore`, {}))),
      btn('Kalıcı sil', 'danger', () => {
        const typed = prompt(`Kalıcı silmek için botun adını yaz: ${t.name}`);
        if (typed === null) return;
        if (typed !== t.name) { err.textContent = 'Ad eşleşmedi, silinmedi.'; return; }
        run(() => api(`/trash/${enc(t.name)}/purge`, { confirm: typed }));
      }),
    ]));
  }
  s.main.replaceChildren(list);
}

menu('Botları yönet', () => { s.open(); render(); });
