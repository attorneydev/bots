// New-bot builder: header button + a card under builder messages that carry a ```bot-draft block.
import { $, el, api, hooks, nav, icon, avatar, schedWhen } from './core.js';
import { extractDraft, stripDraft, proposalView } from './draft.js';
import { renderMarkdown } from './md.js';

const EFFORTS = ['low', 'medium', 'high', 'xhigh', 'max'];
const MODELS = ['opus', 'sonnet', 'haiku'];

const entryText = e => `${schedWhen(e)} — ${String(e.prompt ?? '')}`;

const cards = new Map(); // run id -> { card, go, at }: re-attached on every re-render so typed text survives

let uid = 0;
function field(label, input) {
  const f = el('div', 'f'), l = el('label', null, label);
  input.id = 'bd' + (++uid); l.htmlFor = input.id;
  f.append(l, input);
  return f;
}
const pair = (...kids) => { const d = el('div', 'two'); d.append(...kids); return d; };
const sect = (title, ...kids) => { const s = el('div', 'psec'), h = el('h3', null, title); s.append(h, ...kids); return s; };

function buildCard(d) {
  const m = { ...d }; // working copy; "Edit" changes it, the read-only view and Approve read it
  const card = el('section', 'draft prop');
  card.setAttribute('aria-label', 'New bot proposal');
  const head = el('div', 'head'), htxt = el('span', null, 'New bot proposal'), open = el('button', 'mini', 'Open chat');
  open.hidden = true;
  head.append(icon('shield', 16), htxt, open);
  const body = el('div', 'pbody');
  const go = el('button', 'pri big', 'Approve'), editBtn = el('button', null, 'Edit');
  const err = el('div', 'err-text'); err.setAttribute('role', 'alert');
  let editing = false;

  const tile = (ic, label, value, mono) => {
    const t = el('div', 'tile'), l = el('div', 'tl'), v = el('div', mono ? 'tv mono' : 'tv', value);
    l.append(icon(ic, 14), label); t.append(l, v);
    return t;
  };

  let projKey = '';
  function readView() {
    projKey = JSON.stringify(nav.projects());
    const v = proposalView(m, nav.projects());
    const idn = el('div', 'ident'), nm = el('div', 'nm');
    nm.append(el('div', 'k', 'NEW BOT'), el('div', 'big-name', v.displayName));
    if (v.description) nm.append(el('div', 'mut', v.description));
    idn.append(avatar(v.displayName || '?', 'av pav'), nm);
    let when;
    if (!Array.isArray(m.schedule) || !m.schedule.length) when = 'On request';
    else { try { when = m.schedule.map(entryText).join('\n'); } catch { when = 'Could not read schedule'; } }
    const grid = el('div', 'tiles');
    grid.append(tile('chip', 'Engine', v.engine), tile('shield', 'Permissions', 'Sandboxed: own user and files, web access'),
      tile('folder', 'Project', v.project), tile('clock', 'Schedule', when), tile('clock', 'Time limit', v.timeout), tile('tag', 'Name', v.name, true));
    const kids = [idn, grid];
    if (v.persona) kids.push(sect('PERSONA', el('p', null, v.persona)));
    if (v.responsibilities.length) { const ul = el('ul'); for (const r of v.responsibilities) ul.append(el('li', null, r)); kids.push(sect('RESPONSIBILITIES', ul)); }
    const det = el('details'), sum = el('summary', null, 'Show full instructions'), txt = el('div', 'txt');
    txt.innerHTML = renderMarkdown(String(m.instructions ?? ''));
    det.append(sum, txt);
    kids.push(sect('STARTING FOUNDATION', det));
    const note = el('div', 'banner warn', 'Approving creates the bot with these instructions as its foundation. Read them first.');
    const btns = el('div', 'btns'); const cancel = el('button', 'mini', 'Cancel');
    cancel.onclick = () => { localStorage.setItem('bots.builderSince', new Date().toISOString()); $('back').click(); }; // ends the session
    btns.append(go, editBtn, cancel);
    body.replaceChildren(...kids, note, btns, err);
  }

  function editView() {
    const name = el('input'); name.value = String(m.name ?? ''); name.autocapitalize = 'none'; name.spellcheck = false;
    const dn = el('input'); dn.value = String(m.displayName ?? ''); dn.maxLength = 40;
    const desc = el('input'); desc.value = String(m.description ?? '');
    const model = el('select');
    for (const x of ['', ...MODELS]) { const o = el('option', null, x ? x[0].toUpperCase() + x.slice(1) : 'default (Opus)'); o.value = x; model.append(o); }
    model.value = MODELS.includes(m.model) ? m.model : '';
    const effort = el('select');
    for (const x of ['', ...EFFORTS]) { const o = el('option', null, x || 'default'); o.value = x; effort.append(o); }
    effort.value = EFFORTS.includes(m.effort) ? m.effort : '';
    const tmo = el('input'); tmo.type = 'number'; tmo.min = 1; tmo.max = 120; tmo.value = m.timeoutMin != null ? String(m.timeoutMin) : '';
    tmo.placeholder = '30 (default)';
    const proj = el('select'), none = el('option', null, 'None'); none.value = ''; proj.append(none);
    const projs = nav.projects();
    for (const p of projs) { const o = el('option', null, p.name); o.value = p.id; proj.append(o); }
    if (m.project && !projs.some(p => p.id === m.project)) { const o = el('option', null, String(m.project)); o.value = m.project; proj.append(o); }
    proj.value = m.project || '';
    const instr = el('textarea'); instr.value = String(m.instructions ?? ''); instr.rows = 8;
    const done = el('button', 'pri big', 'Done');
    done.onclick = () => {
      Object.assign(m, { name: name.value.trim(), displayName: dn.value.trim(), description: desc.value.trim(), instructions: instr.value });
      for (const [k, i] of [['model', model], ['effort', effort], ['project', proj]]) { if (i.value) m[k] = i.value; else delete m[k]; }
      if (tmo.value.trim()) m.timeoutMin = Number(tmo.value); else delete m.timeoutMin;
      editing = false; paint(); editBtn.focus();
    };
    body.replaceChildren(field('Name (id)', name), field('Display name', dn), field('Description', desc),
      pair(field('Model', model), field('Effort', effort)), field('Time limit (min)', tmo), field('Project', proj),
      field('Instructions', instr), done);
    name.focus();
  }
  const paint = () => (editing ? editView() : readView());

  editBtn.onclick = () => { editing = true; paint(); };
  go.onclick = async () => {
    err.textContent = ''; go.disabled = true;
    const req = { name: String(m.name ?? '').trim(), description: String(m.description ?? '').trim(), instructions: String(m.instructions ?? '') };
    for (const k of ['displayName', 'project', 'model', 'effort']) if (m[k]) req[k] = m[k];
    if (m.timeoutMin != null && m.timeoutMin !== '') req.timeoutMin = Number(m.timeoutMin);
    if (Array.isArray(m.schedule)) req.schedule = m.schedule;
    try {
      const r = await api('/bots', req), id = r.name || req.name;
      approved(id);
      nav.openChat(id);
    } catch (e) { err.textContent = e.message; go.disabled = false; }
  };
  function approved(id) {
    go.textContent = 'Approved'; htxt.textContent = 'Approved'; head.replaceChild(icon('check', 16), head.firstChild);
    body.hidden = true; open.hidden = false; open.onclick = () => nav.openChat(id);
  }
  card.append(head, body);
  paint();
  // the read-only view names the project from /state, which may arrive after the first paint
  // only when the project list changed, so an open "Show full instructions" is not collapsed by every re-render
  const refresh = () => { if (!editing && go.textContent !== 'Approved' && JSON.stringify(nav.projects()) !== projKey) paint(); };
  return { card, go, approved, refresh, name: () => String(m.name ?? '').trim() };
}

hooks.botMessage.push((run, b) => {
  if (run.bot !== 'builder') return;
  const d = extractDraft(run.resultText);
  if (!d) {
    if (/```bot-draft/.test(run.resultText ?? '')) b.append(el('div', 'err-text', 'Could not read the draft. Ask the bot to rewrite it.'));
    return;
  }
  const txt = b.querySelector('.bubble .txt'); // the card replaces the raw block
  if (txt) { const t = stripDraft(run.resultText); txt.innerHTML = renderMarkdown(t); if (!t) txt.closest('.bubble').hidden = true; }
  if (!cards.has(run.id)) cards.set(run.id, { ...buildCard(d), at: run.createdAt + '\0' + run.id });
  const mine = cards.get(run.id);
  mine.refresh();
  b.append(mine.card);
  // only the newest proposal stays usable; an older card would create an outdated bot
  const newest = [...cards.values()].reduce((a, c) => (c.at > a.at ? c : a));
  for (const c of cards.values()) {
    // an older proposal whose bot exists was approved earlier; the newest one stays usable (a taken name fails with the server's message)
    if (c !== newest && c.go.textContent !== 'Approved' && nav.botExists(c.name())) c.approved(c.name());
    if (c.go.textContent === 'Approved') continue;
    const old = c !== newest;
    c.go.disabled = old;
    const note = c.card.querySelector('.sup');
    if (old && !note) c.go.after(Object.assign(el('div', 'mut sup', 'Superseded by a newer proposal')));
    else if (!old && note) note.remove();
  }
});

const newBot = () => { localStorage.setItem('bots.builderSince', new Date().toISOString()); nav.openChat('builder'); $('newses').checked = true; };
$('newbot').onclick = newBot;
