// Live server monitor chip in the home header (#mon): every reading on two lines. EventSource only while visible.
const fmtBps = n => n >= 1048576 ? `${(n / 1048576).toFixed(1)} MB/s` : `${Math.round(n / 1024)} KB/s`;
const STALE_MS = 12000; // two missed 5 s frames

const mk = (tag, cls, text) => { const e = document.createElement(tag); if (cls) e.className = cls; if (text) e.textContent = text; return e; };
const chip = mk('div', 'mon'), l1 = mk('div', 'l1'), l2 = mk('div', 'l2');
chip.hidden = true;
const part = (line, label, lead) => {
  const s = mk('span'), b = mk('b');
  if (lead) s.append(mk('i', 'dot'));
  if (label) s.append(mk('em', null, label));
  s.append(b); line.append(s);
  return [s, b];
};
// two always-visible lines: CPU, RAM used/total; temperature, disk, network
const [, cpuV] = part(l1, 'CPU', true), [, ramV] = part(l1, 'RAM');
const [degS, degV] = part(l2, ''), [, diskV] = part(l2, 'Disk'), [, downV] = part(l2, '↓'), [, upV] = part(l2, '↑');
chip.append(l1, l2);
document.getElementById('mon').append(chip);

let es = null, reopen = null, stale = null;
// Lost or late frames dim the last numbers instead of hiding the chip, so it does not blink away on a network hiccup.
const dim = () => chip.classList.add('stale');
const show = d => {
  cpuV.textContent = `${Math.round(d.cpu)}%`;
  ramV.textContent = `${d.memGB.toFixed(1)}/${Math.round(d.memTotalGB)} GB`;
  degS.hidden = d.tempC == null; degV.textContent = d.tempC == null ? '' : `${Math.round(d.tempC)} °C`;
  diskV.textContent = `${Math.round(d.disk)}%`; downV.textContent = fmtBps(d.rxBps); upV.textContent = fmtBps(d.txBps);
  chip.hidden = false; chip.classList.remove('stale');
  clearTimeout(stale);
  stale = setTimeout(dim, STALE_MS); // numbers older than this are not shown as live
};
const shut = () => { es?.close(); es = null; clearTimeout(reopen); clearTimeout(stale); dim(); };
const open = () => {
  if (es) return;
  es = new EventSource('/api/monitor');
  es.onmessage = e => { try { show(JSON.parse(e.data)); } catch { /* ignore bad frame */ } };
  es.onerror = () => {
    dim();
    // A non-200 answer closes the EventSource for good: reopen it ourselves.
    if (es?.readyState === EventSource.CLOSED) {
      es.close(); es = null;
      clearTimeout(reopen);
      reopen = setTimeout(sync, 5000);
    }
  };
};
function sync() { if (document.visibilityState === 'visible') open(); else shut(); }
document.addEventListener('visibilitychange', sync);
sync();
