// Live server monitor chip in the home header (#mon); tap opens every reading. EventSource only while visible.
const fmtBps = n => n >= 1048576 ? `${(n / 1048576).toFixed(1)} MB/s` : `${Math.round(n / 1024)} KB/s`;
const STALE_MS = 12000; // two missed 5 s frames

const mk = (tag, cls, text) => { const e = document.createElement(tag); if (cls) e.className = cls; if (text) e.textContent = text; return e; };
const chip = mk('div', 'mon'), l1 = mk('div', 'l1'), l2 = mk('div', 'l2');
chip.hidden = true; l2.hidden = true;
// compact line: CPU, RAM, temperature
const part = (label, lead) => {
  const s = mk('span'), b = mk('b');
  if (lead) s.append(mk('i', 'dot'));
  if (label) s.append(mk('em', null, label));
  s.append(b); l1.append(s);
  return [s, b];
};
const [, cpuV] = part('CPU', true), [, ramV] = part('RAM'), [degS, degV] = part('');
// tap: every reading, label / value rows
const row = label => { const v = mk('b'); l2.append(mk('span', null, label), v); return v; };
const dCpu = row('CPU'), dRam = row('RAM'), dTemp = row('Temp'), dDisk = row('Disk'), dDown = row('Down'), dUp = row('Up');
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
  const temp = d.tempC == null ? '—' : `${Math.round(d.tempC)} °C`;
  cpuV.textContent = dCpu.textContent = `${Math.round(d.cpu)}%`;
  ramV.textContent = `${d.memGB.toFixed(1)} GB`;
  dRam.textContent = `${d.memGB.toFixed(1)} / ${d.memTotalGB.toFixed(1)} GB · ${Math.round(d.mem)}%`;
  degS.hidden = d.tempC == null; degV.textContent = d.tempC == null ? '' : `${Math.round(d.tempC)}°`; dTemp.textContent = temp;
  dDisk.textContent = `${Math.round(d.disk)}%`; dDown.textContent = fmtBps(d.rxBps); dUp.textContent = fmtBps(d.txBps);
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
