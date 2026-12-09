// Push notifications screen: menu "Notifications".
import { el, api, menu, sheet, icon } from './core.js';

const b64uToBytes = s => Uint8Array.from(atob(s.replace(/-/g, '+').replace(/_/g, '/')), c => c.charCodeAt(0));
const WHEN = ['When a bot sends you a message', 'When a run fails and stops midway', 'When the usage limit is reached', 'When the night job finishes'];

function hero(on, title, sub) {
  const h = el('section', 'phero'), ring = el('div', on ? 'ring on' : 'ring');
  ring.append(icon('bell', 26));
  h.append(ring, el('div', 'ptitle', title), el('div', 'psub', sub));
  return h;
}

function whenList() {
  const box = el('section', 'pwhen');
  const g = el('div', 'group');
  for (const t of WHEN) { const r = el('div', 'grow'); r.append(el('span', 'bullet'), t); g.append(r); }
  box.append(el('div', 'cap', 'When you get notified'), g);
  return box;
}

async function render(s) {
  const m = s.main;
  m.replaceChildren(el('div', 'hint', 'Loading…'));
  const note = el('p', 'pnote', 'On iPhone, notifications only work in an app added to the Home Screen.');
  if (!('PushManager' in window) || !('serviceWorker' in navigator)) {
    return m.replaceChildren(hero(false, 'Add to Home Screen first', 'Add the app with Share › Add to Home Screen, then open it from there.'), whenList(), note);
  }
  const reg = await navigator.serviceWorker.ready;
  const sub = await reg.pushManager.getSubscription();
  if (sub) await api('/push/subscribe', sub.toJSON()).catch(() => {}); // idempotent: heals a server that lost it
  const denied = Notification.permission === 'denied';
  const err = el('div', 'err-text');
  const run = fn => async () => { err.textContent = ''; try { await fn(); await render(s); } catch (e) { err.textContent = e.message; await render(s).catch(() => {}); m.append(err); } };

  const group = el('div', 'group');
  const row = el('label', 'grow toggle-row');
  const sw = el('span', 'sw'), box = el('input'), knob = el('span');
  box.type = 'checkbox'; box.checked = !!sub; box.disabled = denied; box.setAttribute('aria-label', 'Notifications on this device');
  sw.append(box, knob); row.append(el('span', null, 'Notifications on this device'), sw);
  box.onchange = run(async () => {
    if (box.checked) {
      if (await Notification.requestPermission() !== 'granted') throw new Error('Permission not granted');
      const { key } = await api('/push/key');
      const ps = await reg.pushManager.subscribe({ userVisibleOnly: true, applicationServerKey: b64uToBytes(key) });
      await api('/push/subscribe', ps.toJSON());
    } else { await api('/push/unsubscribe', { endpoint: sub.endpoint }); await sub.unsubscribe(); }
  });
  group.append(row);
  if (sub) {
    const test = el('button', 'grow link-row'); test.append(el('span', null, 'Send test notification'), icon('chev', 18));
    test.onclick = async () => {
      err.textContent = ''; test.disabled = true;
      try { await api('/push/test', {}); test.firstChild.textContent = 'Sent'; } catch (e) { err.textContent = e.message; }
      setTimeout(() => { test.firstChild.textContent = 'Send test notification'; test.disabled = false; }, 2000);
    };
    group.append(test);
  }
  const head = denied ? hero(false, 'Permission blocked', 'Allow this app in Settings › Notifications.')
    : sub ? hero(true, 'Notifications on', 'This device receives notifications from bots.')
      : hero(false, 'Notifications off', 'Turn on to get bot messages and errors on this device.');
  m.replaceChildren(head, group, err, whenList(), note);
}

menu('Notifications', () => { const s = sheet('push', 'Notifications'); s.open(); render(s).catch(e => { s.main.textContent = e.message; }); });
