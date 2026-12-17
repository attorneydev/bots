import { el, api, icon } from './core.js';

let nextId = 0;
const same = (a, b) => a?.providerId === b?.providerId && a?.model === b?.model;
const vendorName = value => ({ anthropic: 'Anthropic', openai: 'OpenAI', opencode: 'OpenCode' })[value] ?? value;
const modelName = value => ({ opus: 'Opus', sonnet: 'Sonnet', haiku: 'Haiku', fable: 'Fable', opusplan: 'Opus Plan', default: 'Default' })[value] ?? value;

export async function catalog() {
  try {
    const data = await api('/providers');
    return Array.isArray(data) ? data : data.providers || [];
  } catch { return null; }
}

export function forPreset(entries, preset) {
  return (entries ?? []).filter(provider => provider.enabled && (provider.status === undefined || provider.status === 'ready')
    && (!Array.isArray(provider.presets) || provider.presets.includes(preset)));
}

export function picker(entries, initial = null, empty = 'Bot default', { label = 'Model', defaultSelection = null, unavailable = 'Unavailable' } = {}) {
  const id = `model-picker-${++nextId}`;
  const root = el('button', 'model-trigger');
  root.type = 'button';
  root.setAttribute('aria-haspopup', 'dialog');
  root.setAttribute('aria-expanded', 'false');
  root.setAttribute('aria-controls', id);
  const pill = el('span', 'model-pill');
  const currentLabel = el('span', 'model-trigger-label');
  const chevron = icon('chev', 12);
  chevron.classList.add('model-chevron');
  pill.append(icon('chip', 14), currentLabel, chevron);
  root.append(pill);

  const dialog = el('dialog', 'model-dialog');
  dialog.id = id;
  dialog.setAttribute('aria-labelledby', id + '-title');
  dialog.tabIndex = -1;
  const header = el('div', 'model-dialog-head');
  const heading = el('h2', null, label === 'Model' ? 'Choose a model' : label);
  heading.id = id + '-title';
  const close = el('button', 'model-close', '×');
  close.type = 'button';
  close.setAttribute('aria-label', 'Close model picker');
  header.append(heading, close);
  const search = el('input', 'model-search');
  search.type = 'search';
  search.placeholder = 'Search models or providers';
  search.setAttribute('aria-label', 'Search models or providers');
  search.setAttribute('role', 'combobox');
  search.setAttribute('aria-autocomplete', 'list');
  search.setAttribute('aria-expanded', 'true');
  search.setAttribute('aria-controls', id + '-results');
  const results = el('div', 'model-results');
  results.id = id + '-results';
  results.setAttribute('role', 'listbox');
  results.setAttribute('aria-label', 'Models');
  const noMatches = el('p', 'model-empty', 'No matching models');
  noMatches.setAttribute('role', 'status');
  dialog.append(header, search, results, noMatches);

  let selection = initial, baseline = initial, defaultModel = defaultSelection;
  let active = -1, rows = [], listeners;
  const compact = matchMedia('(max-width: 600px)');
  const touch = matchMedia('(pointer: coarse)');
  const providerTitle = p => vendorName(p.vendor ?? p.id);

  function showValue() {
    const value = selection ?? defaultModel;
    const provider = entries.find(p => p.id === value?.providerId);
    currentLabel.textContent = value ? modelName(value.model) : empty;
    const detail = value ? `${provider ? providerTitle(provider) : vendorName(value.providerId)} · ${value.model}` : empty;
    root.title = selection || !value ? detail : `${empty} · ${detail}`;
    root.setAttribute('aria-label', `${label}: ${root.title}`);
  }

  function place() {
    const viewport = window.visualViewport;
    const width = viewport?.width ?? window.innerWidth;
    const height = viewport?.height ?? window.innerHeight;
    const x = viewport?.offsetLeft ?? 0;
    const y = viewport?.offsetTop ?? 0;
    if (compact.matches) {
      dialog.style.left = `${x}px`;
      dialog.style.top = 'auto';
      dialog.style.bottom = `${Math.max(0, window.innerHeight - y - height)}px`;
      dialog.style.width = `${width}px`;
      const sheetHeight = Math.min(500, height * .77, height - 12);
      dialog.style.height = `${sheetHeight}px`;
      dialog.style.maxHeight = `${sheetHeight}px`;
      return;
    }
    const rect = root.getBoundingClientRect();
    const w = Math.min(350, width - 24);
    const above = rect.top - y - 18, below = y + height - rect.bottom - 18;
    const openAbove = above >= 250 || above >= below;
    dialog.style.width = `${w}px`;
    dialog.style.height = 'auto';
    dialog.style.maxHeight = `${Math.min(390, Math.max(130, openAbove ? above : below), height - 24)}px`;
    dialog.style.left = `${Math.max(x + 12, Math.min(rect.right - w, x + width - w - 12))}px`;
    dialog.style.bottom = 'auto';
    dialog.style.top = '0px';
    const panelHeight = dialog.getBoundingClientRect().height;
    const top = openAbove ? rect.top - panelHeight - 8 : rect.bottom + 8;
    dialog.style.top = `${Math.max(y + 12, Math.min(top, y + height - panelHeight - 12))}px`;
  }

  function highlight(index, scroll = false) {
    rows[active]?.node.classList.remove('active');
    active = index;
    const row = rows[active]?.node;
    if (!row) { search.removeAttribute('aria-activedescendant'); return; }
    row.classList.add('active');
    search.setAttribute('aria-activedescendant', row.id);
    if (scroll) row.scrollIntoView({ block: 'nearest' });
  }

  function choose(value) {
    selection = value && baseline?.providerId === value.providerId ? { ...baseline, ...value } : value;
    showValue();
    dialog.close();
  }

  function render() {
    rows = [];
    active = -1;
    results.replaceChildren();
    const terms = search.value.toLowerCase().trim().split(/\s+/).filter(Boolean);
    const matches = text => terms.every(term => text.toLowerCase().includes(term));
    let found = 0;
    function row(parent, name, value, note = '') {
      const chosen = same(selection, value);
      const option = el('div', 'model-option');
      option.setAttribute('role', 'option');
      option.setAttribute('aria-selected', String(chosen));
      option.append(el('span', 'model-option-label', name));
      if (note) option.append(el('span', 'model-option-note', note));
      if (chosen) option.append(icon('check', 16));
      if (note) option.setAttribute('aria-disabled', 'true');
      else {
        const index = rows.length;
        option.id = `${id}-option-${index}`;
        option.addEventListener('pointermove', () => highlight(index));
        option.addEventListener('click', () => choose(value));
        rows.push({ node: option, value });
      }
      found++;
      parent.append(option);
    }

    if (matches(empty)) row(results, empty, null);
    for (const p of entries) {
      const models = p.models.filter(model => matches(`${p.vendor} ${p.id} ${model} ${modelName(model)}`));
      if (!models.length) continue;
      const title = providerTitle(p);
      const group = el('div', 'model-group');
      group.setAttribute('role', 'group');
      group.setAttribute('aria-label', `${title} · ${p.id}`);
      const groupHeading = el('div', 'model-group-head', title);
      groupHeading.append(el('span', null, p.id));
      group.append(groupHeading);
      for (const model of models) row(group, modelName(model), { providerId: p.id, model });
      results.append(group);
    }
    if (selection && !entries.some(p => p.id === selection.providerId && p.models.includes(selection.model))
      && matches(`${selection.providerId} ${selection.model}`)) {
      const note = entries.some(p => p.id === selection.providerId) ? 'Current · unlisted' : unavailable;
      row(results, selection.model, selection, note);
    }
    noMatches.hidden = found > 0;
    results.hidden = !found;
    const chosen = rows.findIndex(row => same(selection, row.value));
    highlight(chosen >= 0 ? chosen : rows.length ? 0 : -1);
    place();
  }

  root.addEventListener('click', () => {
    if (dialog.open) return;
    document.body.append(dialog);
    search.value = '';
    root.setAttribute('aria-expanded', 'true');
    dialog.showModal();
    render();
    if (touch.matches) dialog.focus({ preventScroll: true });
    else search.focus({ preventScroll: true });
    listeners = new AbortController();
    const options = { signal: listeners.signal };
    window.addEventListener('resize', place, options);
    window.visualViewport?.addEventListener('resize', place, options);
    window.visualViewport?.addEventListener('scroll', place, options);
  });

  close.addEventListener('click', () => dialog.close());
  dialog.addEventListener('click', event => {
    if (event.target !== dialog) return;
    const rect = dialog.getBoundingClientRect();
    if (event.clientX < rect.left || event.clientX > rect.right || event.clientY < rect.top || event.clientY > rect.bottom) dialog.close();
  });
  dialog.addEventListener('close', () => {
    listeners?.abort();
    dialog.remove();
    root.setAttribute('aria-expanded', 'false');
    if (root.isConnected) root.focus({ preventScroll: true });
  });
  search.addEventListener('input', render);
  dialog.addEventListener('keydown', event => {
    if (event.isComposing || event.keyCode === 229) return;
    if (event.key === 'Escape') {
      event.preventDefault();
      event.stopPropagation();
      dialog.close();
    } else if (event.key === 'ArrowDown' || event.key === 'ArrowUp') {
      if (!rows.length) return;
      event.preventDefault();
      const direction = event.key === 'ArrowDown' ? 1 : -1;
      highlight((active + direction + rows.length) % rows.length, true);
    } else if (event.key === 'Enter' && event.target !== close && rows[active]) {
      event.preventDefault();
      choose(rows[active].value);
    }
  });

  showValue();
  return {
    root, value: () => selection, changed: () => !same(baseline, selection),
    commit: () => { baseline = selection; },
    setDefault: value => { defaultModel = value; showValue(); },
    destroy: () => { if (dialog.open) dialog.close(); listeners?.abort(); dialog.remove(); root.remove(); },
  };
}
