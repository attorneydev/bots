import { el, api } from './core.js';

// A failed catalog leaves the existing message and settings flows usable.
export async function catalog() {
  try { const data = await api('/providers'); return Array.isArray(data) ? data : data.providers || []; }
  catch { return []; }
}
export function picker(entries, initial = null, empty = 'Bot default') {
  const root = el('span'), provider = el('select'), model = el('select');
  provider.setAttribute('aria-label', 'Provider'); model.setAttribute('aria-label', 'Model');
  const option = (select, value, label) => { const o = el('option', null, label); o.value = value; select.append(o); };
  option(provider, '', empty);
  for (const p of entries) option(provider, p.id, `${p.vendor} · ${p.id} · ${p.status ?? (p.enabled ? 'available' : 'unavailable')}`);
  if (initial && !entries.some(p => p.id === initial.providerId)) option(provider, initial.providerId, initial.providerId + ' · unavailable');
  function models(value) {
    model.replaceChildren();
    const p = entries.find(x => x.id === provider.value);
    for (const m of p?.models || []) option(model, m, m);
    if (value && ![...model.options].some(o => o.value === value)) option(model, value, value);
    if (value) model.value = value;
    model.hidden = !provider.value;
  }
  provider.value = initial?.providerId || ''; models(initial?.model);
  provider.onchange = () => models();
  root.append(provider, model);
  const value = () => provider.value && model.value ? { ...(initial?.providerId === provider.value ? initial : {}), providerId: provider.value, model: model.value } : null;
  return { root, value, changed: () => (initial?.providerId ?? '') !== provider.value || (initial?.model ?? '') !== model.value };
}

export function forPreset(entries, preset) {
  return entries.filter(provider => provider.enabled && (provider.status === undefined || provider.status === 'ready')
    && (!Array.isArray(provider.presets) || provider.presets.includes(preset)));
}
