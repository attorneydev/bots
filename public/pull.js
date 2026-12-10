// Pull to refresh on the home list: a home-screen app has no reload button. Pull down from the top, release past the mark.
const MARK = 70, MAX = 110;
const tip = document.createElement('div');
tip.className = 'pull'; tip.setAttribute('aria-hidden', 'true');
document.body.append(tip);

let y0 = null, dy = 0;
const reset = () => { y0 = null; dy = 0; tip.style.transform = ''; tip.classList.remove('ready', 'on'); };
addEventListener('touchstart', e => {
  // only at the very top of the home screen, with no panel open
  if (scrollY > 0 || document.querySelector('.sheet.open') || e.touches.length !== 1) return;
  y0 = e.touches[0].clientY;
}, { passive: true });
addEventListener('touchmove', e => {
  if (y0 == null) return;
  dy = Math.min(MAX, Math.max(0, e.touches[0].clientY - y0) * 0.6);
  tip.classList.toggle('on', dy > 8);
  tip.classList.toggle('ready', dy >= MARK);
  tip.style.transform = `translate(-50%, ${dy}px) rotate(${dy * 4}deg)`;
}, { passive: true });
addEventListener('touchend', () => {
  if (y0 != null && dy >= MARK) { tip.classList.add('spin'); location.reload(); return; }
  reset();
}, { passive: true });
addEventListener('touchcancel', reset, { passive: true });

// the list is hidden behind an open sheet on phones (app.css); come back to the same place in it
let listY = 0;
addEventListener('scroll', () => { if (!document.querySelector('.sheet.open')) listY = scrollY; }, { passive: true });
new ResizeObserver(([e]) => { if (e.contentRect.height && listY && scrollY !== listY) scrollTo(0, listY); }).observe(document.getElementById('list'));
