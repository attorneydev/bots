// Real-site checks, guest only, >=5 s between page loads. WHICH=amazon|google|vendors (ONLY=id,id filters vendors).
// Only Input.dispatch* clicks/typing; page DOM is never modified; no page-side fetch. Vendor list lives in sites.json.
import { readFileSync as rd } from 'node:fs';
const OUT = '/srv/apps/bots-data/spike/out';
export default async (p, { sleep }) => {
  const which = process.env.WHICH || 'amazon';
  const res = {};
  const state = async () => ({ url: await p.eval('location.href'), title: await p.eval('document.title') });
  const challenge = () => p.eval(`/captcha|robot|unusual traffic|ongebruikelijk verkeer|verify you are human|access denied|blocked/i.test(document.body.innerText.slice(0,3000)+' '+document.title)`);
  const consent = async (re) => { try { await p.clickText(re); await sleep(3000); return true; } catch { return false; } };
  if (which === 'amazon') {
    await p.goto('https://www.amazon.nl/', 6000); await sleep(5000);
    await consent('/accepteer|accept/i');
    res.home = { ...(await state()), challenge: await challenge() }; await p.shot(`${OUT}/s7-amazon-home.png`);
    await p.click('#twotabsearchtextbox'); await sleep(600); await p.type('usb-c kabel'); await sleep(900); await p.enter(); await sleep(7000);
    res.search = { ...(await state()), challenge: await challenge(), results: await p.eval(`document.querySelectorAll('[data-component-type=s-search-result]').length`) };
    await p.shot(`${OUT}/s7-amazon-search.png`); await p.scroll(500); await sleep(3000);
    await p.clickBy(`[...document.querySelectorAll('[data-component-type=s-search-result] a[href*="/dp/"]')].filter(a=>!/sspa|sponsored/.test(a.href)&&a.getBoundingClientRect().width>40)[2]`); await sleep(8000);
    res.product = { ...(await state()), challenge: await challenge() }; await p.shot(`${OUT}/s7-amazon-product.png`);
    try { await p.click('#add-to-cart-button'); await sleep(7000); } catch (e) { res.addError = String(e).slice(0, 120); }
    await p.goto('https://www.amazon.nl/gp/cart/view.html', 6000); await sleep(4000);
    res.cart = { ...(await state()), challenge: await challenge(), count: await p.eval(`(document.querySelector('#nav-cart-count')||{}).innerText`), subtotal: await p.eval(`(document.querySelector('#sc-subtotal-label-activecart')||{}).innerText`) };
    await p.shot(`${OUT}/s7-amazon-cart.png`);
  } else if (which === 'google') {
    await p.goto('https://www.google.com/', 5000); await sleep(4000);
    await consent('/accepteer alles|accept all|alles accepteren/i');
    await p.click('textarea[name=q],input[name=q]'); await sleep(700); await p.type('usb-c kabel 2m'); await sleep(900); await p.enter(); await sleep(7000);
    res.search = { ...(await state()), challenge: await challenge(), results: await p.eval(`document.querySelectorAll('#search a h3').length`), sorry: /\/sorry\//.test(await p.eval('location.href')) };
    await p.shot(`${OUT}/s7-google-search.png`);
  } else {
    const sites = JSON.parse(rd('/opt/bots/spike/s7/sites.json', 'utf8')).vendors.filter((s) => !process.env.ONLY || process.env.ONLY.split(',').includes(s.id));
    for (const s of sites) {
      const r = {};
      try {
        await p.goto(s.url, 6000); await sleep(s.wait ?? 8000);
        if (s.consent) r.consentClicked = await consent(s.consent);
        r.state = await state(); r.challenge = await challenge();
        if (s.count) r.itemsBefore = await p.eval(s.count);
        if (s.scroll) { await p.scroll(900); await sleep(4000); await p.scroll(900); await sleep(3000); r.itemsAfterScroll = await p.eval(s.count); }
        if (s.search) { await p.click(s.search.sel).catch(async () => { await p.clickText('/zoek|search/i', 'button,a'); await sleep(1500); await p.click(s.search.sel); });
          await sleep(800); await p.type(s.search.text); await sleep(900); await p.enter(); await sleep(9000); r.search = { ...(await state()), challenge: await challenge(), items: await p.eval(s.count) };
          await p.shot(`${OUT}/s7-${s.id}-search.png`); await sleep(5000); }
        if (s.open) { await p.clickBy(s.open); await sleep(9000); r.product = { ...(await state()), challenge: await challenge() }; }
        // cookie state only (no fetch): vendor cookies; for Akamai _abck report length + the ~N~ validity marker (~0~ accepted, ~-1~ not yet)
        const ck = (await p.cookies()).filter((k) => /datadome|_abck|bm_sz|_px|ak_bmsc/i.test(k.name));
        r.cookies = ck.map((k) => k.domain + ':' + k.name + (k.name === '_abck' ? ` len=${k.value.length} marker=${(k.value.match(/~(-?\d)~/) || [])[1]}` : ` len=${k.value.length}`)).slice(0, 8);
        r.text = await p.eval('document.body.innerText.replace(/\\s+/g," ").slice(0,220)');
        r.iframes = await p.eval(`[...document.querySelectorAll('iframe')].map(f=>f.src.slice(0,60)).filter(Boolean).slice(0,4)`);
        await p.shot(`${OUT}/s7-${s.id}.png`);
      } catch (e) { r.error = String(e).slice(0, 200); }
      res[s.id] = r; await sleep(6000);
    }
  }
  return res;
};
