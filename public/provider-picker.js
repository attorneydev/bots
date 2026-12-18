import { el, api, icon } from './core.js';

let nextId = 0;
const sameModel = (a, b) => a?.providerId === b?.providerId && a?.model === b?.model;
const same = (a, b) => sameModel(a, b) && JSON.stringify(a?.options ?? {}) === JSON.stringify(b?.options ?? {});
const favoriteKey = value => JSON.stringify([value.providerId, value.model]);
const storageKey = 'bots.model-favorites';
const BRANDS = {
  anthropic: { label: 'Claude', icon: 'claude' },
  openai: { label: 'ChatGPT', icon: 'openai' },
  opencode: { label: 'OpenCode', icon: 'opencode' },
};
const VENDOR_ORDER = ['anthropic', 'openai', 'opencode'];
const EFFORTS = [
  ['low', 'Low'], ['medium', 'Medium'], ['high', 'High'], ['xhigh', 'Extra high'], ['max', 'Max'],
];
const GPT_EFFORTS = EFFORTS.filter(([value]) => value !== 'max');
const vendorName = value => BRANDS[value]?.label ?? value;
const effortName = value => Object.fromEntries(EFFORTS)[value] ?? value;
const modelName = value => ({
  opus: 'Opus', sonnet: 'Sonnet', haiku: 'Haiku', fable: 'Fable', opusplan: 'Opus Plan', default: 'Default',
})[value] ?? (/^gpt-/.test(value) ? value.slice(4).split('-').map(w => w[0].toUpperCase() + w.slice(1)).join(' ') : value);
// Reasoning levels a provider instance accepts: Claude all, ChatGPT plan without Max, others none.
const effortsFor = (vendor, provider) => vendor === 'anthropic' || provider?.driver === 'claude' ? EFFORTS
  : provider?.login === 'chatgpt' ? GPT_EFFORTS : null;
const vendorForProvider = provider => provider?.vendor
  ?? ({ claude: 'anthropic', anthropic: 'anthropic', codex: 'openai', openai: 'openai', opencode: 'opencode' })[provider?.providerId ?? provider?.id];

function readFavorites() {
  try {
    const saved = JSON.parse(localStorage.getItem(storageKey) ?? '[]');
    return new Set(Array.isArray(saved) ? saved : []);
  } catch { return new Set(); }
}
function writeFavorites(set) {
  try { localStorage.setItem(storageKey, JSON.stringify([...set])); } catch { /* storage disabled */ }
}
function mark(vendor, size = 16) {
  const logo = BRANDS[vendor]?.icon;
  if (!logo) return icon('chip', size);
  const image = el('img', 'vendor-mark');
  image.src = '/provider-icons/' + logo + '.svg';
  image.alt = '';
  image.width = image.height = size;
  image.draggable = false;
  return image;
}

// Provider mark + short model name, for the chat's context handoff notices.
export function selectionChip(entries, value) {
  const provider = (entries ?? []).find(p => p.id === value?.providerId);
  const chip = el('span', 'handoff-model', modelName(value?.model ?? ''));
  chip.prepend(mark(vendorForProvider(provider ?? value), 14));
  return chip;
}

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

// T3 Code's provider-model picker: a provider rail (favorites and provider instances),
// a search field over the active tab, model rows that keep their provider icon in every
// tab, favorites, and an optional docked reasoning column beside the list.
export function picker(entries, initial = null, empty = 'Bot default', {
  label = 'Model', defaultSelection = null, unavailable = 'Unavailable',
  allowEmpty = false, docked = false, preset = null, onChange = () => {},
} = {}) {
  const allEntries = Array.isArray(entries) ? entries : [];
  const canConnectChatGPT = docked || preset === 'draft';
  const usable = forPreset(allEntries, preset).filter(p => p.login !== 'chatgpt' || canConnectChatGPT);
  const id = `model-picker-${++nextId}`;
  const root = el('button', 'model-trigger');
  root.type = 'button';
  root.setAttribute('aria-haspopup', 'dialog');
  root.setAttribute('aria-expanded', 'false');
  root.setAttribute('aria-controls', id);
  const markSlot = el('span', 'model-current-mark');
  const currentLabel = el('span', 'model-trigger-label');
  const suffix = el('span', 'model-trigger-suffix');
  root.append(markSlot, currentLabel, suffix);

  const dialog = el('dialog', 'model-dialog' + (docked ? ' model-dialog-docked' : ''));
  dialog.id = id;
  dialog.setAttribute('aria-label', label === 'Model' ? 'Choose a model' : label);
  dialog.tabIndex = -1;
  const inner = el('div', 'model-dialog-inner');
  const content = el('div', 'model-dialog-content');
  const rail = el('div', 'model-provider-rail');
  rail.setAttribute('role', 'toolbar');
  rail.setAttribute('aria-label', 'Providers');
  rail.setAttribute('aria-orientation', 'vertical');
  const main = el('div', 'model-dialog-main');
  const searchWrap = el('label', 'model-search-wrap');
  const searchIcon = icon('search', 16);
  searchIcon.classList.add('model-search-icon');
  const search = el('input', 'model-search');
  search.type = 'search';
  search.placeholder = 'Search models...';
  search.setAttribute('aria-label', 'Search models...');
  search.setAttribute('role', 'combobox');
  search.setAttribute('aria-autocomplete', 'list');
  search.setAttribute('aria-expanded', 'true');
  search.setAttribute('aria-controls', id + '-results');
  searchWrap.append(searchIcon, search);
  const results = el('div', 'model-results');
  results.id = id + '-results';
  results.setAttribute('role', 'listbox');
  results.setAttribute('aria-label', 'Models');
  const noMatches = el('p', 'model-empty');
  noMatches.setAttribute('role', 'status');
  const connectChatGPT = el('button', 'model-provider-connect', 'Continue with ChatGPT');
  connectChatGPT.type = 'button';
  connectChatGPT.hidden = true;
  connectChatGPT.onclick = async () => {
    if (!window.confirm('In ChatGPT Settings → Data controls, turn off “Improve the model for everyone”. Continue once it is off.')) return;
    connectChatGPT.disabled = true;
    try {
      const { url } = await api('/chatgpt/connect', { modelImprovementOff: true });
      window.location.assign(url);
    } catch {
      noMatches.textContent = 'Could not start ChatGPT sign-in. Try again.';
      connectChatGPT.disabled = false;
    }
  };
  main.append(searchWrap, results, noMatches, connectChatGPT);
  const effortColumn = el('div', 'model-effort');
  effortColumn.setAttribute('aria-label', 'Reasoning');
  effortColumn.hidden = !docked;
  content.append(rail, main);
  inner.append(content, effortColumn);
  dialog.append(inner);

  let selection = initial, baseline = initial, defaultModel = defaultSelection;
  let active = -1, rows = [], listeners = null, tab = null;
  let favorites = readFavorites();
  const compact = matchMedia('(max-width: 640px), (pointer: coarse)');
  const touch = matchMedia('(pointer: coarse)');
  const vendorOf = value => {
    const provider = allEntries.find(p => p.id === value?.providerId);
    return vendorForProvider(provider ?? value);
  };
  const currentValue = () => selection ?? defaultModel;
  const providerName = p => BRANDS[p.vendor]?.label ?? p.id;
  const vendors = () => {
    const list = [...VENDOR_ORDER];
    for (const p of allEntries) if (p.vendor && !list.includes(p.vendor)) list.push(p.vendor);
    const cur = vendorOf(currentValue());
    if (cur && !list.includes(cur)) list.push(cur);
    return list;
  };
  const allModels = () => {
    const order = new Map(allEntries.map((p, i) => [p.id, i]));
    const out = [];
    const seen = new Set();
    for (const p of usable) {
      for (const model of p.models ?? []) {
        const key = favoriteKey({ providerId: p.id, model });
        if (seen.has(key)) continue;
        seen.add(key);
        out.push({ providerId: p.id, model, vendor: vendorForProvider(p), provider: p, key });
      }
    }
    return out.map((item, index) => ({ ...item, index, providerOrder: order.get(item.providerId) ?? 1e9 }))
      .sort((a, b) => (favorites.has(b.key) - favorites.has(a.key))
        || (a.providerOrder - b.providerOrder) || (a.index - b.index));
  };
  const modelsForVendor = vendor => allModels().filter(item => item.vendor === vendor);

  function showValue() {
    const value = currentValue();
    const provider = allEntries.find(p => p.id === value?.providerId);
    const vendor = value ? vendorOf(value) : null;
    markSlot.replaceChildren(value ? mark(vendor, 16) : icon('chip', 15));
    currentLabel.textContent = value ? modelName(value.model) : empty;
    const effort = docked && value && effortsFor(vendor, provider)
      ? effortName(value.options?.effort ?? 'medium') : '';
    suffix.textContent = effort;
    suffix.hidden = !effort;
    const detail = value
      ? `${provider ? providerName(provider) : vendorName(value.providerId)} · ${value.model}${effort ? ` · ${effort}` : ''}`
      : empty;
    root.title = (selection || !value) ? detail : `${empty} · ${detail}`;
    root.setAttribute('aria-label', `${label}: ${root.title}`);
    root.classList.toggle('model-trigger-empty', !value);
  }

  function place() {
    const viewport = window.visualViewport;
    const width = viewport?.width ?? window.innerWidth;
    const height = viewport?.height ?? window.innerHeight;
    const x = viewport?.offsetLeft ?? 0;
    const y = viewport?.offsetTop ?? 0;
    const searching = !!search.value.trim();
    const narrow = compact.matches;
    const widthContent = 360;
    const widthEffort = docked && !narrow ? 192 : 0;
    const naturalWidth = widthContent + widthEffort;
    const w = Math.min(naturalWidth, width - 16);
    dialog.classList.toggle('model-dialog-stacked', narrow && docked);
    dialog.style.width = `${w}px`;
    dialog.style.left = `${x + 8}px`;
    dialog.style.top = `${y + 8}px`;
    // Height: docked keeps T3's fixed 346px list row; settings size to the tallest tab up to 346px.
    let naturalHeight;
    if (docked && !narrow) naturalHeight = 346;
    else if (docked) naturalHeight = 346;
    else naturalHeight = Math.max(0, ...[...vendors(), 'favorites'].map(key => {
      const count = key === 'favorites'
        ? allModels().filter(item => favorites.has(item.key)).length
        : modelsForVendor(key).length;
      return Math.min(346, 44 + Math.max(1, count) * 32 + 12);
    }));
    const rect = root.getBoundingClientRect();
    const anchorRect = (docked ? root.closest('.send') ?? root : root).getBoundingClientRect();
    const spaceAbove = anchorRect.top - y - 8;
    const spaceBelow = y + height - anchorRect.bottom - 8;
    const preferAbove = spaceAbove >= Math.min(naturalHeight, 220) || spaceAbove >= spaceBelow;
    const maxHeight = Math.max(140, Math.min(346, preferAbove ? spaceAbove : spaceBelow));
    dialog.style.maxHeight = `${maxHeight}px`;
    dialog.style.height = `${Math.min(naturalHeight, maxHeight)}px`;
    const panelHeight = dialog.getBoundingClientRect().height;
    const top = preferAbove ? anchorRect.top - panelHeight - 6 : anchorRect.bottom + 6;
    dialog.style.top = `${Math.max(y + 8, Math.min(top, y + height - panelHeight - 8))}px`;
    if (narrow) {
      // On phones still anchored above the composer, centred when it fits.
      dialog.style.left = `${x + Math.max(8, (width - w) / 2)}px`;
    } else if (docked) {
      dialog.style.left = `${x + Math.max(8, Math.min(rect.right - w, x + width - w - 8))}px`;
    } else {
      dialog.style.left = `${x + Math.max(8, Math.min(rect.left, x + width - w - 8))}px`;
    }
  }

  function highlight(index, scroll = false) {
    rows[active]?.wrap.classList.remove('active');
    active = index;
    const row = rows[active];
    if (!row) { search.removeAttribute('aria-activedescendant'); return; }
    row.wrap.classList.add('active');
    search.setAttribute('aria-activedescendant', row.option.id);
    if (scroll) row.wrap.scrollIntoView({ block: 'nearest' });
  }

  function choose(value) {
    const previous = selection ?? defaultModel;
    if (value === null) selection = null;
    else if (previous?.providerId === value.providerId) selection = { ...previous, ...value };
    else if (defaultModel?.providerId === value.providerId) selection = { ...defaultModel, ...value };
    else selection = value;
    showValue();
    onChange(selection);
    if (docked) {
      render();
      requestAnimationFrame(() => focusEffort('levels'));
    } else dialog.close();
  }

  function renderRail() {
    rail.replaceChildren();
    const searching = !!search.value.trim();
    rail.hidden = searching;
    if (searching) return;
    const fav = el('button', 'model-rail-button');
    fav.type = 'button';
    fav.title = 'Favorites';
    fav.setAttribute('aria-label', 'Favorites');
    fav.setAttribute('aria-pressed', String(tab === 'favorites'));
    fav.append(icon('star', 19));
    fav.onclick = () => selectTab('favorites');
    rail.append(fav, el('div', 'model-rail-divider'));
    for (const vendor of vendors()) {
      const title = vendorName(vendor);
      const button = el('button', 'model-rail-button');
      button.type = 'button';
      button.title = title;
      button.setAttribute('aria-label', title);
      button.setAttribute('aria-pressed', String(tab === vendor));
      if (!modelsForVendor(vendor).length) button.classList.add('unavailable');
      button.append(mark(vendor, 20));
      button.onclick = () => selectTab(vendor);
      rail.append(button);
    }
  }

  function selectTab(next) {
    tab = next;
    search.value = '';
    render();
    if (!touch.matches) requestAnimationFrame(() => search.focus({ preventScroll: true }));
  }

  function focusEffort(mode = 'levels') {
    if (!docked || effortColumn.hidden) return false;
    const level = effortColumn.querySelector('[data-effort-row][aria-checked="true"]:not(:disabled)')
      ?? effortColumn.querySelector('[data-effort-row]:not(:disabled)');
    if (!level) return false;
    level.focus({ preventScroll: true });
    level.scrollIntoView({ block: 'nearest' });
    return true;
  }

  function renderEffort() {
    if (!docked) { effortColumn.hidden = true; return; }
    const value = currentValue();
    const provider = allEntries.find(p => p.id === value?.providerId);
    const vendor = value ? vendorOf(value) : null;
    const viewingSelection = tab === vendor || tab === 'favorites' || !!search.value.trim();
    const levels = value ? effortsFor(vendor, provider) : null;
    const show = !!levels && viewingSelection;
    effortColumn.hidden = !show;
    dialog.classList.toggle('model-dialog-effort-hidden', !show);
    if (!show) return;
    effortColumn.replaceChildren();
    effortColumn.append(el('div', 'model-effort-title', 'Reasoning'));
    const group = el('div', 'model-effort-rows');
    group.setAttribute('role', 'radiogroup');
    group.setAttribute('aria-label', 'Reasoning');
    const selectedEffort = value.options?.effort ?? 'medium';
    for (const [idLevel, name] of levels) {
      const button = el('button', 'model-effort-row');
      button.type = 'button';
      button.setAttribute('role', 'radio');
      button.setAttribute('aria-checked', String(idLevel === selectedEffort));
      button.dataset.effortRow = '';
      button.dataset.effortLevel = name;
      const label = el('span', 'model-effort-label', name);
      const check = icon('check', 14);
      check.toggleAttribute('hidden', idLevel !== selectedEffort);
      button.append(label, check);
      button.onclick = () => {
        const next = { ...value, options: { ...value.options, effort: idLevel } };
        selection = next;
        showValue();
        onChange(selection);
        renderEffort();
        focusEffort();
      };
      group.append(button);
    }
    effortColumn.append(group);
  }

  function rowFor(item, parent, note = '', override = undefined) {
    const isEmpty = override === null;
    const actual = isEmpty ? null : override ?? { providerId: item.providerId, model: item.model };
    const vendor = vendorForProvider(item.provider ?? allEntries.find(p => p.id === actual?.providerId) ?? actual);
    const chosen = isEmpty
      ? !selection
      : selection ? sameModel(selection, actual) : (!allowEmpty && sameModel(defaultModel, actual));
    const wrap = el('div', 'model-choice');
    const option = el('div', 'model-option');
    option.setAttribute('role', 'option');
    option.setAttribute('aria-selected', String(chosen));
    if (note) option.setAttribute('aria-disabled', 'true');
    const body = el('div', 'model-option-body');
    const labelEl = el('span', 'model-option-label', actual === null ? empty : modelName(actual.model));
    const check = icon('check', 14);
    check.classList.add('model-check');
    check.toggleAttribute('hidden', !chosen);
    body.append(labelEl, check);
    if (note) body.append(el('span', 'model-option-note', note));
    if (actual === null) option.append(icon('chip', 16), body);
    else option.append(mark(vendor, 16), body);
    wrap.append(option);

    let star = null;
    if (!isEmpty && !note) {
      const key = favoriteKey(actual);
      star = el('button', 'model-favorite');
      star.type = 'button';
      const isFavorite = favorites.has(key);
      star.setAttribute('aria-label', isFavorite ? 'Remove from favorites' : 'Add to favorites');
      star.setAttribute('aria-pressed', String(isFavorite));
      star.title = isFavorite ? 'Remove from favorites' : 'Add to favorites';
      star.append(icon('star', 14));
      star.onclick = (event) => {
        event.stopPropagation();
        if (favorites.has(key)) favorites.delete(key); else favorites.add(key);
        writeFavorites(favorites);
        render();
      };
      wrap.append(star);
    }

    if (!note) {
      const index = rows.length;
      option.id = `${id}-option-${index}`;
      option.addEventListener('pointermove', () => highlight(index));
      option.addEventListener('click', () => choose(actual));
      rows.push({ wrap, option, value: actual, selected: chosen, check });
    }
    parent.append(wrap);
  }

  function matchesAll(item, terms) {
    const p = item.provider;
    const text = `${vendorName(item.vendor)} ${p?.id ?? item.providerId} ${item.model} ${modelName(item.model)}`.toLowerCase();
    return terms.every(term => text.includes(term));
  }

  function searchScore(item, words) {
    const model = modelName(item.model).toLowerCase();
    const slug = item.model.toLowerCase();
    const query = words.join(' ');
    if (model === query || slug === query) return 0;
    if (model.startsWith(query) || slug.startsWith(query)) return 1;
    return 2;
  }

  function emptyMessage(searching) {
    if (searching) return 'No models found';
    if (tab === 'favorites') return 'No favorites yet';
    if (tab === 'anthropic') return 'No models found';
    const title = vendorName(tab);
    const configured = allEntries.filter(p => p.vendor === tab);
    if (tab === 'openai' && canConnectChatGPT && !configured.length) {
      return 'Connect your ChatGPT plan from a browser on the Bots host.';
    }
    if (configured.length && configured.every(p => p.status === 'region_restricted')) {
      return `${title} models configured here are blocked by the Europe and US region policy.`;
    }
    if (configured.length && configured.every(p => p.status === 'tool_isolation_unavailable')) {
      return canConnectChatGPT ? 'Connect your ChatGPT plan from a browser on the Bots host.'
        : 'Choose ChatGPT in the chat composer for a text-only turn.';
    }
    if (!configured.length || configured.every(p => p.enabled === false)) return `${title} is not connected in Bots.`;
    if (configured.every(p => Array.isArray(p.presets) && p.presets.length && !p.presets.includes(preset))) {
      return `${title} is not available for this bot’s preset.`;
    }
    return `${title} has no available models for this bot.`;
  }

  function render() {
    rows = [];
    active = -1;
    results.replaceChildren();
    renderRail();
    renderEffort();
    const query = search.value.trim();
    const terms = query.toLowerCase().split(/\s+/).filter(Boolean);
    const searching = terms.length > 0;
    let list;
    if (searching) {
      list = allModels().filter(item => matchesAll(item, terms))
        .sort((a, b) => searchScore(a, terms) - searchScore(b, terms) || (favorites.has(b.key) - favorites.has(a.key)));
    } else if (tab === 'favorites') {
      list = allModels().filter(item => favorites.has(item.key));
    } else {
      list = modelsForVendor(tab);
    }

    if (!searching && allowEmpty && tab !== 'favorites') {
      if (tab === 'anthropic' || tab === 'claude') rowFor({}, results, '', null);
    }
    for (const item of list) rowFor(item, results);
    if (!searching && tab === 'openai' && !list.length && canConnectChatGPT) {
      for (const model of allEntries.find(p => p.id === 'codex')?.models ?? []) {
        rowFor({ providerId: 'codex', model, vendor: 'openai' }, results, 'Connect ChatGPT to use', { providerId: 'codex', model });
      }
    }
    const cur = currentValue();
    if (cur && !list.some(item => sameModel(item, cur)) && !(searching && !matchesAll({ provider: allEntries.find(p => p.id === cur.providerId), providerId: cur.providerId, vendor: vendorOf(cur), model: cur.model }, terms))) {
      const showCurrent = searching || tab === 'favorites' ? favorites.has(favoriteKey(cur)) || searching : tab === vendorOf(cur);
      if (showCurrent) {
        const fitted = allEntries.find(p => p.id === cur.providerId);
        const exists = usable.some(p => p.id === cur.providerId && (p.models ?? []).includes(cur.model));
        const note = exists ? 'Current · unlisted' : fitted ? 'Unavailable' : unavailable;
        rowFor({ providerId: cur.providerId, model: cur.model, vendor: vendorOf(cur), provider: fitted }, results, note, cur);
      }
    }
    const codex = allEntries.find(p => p.id === 'codex');
    connectChatGPT.hidden = searching || tab !== 'openai' || !canConnectChatGPT
      || (codex && codex.login !== 'chatgpt' && codex.status !== 'tool_isolation_unavailable');
    connectChatGPT.textContent = codex?.login === 'chatgpt' ? 'Reconnect ChatGPT' : 'Continue with ChatGPT';
    if (!rows.length) {
      noMatches.textContent = emptyMessage(searching);
      noMatches.hidden = false;
      results.hidden = !results.children.length;
    } else {
      noMatches.hidden = true;
      results.hidden = false;
    }
    const chosen = rows.findIndex(row => row.selected);
    highlight(chosen >= 0 ? chosen : rows.length ? 0 : -1);
    place();
  }

  root.addEventListener('click', () => {
    if (dialog.open) { dialog.close(); return; }
    document.body.append(dialog);
    search.value = '';
    tab = vendorOf(currentValue()) ?? 'anthropic';
    favorites = readFavorites();
    const tabHasFavorite = tab === 'favorites' || modelsForVendor(tab).some(item => favorites.has(item.key));
    if (tab !== 'favorites' && tabHasFavorite) tab = 'favorites';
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

  dialog.addEventListener('click', event => {
    if (event.target !== dialog) return;
    const rect = dialog.getBoundingClientRect();
    if (event.clientX < rect.left || event.clientX > rect.right || event.clientY < rect.top || event.clientY > rect.bottom) dialog.close();
  });
  dialog.addEventListener('close', () => {
    listeners?.abort();
    listeners = null;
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
      return;
    }
    if (event.target === search) {
      if (event.key === 'ArrowDown' || event.key === 'ArrowUp') {
        if (!rows.length) return;
        event.preventDefault();
        const direction = event.key === 'ArrowDown' ? 1 : -1;
        highlight((active + direction + rows.length) % rows.length, true);
      } else if (event.key === 'Enter' && rows[active] && rows[active].value !== null) {
        event.preventDefault();
        choose(rows[active].value);
      } else if (event.key === 'Enter' && rows[active] && rows[active].value === null && allowEmpty) {
        event.preventDefault();
        choose(null);
      } else if (event.key === 'ArrowLeft' && !search.value && !rail.hidden) {
        const pressed = rail.querySelector('button[aria-pressed="true"]') ?? rail.querySelector('button');
        if (pressed) { event.preventDefault(); pressed.focus(); }
      } else if (event.key === 'ArrowRight' && docked && !effortColumn.hidden) {
        event.preventDefault();
        focusEffort('levels');
      }
      return;
    }
    if (rail.contains(event.target) && (event.key === 'ArrowUp' || event.key === 'ArrowDown')) {
      const buttons = [...rail.querySelectorAll('button')];
      const index = buttons.indexOf(document.activeElement);
      if (index >= 0) {
        event.preventDefault();
        const direction = event.key === 'ArrowDown' ? 1 : -1;
        buttons[(index + direction + buttons.length) % buttons.length].focus();
      }
    } else if (rail.contains(event.target) && event.key === 'ArrowRight') {
      event.preventDefault();
      search.focus();
    } else if (effortColumn.contains(event.target)) {
      if (event.key === 'ArrowDown' || event.key === 'ArrowUp') {
        const options = [...effortColumn.querySelectorAll('[data-effort-row]:not(:disabled)')];
        const index = options.indexOf(document.activeElement);
        if (index >= 0) {
          event.preventDefault();
          const direction = event.key === 'ArrowDown' ? 1 : -1;
          options[Math.max(0, Math.min(options.length - 1, index + direction))].focus();
        }
      } else if (event.key === 'ArrowLeft') {
        event.preventDefault();
        search.focus();
      }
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
