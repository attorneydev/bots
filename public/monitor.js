// Live server monitor chip in the home header (#mon); tap toggles the disk/network line. EventSource only while visible.
const fmtBps = n => n >= 1048576 ? `${(n / 1048576).toFixed(1)} MB/s` : `${Math.round(n / 1024)} KB/s`;
const STALE_MS = 12000; // two missed 5 s frames

const chip = document.createElement('div'), l1 = document.createElement('div'), l2 = document.createElement('div');
chip.className = 'mon'; l1.className = 'l1'; l2.className = 'l2'; chip.hidden = true; l2.hidden = true;
const part = (label, lead) => {
  const s = document.createElement('span'), b = document.createElement('b');
  if (lead) { const d = document.createElement('i'); d.className = 'dot'; s.append(d); }
  s.append(label, b); l1.append(s);
  return [s, b];
};
const [, cpuV] = part('CPU ', true), [ramS, ramV] = part(''), [degS, degV] = part('');
ramS.title = 'RAM used';
chip.append(l1, l2);
chip.setAttribute('role', 'button');
chip.setAttribute('aria-expanded', 'false');
chip.tabIndex = 0;
const toggle = () => {
  l2.hidden = !l2.hidden;
  chip.setAttribute('aria-expanded', String(!l2.hidden));
};
chip.addEventListener('click', toggle);
chip.addEventListener('keydown', e => { if (e.key === 'Enter' || e.key === ' ') { e.preventDefault(); toggle(); } });
document.getElementById('mon').append(chip);

let es = null, reopen = null, stale = null;
// Lost or late frames dim the last numbers instead of hiding the chip, so it does not blink away on a network hiccup.
const dim = () => chip.classList.add('stale');
const show = d => {
  cpuV.textContent = `${Math.round(d.cpu)}%`; ramV.textContent = `${d.memGB.toFixed(1)} GB`;
  degS.hidden = d.tempC == null; degV.textContent = d.tempC == null ? '' : `${Math.round(d.tempC)}°`;
  l2.textContent = `Disk ${Math.round(d.disk)}% · ↓ ${fmtBps(d.rxBps)} ↑ ${fmtBps(d.txBps)}`;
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
