// Push notifications screen: menu "Bildirimler".
import { el, api, menu, sheet } from './core.js';

const b64uToBytes = s => Uint8Array.from(atob(s.replace(/-/g, '+').replace(/_/g, '/')), c => c.charCodeAt(0));

async function render(s) {
  const m = s.main;
  const line = (t, cls = 'hint') => el('div', cls, t);
  m.replaceChildren(line('Yükleniyor…'));
  if (!('PushManager' in window) || !('serviceWorker' in navigator)) {
    return m.replaceChildren(line('Önce Ana Ekrana Ekle', 'banner'), line('iPhone\'da bildirimler yalnızca ana ekrana eklenen uygulamada çalışır: Paylaş > Ana Ekrana Ekle.'));
  }
  const reg = await navigator.serviceWorker.ready;
  const sub = await reg.pushManager.getSubscription();
  if (sub) await api('/push/subscribe', sub.toJSON()).catch(() => {}); // idempotent: heals a server that lost it
  const status = Notification.permission === 'denied' ? 'Bildirim izni engellenmiş (tarayıcı ayarlarından açın)'
    : sub ? 'Bildirimler açık' : 'Bildirimler kapalı';
  const err = line('', 'err-text');
  const run = fn => async () => { try { await fn(); await render(s); } catch (e) { err.textContent = e.message; } };
  const actions = el('div', 'actions');
  const btn = (label, cls, fn) => { const b = el('button', cls, label); b.onclick = run(fn); return b; };
  if (!sub) {
    actions.append(btn('Bildirimleri aç', 'pri', async () => {
      if (await Notification.requestPermission() !== 'granted') throw new Error('İzin verilmedi');
      const { key } = await api('/push/key');
      const ps = await reg.pushManager.subscribe({ userVisibleOnly: true, applicationServerKey: b64uToBytes(key) });
      await api('/push/subscribe', ps.toJSON());
    }));
  } else {
    actions.append(
      btn('Test gönder', 'pri', () => api('/push/test', {})),
      btn('Kapat', 'danger', async () => { await api('/push/unsubscribe', { endpoint: sub.endpoint }); await sub.unsubscribe(); }),
    );
  }
  m.replaceChildren(line(status, 'banner'), actions, err);
}

menu('Bildirimler', () => { const s = sheet('push', 'Bildirimler'); s.open(); render(s).catch(e => { s.main.textContent = e.message; }); });
