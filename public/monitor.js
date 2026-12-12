// Live server monitor chip in the home header (#mon): CPU, RAM, temp and disk in one row, centered with the title and gear. EventSource only while visible.
const STALE_MS = 3500; // three missed 1 s frames

const mk = (tag, cls, text) => { const e = document.createElement(tag); if (cls) e.className = cls; if (text) e.textContent = text; return e; };
const chip = mk('div', 'mon');
chip.hidden = true;
const part = label => {
  const s = mk('span'), b = mk('b');
  if (label) s.append(mk('em', null, label));
  s.append(b); chip.append(s);
  return [s, b];
};
// one row; the temp cell stays (shows an em dash) so nothing shifts
const [, cpuV] = part('CPU'), [, ramV] = part('RAM'), [, degV] = part(''), [, diskV] = part('Disk');
document.getElementById('mon').append(chip);

let es = null, reopen = null, stale = null;
// Lost or late frames dim the last numbers instead of hiding the chip, so it does not blink away on a network hiccup.
const dim = () => chip.classList.add('stale');
const show = d => {
  cpuV.textContent = `${Math.round(d.cpu)}%`;
  ramV.textContent = `${d.memGB.toFixed(1)}/${Math.round(d.memTotalGB)}G`;
  degV.textContent = d.tempC == null ? '—' : `${Math.round(d.tempC)}°C`; // keep the cell so the row does not shift
  diskV.textContent = `${Math.round(d.disk)}%`;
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
