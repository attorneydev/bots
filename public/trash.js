// "Botları yönet": trash active bots, restore or permanently delete trashed ones.
import { el, api, enc, when, menu, sheet } from './core.js';

const s = sheet('trash-manage', 'Botları yönet');
const err = el('div', 'err-text');

const run = async (fn) => {
  err.textContent = '';
  try { await fn(); } catch (e) { err.textContent = e.message; }
  await render();
};

function card(name, sub, buttons) {
  const c = el('div', 'card');
  const body = el('div', 'body');
  body.append(el('div', 'name', name), el('div', 'sub', sub));
  const actions = el('div', 'actions');
  actions.append(...buttons);
  c.append(body, actions);
  return c;
}

function btn(label, cls, fn) { const b = el('button', cls, label); b.onclick = fn; return b; }

async function render() {
  let st, trash;
  try { [st, trash] = await Promise.all([api('/state'), api('/trash')]); } catch (e) { err.textContent = e.message; return; }
  const list = el('div');
  list.append(err, el('div', 'hint', 'Aktif botlar'));
  for (const b of st.bots) {
    list.append(card(b.name, b.description || '', b.name === 'builder' ? [] : [
      btn('Çöpe at', 'danger', () => { if (confirm(`${b.name} çöpe atılsın mı? 7 gün içinde geri yüklenebilir.`)) run(() => api(`/bots/${enc(b.name)}/trash`, {})); }),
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
        run(() => api(`/trash/${enc(t.name)}/purge`, { confirm: typed }));
      }),
    ]));
  }
  s.main.replaceChildren(list);
}

menu('Botları yönet', () => { s.open(); render(); });
