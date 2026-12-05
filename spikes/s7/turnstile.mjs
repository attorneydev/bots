// Turnstile without interaction: load, wait, read the response token length. Real Chrome only (no clicks).
const OUT = '/srv/apps/bots-data/spike/out';
export default async (p, { sleep }) => {
  const res = {};
  for (const [id, url] of [['turnstile-cf', 'https://demo.turnstile.workers.dev/'], ['turnstile-cf-explicit', 'https://demo.turnstile.workers.dev/explicit']]) {
    await p.goto(url, 5000); await sleep(12000);
    res[id] = await p.eval(`JSON.stringify({tokens:[...document.querySelectorAll('[name=cf-turnstile-response]')].map(e=>e.value.length), text:document.body.innerText.replace(/\\s+/g,' ').slice(0,160)})`);
    await p.shot(`${OUT}/s7-${id}.png`); await sleep(6000);
  }
  return res;
};
