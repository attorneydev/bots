// Live server monitor chip: bottom-right, tap toggles the disk/network line. EventSource only while visible.
const fmtBps = n => n >= 1048576 ? `${(n / 1048576).toFixed(1)} MB/s` : `${Math.round(n / 1024)} KB/s`;

const chip = document.createElement('div');
const l1 = document.createElement('div'), l2 = document.createElement('div');
Object.assign(chip.style, {
  position: 'fixed', right: '8px', bottom: 'calc(env(safe-area-inset-bottom, 0px) + 4px)', zIndex: '50',
  font: '11px/1.3 system-ui, sans-serif', padding: '2px 8px', borderRadius: '10px', opacity: '0.75',
  background: 'rgba(30,30,30,.85)', color: '#eee', textAlign: 'right', cursor: 'pointer', display: 'none',
});
l2.style.display = 'none';
chip.append(l1, l2);
chip.addEventListener('click', () => { l2.style.display = l2.style.display === 'none' ? '' : 'none'; });
document.body.append(chip);

let es = null;
const show = d => {
  l1.textContent = `CPU ${Math.round(d.cpu)}% · RAM ${Math.round(d.mem)}%` + (d.tempC == null ? '' : ` · ${Math.round(d.tempC)}°C`);
  l2.textContent = `Disk ${Math.round(d.disk)}% · ↓ ${fmtBps(d.rxBps)} ↑ ${fmtBps(d.txBps)}`;
  chip.style.display = '';
};
const open = () => {
  if (es) return;
  es = new EventSource('/api/monitor');
  es.onmessage = e => { try { show(JSON.parse(e.data)); } catch { /* ignore bad frame */ } };
};
const shut = () => { es?.close(); es = null; };
const sync = () => (document.visibilityState === 'visible' ? open() : shut());
document.addEventListener('visibilitychange', sync);
sync();
