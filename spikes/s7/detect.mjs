import { readFileSync as rd } from 'node:fs';
const OUT = '/srv/apps/bots-data/spike/out';
// GROUP selects a list in sites.json; ONLY=id,id filters.
export default async (p, { sleep }) => {
  const sites = JSON.parse(rd('/opt/bots/spike/s7/sites.json', 'utf8'))[process.env.GROUP || 'detect'];
  const res = [];
  for (const s of sites) {
    if (process.env.ONLY && !process.env.ONLY.split(',').includes(s.id)) continue;
    const r = { id: s.id };
    try {
      await p.goto(s.url, s.wait ?? 5000); await sleep(s.wait ?? 5000);
      r.title = await p.eval('document.title'); r.url = await p.eval('location.href');
      r.text = await p.eval(s.extract || 'document.body.innerText.slice(0,500)');
      await p.shot(`${OUT}/s7-${s.id}.png`);
    } catch (e) { r.error = String(e).slice(0, 200); }
    res.push(r); await sleep(6000);
  }
  return res;
};
