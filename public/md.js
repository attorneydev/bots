// Minimal markdown -> HTML. Bot output is untrusted: everything is escaped first, tags are only ever added by us.
const esc = s => s.replace(/&/g, '&amp;').replace(/</g, '&lt;').replace(/>/g, '&gt;').replace(/"/g, '&quot;').replace(/'/g, '&#39;');

function inline(s) {
  const set = [];
  const stash = h => `\0${set.push(h) - 1}\0`;
  const fmt = t => t.replace(/\*\*([^*\n]+)\*\*/g, '<strong>$1</strong>').replace(/\*([^*\n]+)\*/g, '<em>$1</em>');
  s = s.replace(/`([^`\n]+)`/g, (_, c) => stash(`<code>${c}</code>`));
  s = s.replace(/\[([^\]\n]+)\]\(([^)\s]+)\)/g, (m, t, u) =>
    /^https?:\/\//i.test(u) ? stash(`<a href="${u}" target="_blank" rel="noopener noreferrer">${fmt(t)}</a>`) : t);
  s = fmt(s);
  const back = x => x.replace(/\0(\d+)\0/g, (_, i) => set[i]);
  return back(back(s)); // twice: code spans inside link text
}

const cells = l => l.trim().replace(/^\||\|$/g, '').split('|').map(c => c.trim());

export function renderMarkdown(text) {
  const lines = esc(String(text ?? '').replace(/\0/g, '')).split('\n');
  const out = [];
  let para = [];
  const flush = () => { if (para.length) out.push(`<p>${inline(para.join('<br>'))}</p>`); para = []; };
  for (let i = 0; i < lines.length; i++) {
    const l = lines[i];
    let m;
    if (/^```/.test(l)) {
      const code = [];
      for (i++; i < lines.length && !/^```/.test(lines[i]); i++) code.push(lines[i]);
      flush(); out.push(`<pre><code>${code.join('\n')}</code></pre>`);
    } else if ((m = /^(#{1,3})\s+(.*)$/.exec(l))) {
      flush(); out.push(`<h${m[1].length}>${inline(m[2])}</h${m[1].length}>`);
    } else if (/^\s*([-*]|\d+\.)\s+/.test(l)) {
      flush();
      const tag = /^\s*\d/.test(l) ? 'ol' : 'ul', items = [];
      for (; i < lines.length && (m = /^\s*(?:[-*]|\d+\.)\s+(.*)$/.exec(lines[i])); i++) items.push(`<li>${inline(m[1])}</li>`);
      i--; out.push(`<${tag}>${items.join('')}</${tag}>`);
    } else if (l.includes('|') && /^\s*\|?\s*:?-{2,}:?\s*(\|\s*:?-{2,}:?\s*)*\|?\s*$/.test(lines[i + 1] ?? '') && lines[i + 1].includes('|')) {
      flush();
      const head = cells(l), rows = [];
      for (i += 2; i < lines.length && lines[i].includes('|'); i++) rows.push(cells(lines[i]));
      i--;
      out.push(`<table><thead><tr>${head.map(c => `<th>${inline(c)}</th>`).join('')}</tr></thead><tbody>${
        rows.map(r => `<tr>${r.map(c => `<td>${inline(c)}</td>`).join('')}</tr>`).join('')}</tbody></table>`);
    } else if (!l.trim()) flush();
    else para.push(l);
  }
  flush();
  return out.join('');
}
