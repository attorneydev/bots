// New-bot builder: header button + a card under builder messages that carry a ```bot-draft block.
import { $, el, api, hooks, nav, icon, schedWhen } from './core.js';
import { extractDraft } from './draft.js';

const EFFORTS = ['low', 'medium', 'high', 'xhigh', 'max'];
const MODELS = ['opus', 'sonnet', 'haiku'];

const entryText = e => `${schedWhen(e)} — ${String(e.prompt ?? '')}`;
const schedText = s => {
  if (s == null) return 'No schedule (on request only)';
  try { return s.map(entryText).join('\n') || 'No schedule (on request only)'; } catch { return 'Could not read schedule'; }
};

const cards = new Map(); // run id -> { card, go, at }: re-attached on every re-render so typed text survives

let uid = 0;
function field(label, input) {
  const f = el('div', 'f'), l = el('label', null, label);
  input.id = 'bd' + (++uid); l.htmlFor = input.id;
  f.append(l, input);
  return f;
}
const pair = (...kids) => { const d = el('div', 'two'); d.append(...kids); return d; };

function buildCard(d) {
  const card = el('section', 'draft');
  card.setAttribute('aria-label', 'Bot draft');
  const head = el('div', 'head'); head.append(icon('spark', 14), 'BOT DRAFT');
  const name = el('input'); name.value = String(d.name ?? ''); name.autocapitalize = 'none'; name.spellcheck = false;
  const desc = el('input'); desc.value = String(d.description ?? '');
  const model = el('select');
  for (const v of ['', ...MODELS]) { const o = el('option', null, v ? v[0].toUpperCase() + v.slice(1) : 'default (Opus)'); o.value = v; model.append(o); }
  model.value = MODELS.includes(d.model) ? d.model : '';
  const effort = el('select');
  for (const v of ['', ...EFFORTS]) { const o = el('option', null, v || 'default'); o.value = v; effort.append(o); }
  effort.value = EFFORTS.includes(d.effort) ? d.effort : '';
  const tmo = el('input'); tmo.type = 'number'; tmo.min = 1; tmo.max = 120; tmo.value = d.timeoutMin != null ? String(d.timeoutMin) : '';
  tmo.placeholder = '30 (default)';
  const instr = el('textarea'); instr.value = String(d.instructions ?? ''); instr.rows = 5;
  const sched = el('div', 'f'), schedLabel = el('div', 'lbl', 'Schedule');
  sched.append(schedLabel, el('div', 'ro', schedText(d.schedule)));
  const err = el('div', 'err-text');
  const go = el('button', 'pri big', 'Create bot');
  const done = el('div', 'ok'), toChat = el('button', null, 'Go to chat');
  done.hidden = true; done.setAttribute('role', 'status'); done.append(icon('check', 18), el('span', null, 'Bot created.'), toChat);
  go.onclick = async () => {
    err.textContent = ''; go.disabled = true;
    const body = { name: name.value.trim(), description: desc.value.trim(), instructions: instr.value };
    if (model.value) body.model = model.value;
    if (effort.value) body.effort = effort.value;
    if (tmo.value.trim()) body.timeoutMin = Number(tmo.value);
    if (Array.isArray(d.schedule)) body.schedule = d.schedule;
    try {
      const r = await api('/bots', body);
      go.textContent = 'Created'; go.hidden = true; done.hidden = false;
      toChat.onclick = () => nav.openChat(r.name || body.name);
      nav.openChat(r.name || body.name);
    } catch (e) { err.textContent = e.message; go.disabled = false; }
  };
  card.append(head, field('Name', name), field('Description', desc), pair(field('Model', model), field('Effort', effort)),
    field('Time limit (min)', tmo), sched, field('Instructions', instr), go, done, err);
  return { card, go };
}

hooks.botMessage.push((run, b) => {
  if (run.bot !== 'builder') return;
  const d = extractDraft(run.resultText);
  if (!d) {
    if (/```bot-draft/.test(run.resultText ?? '')) b.append(el('div', 'err-text', 'Could not read the draft. Ask the bot to rewrite it.'));
    return;
  }
  if (!cards.has(run.id)) cards.set(run.id, { ...buildCard(d), at: run.createdAt + '\0' + run.id });
  const mine = cards.get(run.id);
  b.append(mine.card);
  // only the newest draft stays usable; an older card would create an outdated bot
  const newest = [...cards.values()].reduce((a, c) => (c.at > a.at ? c : a));
  for (const c of cards.values()) if (c !== newest && c.go.textContent !== 'Created') c.go.disabled = true;
});

const newBot = () => { nav.openChat('builder'); $('newses').checked = true; };
$('newbot').onclick = newBot;
