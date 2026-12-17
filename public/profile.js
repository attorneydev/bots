// Bot profile: tap the avatar or name in a chat header. Tabs: Instructions (its CLAUDE.md, editable) and
// Routines (on/off switch; each scheduled run can be paused or deleted). Delete bot: trash icon in the header.
import { $, el, api, enc, sheet, when, schedWhen, icon, hooks, paintAvatar } from './core.js';
import { catalog, picker } from './provider-picker.js';

const s = sheet('profile', '');
const titleEl = document.querySelector('#profile .title');
const tabs = el('div', 'tabs'), panels = { instructions: el('div', 'panel'), routines: el('div', 'panel') };
tabs.setAttribute('role', 'tablist');
const tabBtn = {};
for (const [id, label] of [['instructions', 'Instructions'], ['routines', 'Routines']]) {
  const b = el('button', 'tab', label); b.setAttribute('role', 'tab'); b.onclick = () => show(id);
  tabBtn[id] = b; tabs.append(b);
}
const del = el('button', 'icon-btn del'), delErr = el('div', 'err-text');
del.append(icon('trash', 20)); del.setAttribute('aria-label', 'Delete bot'); del.title = 'Delete bot';
document.querySelector('#profile header').append(del);
let name = null, current = 'instructions';

function show(id) {
  current = id;
  for (const [k, b] of Object.entries(tabBtn)) { b.setAttribute('aria-selected', String(k === id)); b.classList.toggle('on', k === id); }
  for (const [k, p] of Object.entries(panels)) p.hidden = k !== id;
}

// ---- Instructions
const text = el('textarea', 'instr'), err = el('div', 'err-text'), save = el('button', 'pri', 'Save'), hint = el('div', 'hint');
text.spellcheck = false;
let saved = '';
text.addEventListener('input', () => { save.disabled = text.value === saved; });
save.onclick = async () => {
  save.disabled = true; err.textContent = '';
  try {
    await api(`/bots/${enc(name)}/instructions`, { text: text.value });
    saved = text.value; save.textContent = 'Saved'; setTimeout(() => { save.textContent = 'Save'; }, 1500);
  } catch (e) { err.textContent = 'Error: ' + e.message; save.disabled = false; }
};
function renderInstructions(d) {
  text.value = saved = d.text; text.readOnly = !d.editable; save.hidden = !d.editable; save.disabled = true; err.textContent = '';
  hint.textContent = d.editable ? 'Changes apply in a new chat.' : 'This bot is managed from the repo; it cannot be edited here.';
  panels.instructions.replaceChildren(text, hint, err, save);
}

// ---- Routines (d: the bot view from /bots/<name>, plus editable)
function renderRoutines(d) {
  const p = panels.routines, rerr = el('div', 'err-text');
  const group = el('div', 'group'), row = el('label', 'grow toggle-row'), copy = el('div', 'body');
  const sw = el('span', 'sw'), box = el('input'), knob = el('span');
  box.type = 'checkbox'; box.checked = d.bot.status !== 'paused'; box.setAttribute('aria-label', 'Active');
  box.onchange = async () => {
    rerr.textContent = '';
    try { await api(`/bots/${enc(name)}/${box.checked ? 'unpause' : 'pause'}`, {}); } catch (e) { rerr.textContent = e.message; box.checked = !box.checked; }
  };
  copy.append(el('div', null, 'Active'), el('div', 'sub', 'Off: the bot does not run. No scheduled runs, no replies to messages.'));
  sw.append(box, knob); row.append(copy, sw); group.append(row);

  const act = async (routine, action) => {
    rerr.textContent = '';
    try {
      await api(`/bots/${enc(name)}/routines`, { key: routine['key'], action });
      renderRoutines({ ...(await api(`/bots/${enc(name)}`)), editable: d.editable });
    } catch (e) { rerr.textContent = e.message; }
  };
  const list = el('div', 'group');
  for (const r of d.schedules) {
    const item = el('div', 'grow routine' + (r.paused ? ' off' : '')), top = el('div', 'l1'), foot = el('div', 'l1 foot');
    let what; try { what = schedWhen(r); } catch { what = 'Unreadable schedule'; }
    top.append(el('b', null, what), el('span', 'when', r.paused ? 'paused' : r.next ? 'next: ' + when(r.next) : ''));
    foot.append(el('div', 'tag', r.source === 'bot' ? 'added by the bot' : 'from the bot definition'));
    if (d.editable) {
      const acts = el('div', 'racts');
      const pz = el('button', 'mini', r.paused ? 'Resume' : 'Pause');
      pz.onclick = () => act(r, r.paused ? 'resume' : 'pause');
      const rm = el('button', 'mini danger'); rm.append(icon('trash', 14));
      rm.setAttribute('aria-label', 'Delete routine'); rm.title = 'Delete routine';
      rm.onclick = () => { if (confirm(`Delete this routine?\n${what} — ${String(r.prompt ?? '').slice(0, 80)}`)) act(r, 'delete'); };
      acts.append(pz, rm); foot.append(acts);
    }
    item.append(top, el('div', 'sub', String(r.prompt ?? '')), foot);
    list.append(item);
  }
  p.replaceChildren(group, rerr, el('div', 'cap', 'Routines'),
    d.schedules.length ? list : el('div', 'empty', 'No routines. The bot runs only when you message it.'), ...renderTools(d));
}

// ---- Tools (commands the bot defined itself; granted operator commands are listed with a Revoke button)
function renderTools(d) {
  const list = d.commands ?? [], granted = d.granted ?? [];
  if (!list.length && !granted.length) return [];
  const out = [];
  if (list.length) {
    const g = el('div', 'group');
    for (const c of list) {
      const row = el('div', 'grow routine'), bits = [];
      if (c.secrets.length) bits.push('secrets: ' + c.secrets.join(', '));
      if (c.allowHosts.length) bits.push('LAN: ' + c.allowHosts.join(', '));
      row.append(el('b', null, c.id), ...(c.description ? [el('div', 'sub', c.description)] : []), ...(bits.length ? [el('div', 'sub', bits.join(' · '))] : []));
      g.append(row);
    }
    out.push(el('div', 'cap', 'Tools'), g);
  }
  if (granted.length) {
    const g = el('div', 'group');
    for (const id of granted) {
      const row = el('div', 'grow routine'), copy = el('div', 'body'), acts = el('div', 'racts'), rv = el('button', 'mini danger', 'Revoke');
      copy.append(el('b', null, id), el('div', 'sub', 'approved operator command'));
      rv.onclick = async () => {
        rv.disabled = true;
        try { await api(`/bots/${enc(name)}/grants/${enc(id)}`, undefined, 'DELETE'); renderRoutines({ ...(await api(`/bots/${enc(name)}`)), editable: d.editable }); }
        catch (e) { rv.disabled = false; alert(e.message); }
      };
      acts.append(rv); row.append(copy, acts); g.append(row);
    }
    out.push(el('div', 'cap', 'Granted commands'), g);
  }
  return out;
}

// ---- Settings: display name (the slug stays the id), model, effort
const MODELS = ['opus', 'sonnet', 'haiku'], EFFORTS = ['low', 'medium', 'high', 'xhigh', 'max'];
const cap = v => v[0].toUpperCase() + v.slice(1);
const nameRow = el('div', 'panel'), nameIn = el('input'), nameSave = el('button', 'pri', 'Save'), nameHint = el('div', 'hint'), nameErr = el('div', 'err-text');
nameIn.maxLength = 40; nameIn.setAttribute('aria-label', 'Name');
const modelSel = el('select'), effortSel = el('select');
for (const v of MODELS) { const o = el('option', null, cap(v)); o.value = v; modelSel.append(o); }
for (const v of EFFORTS) { const o = el('option', null, cap(v)); o.value = v; effortSel.append(o); }
const labeled = (text, input, id) => { const f = el('div', 'f'), l = el('label', null, text); input.id = id; l.htmlFor = id; f.append(l, input); return f; };
let primaryPicker, fallbackPicker, loadedBot, profileGeneration = 0;
const providerSets = el('div', 'profile-models');
const effortField = labeled('Reasoning effort', effortSel, 'peffort');
const legacyField = labeled('Primary model', modelSel, 'pmodel');
const sets = el('div', 'psets'); sets.append(legacyField, effortField);
function renderName(b, editable) {
  nameRow.hidden = !editable; nameIn.value = b.displayName || ''; nameIn.placeholder = b.name; nameErr.textContent = '';
  if (b.model && ![...modelSel.options].some(o => o.value === b.model)) { const o = el('option', null, b.model); o.value = b.model; modelSel.append(o); }
  loadedBot = b;
  modelSel.value = b.model || 'opus';
  effortSel.value = EFFORTS.includes(b.effort) ? b.effort : 'medium';
  nameHint.textContent = `ID: ${b.name} (used in links and folders; it does not change). Model and effort apply from the next message.`;
}
nameSave.onclick = async () => {
  const generation = profileGeneration, saving = name;
  nameSave.disabled = true; nameErr.textContent = '';
  try {
    const body = { displayName: nameIn.value };
    if (!primaryPicker && modelSel.value !== loadedBot.model) body.model = modelSel.value;
    if (effortSel.value !== loadedBot.effort) body.effort = effortSel.value;
    if (primaryPicker?.changed()) {
      const selection = primaryPicker.value();
      if (selection?.providerId === 'claude') {
        const fallbackModel = loadedBot.fallbackModel;
        body.primary = { ...selection, options: { ...(fallbackModel ? { fallbackModel } : {}), ...selection.options, effort: effortSel.value } };
      } else body.primary = selection;
    }
    if (fallbackPicker?.changed()) body.fallback = fallbackPicker.value();
    await api(`/bots/${enc(saving)}/settings`, body);
    if (generation !== profileGeneration || $('ctitle').dataset.name !== saving) return;
    primaryPicker?.commit(); fallbackPicker?.commit();
    loadedBot = { ...loadedBot, model: body.primary?.providerId === 'claude' ? body.primary.model : body.model ?? loadedBot.model, effort: effortSel.value };
    primaryPicker?.setDefault({ providerId: 'claude', model: loadedBot.model,
      options: { effort: loadedBot.effort, ...(loadedBot.fallbackModel ? { fallbackModel: loadedBot.fallbackModel } : {}) } });

    const shown = nameIn.value.trim() || name;
    $('ctitle').textContent = titleEl.textContent = shown; paintAvatar($('cav'), shown);
    for (const fn of hooks.renamed) fn();
    nameSave.textContent = 'Saved'; setTimeout(() => { nameSave.textContent = 'Save'; }, 1500);
  } catch (e) { if (generation === profileGeneration) nameErr.textContent = e.message; }
  finally { if (generation === profileGeneration) nameSave.disabled = false; }
};
nameRow.append(nameIn, providerSets, sets, nameSave, nameHint, nameErr);

async function open() {
  name = $('ctitle').dataset.name;
  if (!name) return;
  const generation = ++profileGeneration, opened = name;
  primaryPicker?.destroy(); fallbackPicker?.destroy();
  primaryPicker = fallbackPicker = null; providerSets.replaceChildren();
  nameRow.hidden = true;
  nameSave.disabled = false;
  nameSave.textContent = 'Save';
  titleEl.textContent = $('ctitle').textContent;
  panels.instructions.replaceChildren(el('div', 'hint', 'Loading…')); panels.routines.replaceChildren();
  del.hidden = true; delErr.textContent = '';
  s.main.replaceChildren(delErr, nameRow, tabs, panels.instructions, panels.routines);
  show(current);
  s.open();
  try {
    const [ins, d, providers] = await Promise.all([api(`/bots/${enc(opened)}/instructions`), api(`/bots/${enc(opened)}`), catalog()]);
    if (generation !== profileGeneration || $('ctitle').dataset.name !== opened) return;
    renderName(d.bot, ins.editable);
    const entries = providers ?? [];
    const showPickers = entries.length || d.bot.primary || d.bot.fallback;
    legacyField.hidden = !!showPickers;
    if (showPickers) {
      const defaultSelection = { providerId: 'claude', model: d.bot.model || 'opus',
        options: { effort: EFFORTS.includes(d.bot.effort) ? d.bot.effort : 'medium', ...(d.bot.fallbackModel ? { fallbackModel: d.bot.fallbackModel } : {}) } };
      const unavailable = providers === null ? 'Catalog unavailable' : 'Unavailable';
      primaryPicker = picker(entries, d.bot.primary, 'Use legacy Claude model', { label: 'Primary model', defaultSelection, unavailable, allowEmpty: true, preset: d.bot.preset });
      fallbackPicker = picker(entries, d.bot.fallback, 'No fallback', { label: 'Fallback model', unavailable, allowEmpty: true, preset: d.bot.preset });
      providerSets.append(labeled('Primary model', primaryPicker.root, 'pprimary'), labeled('Fallback model', fallbackPicker.root, 'pfallback'));
    }
    renderInstructions(ins); renderRoutines({ ...d, editable: ins.editable });
    del.hidden = !ins.editable || name === 'builder';
  } catch (e) { if (generation === profileGeneration) panels.instructions.replaceChildren(el('div', 'banner', 'Error: ' + e.message)); }
}

del.onclick = async () => {
  if (!confirm(`Move ${name} to the trash? It can be restored within 7 days.`)) return;
  del.disabled = true; delErr.textContent = '';
  try {
    await api(`/bots/${enc(name)}/trash`, {});
    s.close(); $('back').click(); // back to the list, which reloads
  } catch (e) { delErr.textContent = e.message; }
  del.disabled = false;
};

for (const n of [$('cav'), $('ctitle')]) {
  n.removeAttribute('aria-hidden'); n.setAttribute('role', 'button'); n.tabIndex = 0; n.setAttribute('aria-label', 'Open profile');
  n.onclick = open;
  n.onkeydown = e => { if (e.key === 'Enter' || e.key === ' ') { e.preventDefault(); open(); } };
}
