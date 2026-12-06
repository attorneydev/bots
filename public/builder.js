// New-bot builder: menu entry + a card under builder messages that carry a ```bot-draft block.
import { $, el, api, menu, hooks, nav, icon } from './core.js';
import { extractDraft } from './draft.js';

const DAYS = ['Pazar', 'Pazartesi', 'Salı', 'Çarşamba', 'Perşembe', 'Cuma', 'Cumartesi'];
const FREQ = { hourly: 'Her saat', daily: 'Her gün', weekly: 'Her hafta', monthly: 'Her ay' };
const EFFORTS = ['low', 'medium', 'high', 'xhigh', 'max'];
const PRESETS = [['research', 'Araştırma', 'Araştırır, dosya okur ve yazar.'], ['ops', 'Operasyon', 'Kendi alanında komut çalıştırabilir.']];

const entryText = e => {
  if (!e || typeof e !== 'object' || !FREQ[e.freq] || typeof e.time !== 'string') throw new Error('bad entry');
  const when = e.freq === 'hourly' ? ':' + e.time.slice(3)
    : (e.freq === 'weekly' ? (DAYS[e.day] ?? e.day) + ' ' : e.freq === 'monthly' ? e.day + '. gün ' : '') + e.time;
  return `${FREQ[e.freq]} ${when} — ${String(e.prompt ?? '')}`;
};
const schedText = s => {
  if (s == null) return 'Zamanlama yok (yalnız istek üzerine)';
  try { return s.map(entryText).join('\n') || 'Zamanlama yok (yalnız istek üzerine)'; } catch { return 'Zamanlama okunamadı'; }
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
  card.setAttribute('aria-label', 'Bot taslağı');
  const head = el('div', 'head'); head.append(icon('spark', 14), 'BOT TASLAĞI');
  const name = el('input'); name.value = String(d.name ?? ''); name.autocapitalize = 'none'; name.spellcheck = false;
  const desc = el('input'); desc.value = String(d.description ?? '');
  let preset = d.preset === 'ops' ? 'ops' : 'research';
  const seg = el('div', 'seg'), presetHint = el('div', 'hint'), segBtns = [];
  seg.setAttribute('role', 'group'); seg.setAttribute('aria-labelledby', 'bdp' + (++uid));
  const syncPreset = () => { for (const [v, b] of segBtns) b.setAttribute('aria-pressed', String(v === preset)); presetHint.textContent = PRESETS.find(p => p[0] === preset)[2]; };
  for (const [v, t] of PRESETS) {
    const b = el('button', null, t); b.type = 'button'; b.onclick = () => { preset = v; syncPreset(); };
    segBtns.push([v, b]); seg.append(b);
  }
  syncPreset();
  const presetField = el('div', 'f'), presetLabel = el('div', 'lbl', 'Tür'); presetLabel.id = seg.getAttribute('aria-labelledby');
  presetField.append(presetLabel, seg, presetHint);
  const model = el('input'); model.value = String(d.model ?? ''); model.placeholder = 'sonnet (varsayılan)';
  const effort = el('select');
  for (const v of ['', ...EFFORTS]) { const o = el('option', null, v || 'varsayılan (medium)'); o.value = v; effort.append(o); }
  effort.value = EFFORTS.includes(d.effort) ? d.effort : '';
  const tmo = el('input'); tmo.type = 'number'; tmo.min = 1; tmo.max = 120; tmo.value = d.timeoutMin != null ? String(d.timeoutMin) : '';
  tmo.placeholder = '30 (varsayılan)';
  const instr = el('textarea'); instr.value = String(d.instructions ?? ''); instr.rows = 10;
  const sched = el('div', 'f'), schedLabel = el('div', 'lbl', 'Zamanlama');
  sched.append(schedLabel, el('div', 'ro', schedText(d.schedule)));
  const err = el('div', 'err-text');
  const go = el('button', 'pri big', 'Botu oluştur');
  const done = el('div', 'ok'), toChat = el('button', null, 'Sohbete git');
  done.hidden = true; done.setAttribute('role', 'status'); done.append(icon('check', 18), el('span', null, 'Bot oluşturuldu.'), toChat);
  go.onclick = async () => {
    err.textContent = ''; go.disabled = true;
    const body = { name: name.value.trim(), description: desc.value.trim(), preset, instructions: instr.value };
    if (model.value.trim()) body.model = model.value.trim();
    if (effort.value) body.effort = effort.value;
    if (tmo.value.trim()) body.timeoutMin = Number(tmo.value);
    if (Array.isArray(d.schedule)) body.schedule = d.schedule;
    try {
      const r = await api('/bots', body);
      go.textContent = 'Oluşturuldu'; go.hidden = true; done.hidden = false;
      toChat.onclick = () => nav.openChat(r.name || body.name);
      nav.openChat(r.name || body.name);
    } catch (e) { err.textContent = e.message; go.disabled = false; }
  };
  card.append(head, field('Ad', name), field('Açıklama', desc), presetField, pair(field('Model', model), field('Efor', effort)),
    field('Süre sınırı (dk)', tmo), sched, field('Talimatlar', instr), go, done, err);
  return { card, go };
}

hooks.botMessage.push((run, b) => {
  if (run.bot !== 'builder') return;
  const d = extractDraft(run.resultText);
  if (!d) {
    if (/```bot-draft/.test(run.resultText ?? '')) b.append(el('div', 'err-text', 'Taslak okunamadı. Bottan taslağı yeniden yazmasını iste.'));
    return;
  }
  if (!cards.has(run.id)) cards.set(run.id, { ...buildCard(d), at: run.createdAt + '\0' + run.id });
  const mine = cards.get(run.id);
  b.append(mine.card);
  // only the newest draft stays usable; an older card would create an outdated bot
  const newest = [...cards.values()].reduce((a, c) => (c.at > a.at ? c : a));
  for (const c of cards.values()) if (c !== newest && c.go.textContent !== 'Oluşturuldu') c.go.disabled = true;
});

const newBot = () => { nav.openChat('builder'); $('newses').checked = true; };
menu('Yeni bot', newBot);
$('newbot').onclick = newBot;
