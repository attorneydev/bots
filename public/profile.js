// Bot profile: tap the avatar or name in a chat header to read and edit the bot's instructions (its CLAUDE.md).
import { $, el, api, enc, sheet } from './core.js';

const s = sheet('profile', 'Instructions');
const text = el('textarea', 'instr'), err = el('div', 'err-text'), save = el('button', 'pri', 'Save'), hint = el('div', 'hint');
text.spellcheck = false;
let name = null, saved = '';

async function open() {
  name = $('ctitle').textContent;
  if (!name) return;
  s.main.replaceChildren(el('div', 'hint', 'Loading…'));
  s.open();
  try {
    const d = await api(`/bots/${enc(name)}/instructions`);
    text.value = saved = d.text; text.readOnly = !d.editable; save.hidden = !d.editable;
    hint.textContent = d.editable ? 'Changes apply in a new chat.' : 'This bot is managed from the repo; it cannot be edited here.';
    err.textContent = ''; save.disabled = true;
    s.main.replaceChildren(el('div', 'hint', name), text, hint, err, save);
  } catch (e) { s.main.replaceChildren(el('div', 'banner', 'Error: ' + e.message)); }
}
text.addEventListener('input', () => { save.disabled = text.value === saved; });
save.onclick = async () => {
  save.disabled = true; err.textContent = '';
  try {
    await api(`/bots/${enc(name)}/instructions`, { text: text.value });
    saved = text.value; save.textContent = 'Saved'; setTimeout(() => { save.textContent = 'Save'; }, 1500);
  } catch (e) { err.textContent = 'Error: ' + e.message; save.disabled = false; }
};
for (const n of [$('cav'), $('ctitle')]) {
  n.removeAttribute('aria-hidden'); n.setAttribute('role', 'button'); n.tabIndex = 0; n.setAttribute('aria-label', 'Open instructions');
  n.onclick = open;
  n.onkeydown = e => { if (e.key === 'Enter' || e.key === ' ') { e.preventDefault(); open(); } };
}
