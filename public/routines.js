// Settings → "Routines": every routine of every bot, grouped by bot (collapsible), with pause/resume and delete.
import { el, api, enc, when, schedWhen, icon, menu, sheet, avatar } from './core.js';

const s = sheet('routines', 'Routines');
const KEY = 'bots.routinesFolded';
const folded = new Set(JSON.parse(localStorage.getItem(KEY) || '[]'));
const err = el('div', 'err-text');

async function act(name, r, action) {
  err.textContent = '';
  try { await api(`/bots/${enc(name)}/routines`, { key: r.key, action }); } catch (e) { err.textContent = e.message; }
  render();
}

function row(b, r, editable) {
  const item = el('div', 'grow routine' + (r.paused ? ' off' : '')), top = el('div', 'l1'), foot = el('div', 'l1 foot');
  let what; try { what = schedWhen(r); } catch { what = 'Unreadable schedule'; }
  top.append(el('b', null, what), el('span', 'when', r.paused ? 'paused' : r.next ? 'next: ' + when(r.next) : ''));
  if (editable) {
    const sw = el('label', 'sw'), box = el('input'), acts = el('div', 'racts'), rm = el('button', 'mini danger');
    box.type = 'checkbox'; box.checked = !r.paused; box.setAttribute('aria-label', 'Active');
    box.onchange = () => act(b.name, r, r.paused ? 'resume' : 'pause');
    sw.append(box, el('span'));
    rm.append(icon('trash', 14)); rm.setAttribute('aria-label', 'Delete routine'); rm.title = 'Delete routine';
    rm.onclick = () => { if (confirm(`Delete this routine?\n${what} — ${String(r.prompt ?? '').slice(0, 80)}`)) act(b.name, r, 'delete'); };
    acts.append(rm); foot.append(sw, acts);
  }
  item.append(top, el('div', 'sub', String(r.prompt ?? '').slice(0, 120)), ...(editable ? [foot] : []));
  return item;
}

async function render() {
  try {
    const bots = (await api('/state')).bots.filter(b => b.name !== 'builder');
    const all = await Promise.all(bots.map(async b => ({ b, list: (await api(`/bots/${enc(b.name)}`)).schedules })));
    const out = [];
    for (const { b, list } of all) {
      if (!list.length) continue;
      const label = b.displayName || b.name, fold = folded.has(b.name);
      const h = el('h2', 'phead'), t = el('button', 'ptoggle');
      t.setAttribute('aria-expanded', String(!fold));
      t.append(avatar(label, 'pico pav'), el('span', null, `${label} · ${list.length}`), icon('chev', 14));
      t.onclick = () => { fold ? folded.delete(b.name) : folded.add(b.name); localStorage.setItem(KEY, JSON.stringify([...folded])); render(); };
      h.append(t); out.push(h);
      if (fold) continue;
      const g = el('div', 'group');
      g.append(...list.map(r => row(b, r, b.preset !== 'sre')));
      out.push(g);
    }
    s.main.replaceChildren(...(out.length ? out : [el('div', 'empty', 'No routines')]), err);
  } catch (e) { s.main.replaceChildren(el('div', 'err-text', e.message)); }
}

menu('Routines', () => { s.open(); render(); });
