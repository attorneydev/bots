// New-bot builder: menu entry + a card under builder messages that carry a ```bot-draft block.
import { $, el, api, menu, hooks, nav } from './core.js';
import { extractDraft } from './draft.js';

const DAYS = ['Pazar', 'Pazartesi', 'Salı', 'Çarşamba', 'Perşembe', 'Cuma', 'Cumartesi'];
const FREQ = { hourly: 'Her saat', daily: 'Her gün', weekly: 'Her hafta', monthly: 'Her ay' };
const EFFORTS = ['low', 'medium', 'high', 'xhigh', 'max'];
const PRESETS = [['research', 'research (araştırır, dosya okur/yazar)'], ['ops', 'ops (kendi alanında komut çalıştırabilir)']];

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

function field(label, input) {
  const l = el('label', 'sub', label); l.style.display = 'block'; l.style.width = '100%';
  input.setAttribute('aria-label', label); input.style.width = '100%'; input.style.boxSizing = 'border-box';
  l.append(input);
  return l;
}

function buildCard(d) {
  const card = el('div');
  card.style.marginTop = '10px';
  const name = el('input'); name.value = String(d.name ?? '');
  const desc = el('input'); desc.value = String(d.description ?? '');
  const preset = el('select');
  for (const [v, t] of PRESETS) { const o = el('option', null, t); o.value = v; preset.append(o); }
  preset.value = d.preset === 'ops' ? 'ops' : 'research';
  const model = el('input'); model.value = String(d.model ?? ''); model.placeholder = 'sonnet (varsayılan)';
  const effort = el('select');
  for (const v of ['', ...EFFORTS]) { const o = el('option', null, v || 'varsayılan (medium)'); o.value = v; effort.append(o); }
  effort.value = EFFORTS.includes(d.effort) ? d.effort : '';
  const tmo = el('input'); tmo.type = 'number'; tmo.min = 1; tmo.max = 120; tmo.value = d.timeoutMin != null ? String(d.timeoutMin) : '';
  tmo.placeholder = '30 (varsayılan)';
  const instr = el('textarea'); instr.value = String(d.instructions ?? ''); instr.rows = 10;
  const sched = el('div', 'sub', schedText(d.schedule)); sched.style.whiteSpace = 'pre-wrap';
  const err = el('div', 'err-text');
  const go = el('button', 'pri', 'Botu oluştur');
  const actions = el('div', 'actions'); actions.append(go);
  go.onclick = async () => {
    err.textContent = ''; go.disabled = true;
    const body = { name: name.value.trim(), description: desc.value.trim(), preset: preset.value, instructions: instr.value };
    if (model.value.trim()) body.model = model.value.trim();
    if (effort.value) body.effort = effort.value;
    if (tmo.value.trim()) body.timeoutMin = Number(tmo.value);
    if (Array.isArray(d.schedule)) body.schedule = d.schedule;
    try {
      const r = await api('/bots', body);
      go.textContent = 'Oluşturuldu';
      nav.openChat(r.name || body.name);
    } catch (e) { err.textContent = e.message; go.disabled = false; }
  };
  card.append(el('div', 'name', 'Yeni bot taslağı'), field('Ad', name), field('Açıklama', desc), field('Tür', preset),
    field('Model', model), field('Efor', effort), field('Süre sınırı (dk)', tmo), sched, field('Talimatlar', instr), actions, err);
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

menu('Yeni bot', () => { nav.openChat('builder'); $('newses').checked = true; });
