// New-bot builder: menu entry + a card under builder messages that carry a ```bot-draft block.
import { $, el, api, enc, menu, hooks, nav } from './core.js';
import { extractDraft } from './draft.js';

const DAYS = ['Pazar', 'Pazartesi', 'Salı', 'Çarşamba', 'Perşembe', 'Cuma', 'Cumartesi'];
const FREQ = { daily: 'Her gün', weekly: 'Her hafta', monthly: 'Her ay' };
const schedText = s => !Array.isArray(s) || !s.length ? 'Zamanlama yok (yalnız istek üzerine)'
  : s.map(e => `${FREQ[e?.freq] || e?.freq}${e?.freq === 'weekly' ? ' ' + (DAYS[e.day] ?? e.day) : e?.freq === 'monthly' ? ' ' + e.day + '.' : ''} ${e?.time} — ${e?.prompt}`).join('\n');

const cards = new Map(); // run id -> card element, so the 10 s re-render keeps what the user typed

function buildCard(d) {
  const card = el('div', 'card');
  const name = el('input'); name.value = String(d.name ?? ''); name.placeholder = 'Ad';
  const desc = el('input'); desc.value = String(d.description ?? ''); desc.placeholder = 'Açıklama';
  const preset = el('select');
  for (const p of ['research', 'ops']) { const o = el('option', null, p); o.value = p; preset.append(o); }
  preset.value = d.preset === 'ops' ? 'ops' : 'research';
  const instr = el('textarea'); instr.value = String(d.instructions ?? ''); instr.rows = 10;
  instr.style.width = '100%';
  const err = el('div', 'err-text');
  const go = el('button', 'pri', 'Botu oluştur');
  go.onclick = async () => {
    err.textContent = ''; go.disabled = true;
    const body = { name: name.value.trim(), description: desc.value.trim(), preset: preset.value, instructions: instr.value };
    for (const k of ['model', 'effort', 'timeoutMin', 'schedule']) if (d[k] != null) body[k] = d[k];
    try {
      const r = await api('/bots', body);
      nav.openChat(r.name || body.name);
    } catch (e) { err.textContent = e.message; go.disabled = false; }
  };
  card.append(el('div', 'name', 'Yeni bot taslağı'), name, desc, preset,
    el('div', 'sub', schedText(d.schedule)), instr, el('div', 'actions', ''), err);
  card.querySelector('.actions').append(go);
  return card;
}

hooks.botMessage.push((run, b) => {
  if (run.bot !== 'builder') return;
  const d = extractDraft(run.resultText);
  if (!d) return;
  if (!cards.has(run.id)) cards.set(run.id, buildCard(d));
  b.append(cards.get(run.id)); // same element each time: typed text survives re-renders
});

menu('Yeni bot', () => { nav.openChat('builder'); $('newses').checked = true; });
