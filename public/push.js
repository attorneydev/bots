// Push notifications screen: menu "Bildirimler".
import { el, api, menu, sheet, icon } from './core.js';

const b64uToBytes = s => Uint8Array.from(atob(s.replace(/-/g, '+').replace(/_/g, '/')), c => c.charCodeAt(0));
const WHEN = ['Bir bot sana mesaj gönderdiğinde', 'Bir çalışma hata verip yarıda kaldığında', 'Kullanım limiti dolduğunda', 'Gece işi bittiğinde'];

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
  box.append(el('div', 'cap', 'Ne zaman bildirim gelir'), g);
  return box;
}

async function render(s) {
  const m = s.main;
  m.replaceChildren(el('div', 'hint', 'Yükleniyor…'));
  const note = el('p', 'pnote', 'iPhone\'da bildirimler yalnız ana ekrana eklenen uygulamada çalışır.');
  if (!('PushManager' in window) || !('serviceWorker' in navigator)) {
    return m.replaceChildren(hero(false, 'Önce ana ekrana ekle', 'Paylaş › Ana Ekrana Ekle ile uygulamayı ekle, sonra buradan aç.'), whenList(), note);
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
  box.type = 'checkbox'; box.checked = !!sub; box.disabled = denied; box.setAttribute('aria-label', 'Bu cihazda bildirimler');
  sw.append(box, knob); row.append(el('span', null, 'Bu cihazda bildirimler'), sw);
  box.onchange = run(async () => {
    if (box.checked) {
      if (await Notification.requestPermission() !== 'granted') throw new Error('İzin verilmedi');
      const { key } = await api('/push/key');
      const ps = await reg.pushManager.subscribe({ userVisibleOnly: true, applicationServerKey: b64uToBytes(key) });
      await api('/push/subscribe', ps.toJSON());
    } else { await api('/push/unsubscribe', { endpoint: sub.endpoint }); await sub.unsubscribe(); }
  });
  group.append(row);
  if (sub) {
    const test = el('button', 'grow link-row'); test.append(el('span', null, 'Test bildirimi gönder'), icon('chev', 18));
    test.onclick = async () => {
      err.textContent = ''; test.disabled = true;
      try { await api('/push/test', {}); test.firstChild.textContent = 'Gönderildi'; } catch (e) { err.textContent = e.message; }
      setTimeout(() => { test.firstChild.textContent = 'Test bildirimi gönder'; test.disabled = false; }, 2000);
    };
    group.append(test);
  }
  const head = denied ? hero(false, 'İzin engellendi', 'Ayarlar › Bildirimler bölümünden bu uygulamaya izin ver.')
    : sub ? hero(true, 'Bildirimler açık', 'Bu cihaz botlardan bildirim alıyor.')
      : hero(false, 'Bildirimler kapalı', 'Açınca botların mesajları ve hatalar bu cihaza gelir.');
  m.replaceChildren(head, group, err, whenList(), note);
}

menu('Bildirimler', () => { const s = sheet('push', 'Bildirimler'); s.open(); render(s).catch(e => { s.main.textContent = e.message; }); });
