// Settings → "Connectors": remote MCP connectors and their OAuth status.
import { el, api, enc, menu, sheet } from './core.js';

const s = sheet('connectors', 'Connectors');

async function render(msg) {
  const box = el('div');
  if (msg) box.append(el('div', 'banner', msg));
  let list;
  try { list = await api('/connectors'); } catch (e) { box.append(el('div', 'err-text', e.message)); s.main.replaceChildren(box); return; }
  if (!list.length) box.append(el('div', 'empty', 'No connectors'));
  for (const c of list) {
    const card = el('div', 'card');
    const row = el('div', 'row');
    const t = el('div', 'body');
    t.append(el('div', 'name', c.id), el('div', 'sub', `${c.status}${c.bots.length ? ' · ' + c.bots.join(', ') : ''}`));
    row.append(t);
    if (c.oauth) {
      const btn = el('button', 'pri', 'Connect');
      btn.onclick = async () => {
        btn.disabled = true;
        try {
          const r = await api(`/connectors/${enc(c.id)}/oauth/start`, {});
          const fallback = el('div', 'card');
          const link = el('a', null, 'Open authorization page');
          link.href = r.url;
          link.rel = 'noopener noreferrer';
          fallback.append(link, el('div', 'hint', 'If the page did not open automatically, tap the link above.'));
          s.main.replaceChildren(box, fallback);
          window.location.assign(r.url);
        } catch (e) { render(e.message); }
      };
      row.append(btn);
    }
    card.append(row);
    box.append(card);
  }
  s.main.replaceChildren(box);
}

window.addEventListener('focus', () => {
  if (document.getElementById('connectors')?.classList.contains('open')) render();
});
menu('Connectors', () => { s.open(); render(); });
