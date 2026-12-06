import { el, api, when, menu, sheet } from './core.js';

const s = sheet('secrets-sheet', 'Sırlar');

async function render(msg, chosen = '_shared') {
  const box = el('div');
  if (msg) box.append(el('div', 'banner', msg));
  let data;
  try { data = await api('/secrets'); } catch (e) { box.append(el('div', 'err-text', e.message)); s.main.replaceChildren(box); return; }
  const scopes = [['_shared', 'Ortak', data.shared], ...Object.entries(data.bots).map(([n, l]) => [n, n, l])];

  const form = el('div', 'card');
  const scope = el('select');
  for (const [id, label] of scopes) { const o = el('option', null, label); o.value = id; scope.append(o); }
  scope.value = chosen;
  const name = el('input'); name.placeholder = 'ad (ör. github-token)'; name.autocomplete = 'off'; name.autocapitalize = 'none'; name.spellcheck = false;
  const value = el('input'); value.type = 'password'; value.placeholder = 'değer'; value.autocomplete = 'off';
  const err = el('div', 'err-text');
  const save = el('button', 'pri', 'Kaydet');
  save.onclick = async () => {
    const n = name.value.trim();
    const exists = scopes.find(([id]) => id === scope.value)?.[2].some(i => i.name === n);
    if (exists && !confirm(`${n} değiştirilsin mi?`)) return;
    save.disabled = true; err.textContent = '';
    try { await api('/secrets', { scope: scope.value, name: n, value: value.value }); value.value = ''; render('Kaydedildi', scope.value); }
    catch (e) { err.textContent = e.message; save.disabled = false; }
  };
  form.append(scope, name, value, save, err, el('div', 'hint', 'Değer kaydedildikten sonra bir daha gösterilmez.'));
  box.append(form);

  for (const [id, label, items] of scopes) {
    const card = el('div', 'card');
    card.append(el('div', 'name', label));
    if (!items.length) card.append(el('div', 'empty', 'Sır yok'));
    for (const it of items) {
      const row = el('div', 'row');
      const t = el('div', 'body'); t.append(el('div', 'name', it.name), el('div', 'sub', when(it.updatedAt)));
      const ch = el('button', null, 'Değiştir');
      ch.onclick = () => { scope.value = id; name.value = it.name; value.focus(); scrollTo(0, 0); };
      const rm = el('button', 'danger', 'Sil');
      rm.onclick = async () => {
        if (!confirm(`${it.name} silinsin mi?`)) return;
        try { await api('/secrets/delete', { scope: id, name: it.name }); render('Silindi', id); } catch (e) { render(e.message, id); }
      };
      row.append(t, ch);
      if (!(id === '_shared' && it.name === 'claude-token')) row.append(rm);
      card.append(row);
    }
    box.append(card);
  }
  s.main.replaceChildren(box);
}

menu('Sırlar', () => { render(); s.open(); });
