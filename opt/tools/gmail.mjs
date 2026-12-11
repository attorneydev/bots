#!/usr/bin/env node
// Gmail read/organize tool over IMAP (imap.gmail.com:993, app password). No dependencies.
// Env: GMAIL_USER (not a secret), GMAIL_PASSWORD (secret). Neither is ever printed. Never expunges, never deletes for good.
// GMAIL_IMAP_TEST=host:port switches to plain TCP for the tests only; the production unit never sets it.
import fs from 'node:fs';
import net from 'node:net';
import tls from 'node:tls';
import { fileURLToPath } from 'node:url';

const SOCKET_TIMEOUT = 30_000;
const ACTIONS = ['trash', 'archive', 'important', 'read'];
const q = s => `"${s.replace(/[\\"]/g, '\\$&')}"`;

export function parseArgs(argv) {
  const [cmd, ...rest] = argv;
  const opts = {};
  for (let i = 0; i < rest.length; i += 2) {
    if (!rest[i]?.startsWith('--') || rest[i + 1] === undefined) throw new Error(`bad argument: ${rest[i]}`);
    opts[rest[i].slice(2)] = rest[i + 1];
  }
  return { cmd, opts };
}

export function parseUids(text) {
  const parts = String(text).split(/[\s,]+/).filter(Boolean);
  if (!parts.every(p => /^[0-9]{1,10}$/.test(p))) throw new Error('uids must be digits only');
  const uids = [...new Set(parts.map(Number))];
  if (uids.length < 1 || uids.length > 300) throw new Error('give 1-300 uids on stdin');
  return uids;
}

export function validate(cmd, opts, stdin = '') {
  const allowed = cmd === 'list' ? ['max', 'unread-only'] : ACTIONS.includes(cmd) ? [] : null;
  if (!allowed) throw new Error('usage: gmail.mjs list|trash|archive|important|read ...');
  for (const k of Object.keys(opts)) if (!allowed.includes(k)) throw new Error(`unknown option --${k}`);
  if (cmd === 'list') {
    if (!/^[0-9]{1,3}$/.test(opts.max ?? '') || +opts.max < 1 || +opts.max > 100) throw new Error('bad --max (1-100)');
    if (!['yes', 'no'].includes(opts['unread-only'] ?? 'no')) throw new Error('bad --unread-only');
    return { max: +opts.max, unreadOnly: opts['unread-only'] === 'yes' };
  }
  return { uids: parseUids(stdin) };
}

// ---- decoding ----
function bytesFromQp(str, header) {
  const s = header ? str : str.replace(/=\r?\n/g, '');
  const out = [];
  for (let i = 0; i < s.length; i++) {
    const c = s[i];
    if (c === '=' && /^[0-9A-Fa-f]{2}$/.test(s.slice(i + 1, i + 3))) { out.push(parseInt(s.slice(i + 1, i + 3), 16)); i += 2; }
    else out.push(header && c === '_' ? 0x20 : s.charCodeAt(i) & 255);
  }
  return Buffer.from(out);
}

export function decodeCharset(buf, cs = 'utf-8') {
  try { return new TextDecoder(String(cs).trim().toLowerCase() || 'utf-8').decode(buf); } catch { return buf.toString('utf8'); } // unknown charset: lossy utf-8
}

export const decodeWords = s => String(s)
  .replace(/(\?=)\s+(?==\?)/g, '$1')
  .replace(/=\?([^?\s]+)\?([BbQq])\?([^?\s]*)\?=/g, (_, cs, enc, t) => decodeCharset(/^b$/i.test(enc) ? Buffer.from(t, 'base64') : bytesFromQp(t, true), cs.replace(/\*.*$/, '')));

export function parseHeaders(raw) {
  const h = {};
  for (const line of String(raw).replace(/\r?\n[ \t]+/g, ' ').split(/\r?\n/)) {
    const m = /^([A-Za-z-]+):\s*(.*)$/.exec(line);
    if (m && !(m[1].toLowerCase() in h)) h[m[1].toLowerCase()] = decodeWords(m[2].trim());
  }
  return h;
}

export function stripHtml(html) {
  return html.replace(/<(script|style|head)[\s\S]*?<\/\1>/gi, ' ').replace(/<[^>]*>/g, ' ')
    .replace(/&nbsp;/gi, ' ').replace(/&lt;/gi, '<').replace(/&gt;/gi, '>').replace(/&quot;/gi, '"').replace(/&#39;|&apos;/gi, "'")
    .replace(/&#(\d+);/g, (_, n) => String.fromCodePoint(Math.min(+n, 0x10FFFF))).replace(/&amp;/gi, '&');
}

export function bodyText(raw, { enc = '7bit', charset = 'utf-8', html = false } = {}) {
  const s = Buffer.isBuffer(raw) ? raw.toString('latin1') : String(raw);
  const e = String(enc).toLowerCase();
  const bytes = e === 'base64' ? Buffer.from(s.replace(/[^A-Za-z0-9+/=]/g, ''), 'base64') : e === 'quoted-printable' ? bytesFromQp(s, false) : Buffer.from(s, 'latin1');
  const t = decodeCharset(bytes, charset);
  return (html ? stripHtml(t) : t).replace(/\s+/g, ' ').trim();
}

// ---- IMAP response parsing ----
// Splits one logical response (a line plus its {n} literals) off the buffer: literals become \0<i>\0 in the text.
export function extract(buf) {
  let pos = 0, text = '';
  const lits = [];
  for (;;) {
    const idx = buf.indexOf('\r\n', pos);
    if (idx < 0) return null;
    const line = buf.toString('utf8', pos, idx);
    const m = /\{(\d+)\}$/.exec(line);
    if (!m) return { resp: { text: text + line, lits }, rest: buf.subarray(idx + 2) };
    const start = idx + 2, n = +m[1];
    if (buf.length < start + n) return null;
    text += `${line.slice(0, m.index)}\0${lits.length}\0`;
    lits.push(buf.subarray(start, start + n));
    pos = start + n;
  }
}

// Atoms and quoted strings become strings, literals Buffers, (...) arrays; `[...]` stays inside an atom (BODY[HEADER.FIELDS (A B)]).
export function tokenize(text, lits = []) {
  let i = 0;
  const n = text.length;
  const skip = () => { while (i < n && text[i] === ' ') i++; };
  const val = () => {
    skip();
    const c = text[i];
    if (c === '(') {
      i++;
      const arr = [];
      for (;;) { skip(); if (i >= n) throw new Error('bad response'); if (text[i] === ')') { i++; return arr; } arr.push(val()); }
    }
    if (c === '"') {
      i++;
      let s = '';
      while (i < n && text[i] !== '"') { if (text[i] === '\\') i++; s += text[i++]; }
      if (i >= n) throw new Error('bad response');
      i++;
      return s;
    }
    if (c === '\0') { const j = text.indexOf('\0', i + 1); const b = lits[+text.slice(i + 1, j)]; i = j + 1; return b; }
    let j = i;
    while (j < n && !' ()"\0'.includes(text[j])) {
      if (text[j] === '[') { j = text.indexOf(']', j) + 1; if (j === 0) throw new Error('bad response'); } else j++;
    }
    if (j === i) throw new Error('bad response');
    const s = text.slice(i, j);
    i = j;
    return s;
  };
  const items = [];
  for (skip(); i < n; skip()) items.push(val());
  return items;
}

const asBuf = v => (Buffer.isBuffer(v) ? v : Buffer.from(String(v ?? ''), 'latin1'));

// text/plain (else text/html) leaf of a BODYSTRUCTURE with its part number, transfer encoding and charset
export function pickPart(bs) {
  const leaves = [];
  const walk = (node, prefix) => {
    if (!Array.isArray(node)) return;
    if (Array.isArray(node[0])) { node.filter(Array.isArray).forEach((c, i) => walk(c, prefix ? `${prefix}.${i + 1}` : `${i + 1}`)); return; }
    const type = String(node[0]).toLowerCase(), sub = String(node[1]).toLowerCase();
    if (type !== 'text') return;
    const params = Array.isArray(node[2]) ? node[2] : [];
    const ci = params.findIndex((p, i) => i % 2 === 0 && String(p).toLowerCase() === 'charset');
    leaves.push({ path: prefix || '1', html: sub === 'html', plain: sub === 'plain', enc: String(node[5] ?? '7bit'), charset: ci >= 0 ? String(params[ci + 1]) : 'utf-8' });
  };
  walk(bs, '');
  return leaves.find(l => l.plain) ?? leaves.find(l => l.html) ?? null;
}

// ---- IMAP client ----
class Imap {
  constructor(sock) {
    this.sock = sock; this.buf = Buffer.alloc(0); this.tag = 0; this.err = null; this.wake = null;
    const poke = () => { const w = this.wake; this.wake = null; w?.(); };
    sock.on('data', d => { this.buf = Buffer.concat([this.buf, d]); poke(); });
    sock.on('error', e => { this.err ??= e; poke(); });
    sock.on('close', () => { this.err ??= new Error('connection closed'); poke(); });
    sock.setTimeout(SOCKET_TIMEOUT, () => { this.err ??= new Error('socket timeout'); sock.destroy(); poke(); });
  }
  async read() {
    for (;;) {
      const r = extract(this.buf);
      if (r) { this.buf = r.rest; return r.resp; }
      if (this.err) throw this.err;
      await new Promise(res => { this.wake = res; });
    }
  }
  // Runs one command; returns the untagged responses (tokenized). NO/BAD throws.
  async cmd(text) {
    const tag = `A${++this.tag}`;
    this.sock.write(`${tag} ${text}\r\n`);
    const untagged = [];
    for (;;) {
      const r = await this.read();
      if (r.text.startsWith(`${tag} `)) {
        const m = /^\S+ (OK|NO|BAD)\b ?(.*)$/s.exec(r.text);
        if (m?.[1] !== 'OK') throw new Error(`IMAP ${m?.[1] ?? 'error'}: ${m?.[2] ?? ''}`);
        return untagged;
      }
      if (/^\* (OK|NO|BAD|BYE|PREAUTH|CAPABILITY) /i.test(r.text)) continue;
      try { untagged.push(tokenize(r.text, r.lits)); } catch { /* ignore a response we do not use */ }
    }
  }
}

function connect(env) {
  return new Promise((resolve, reject) => {
    const t = env.GMAIL_IMAP_TEST;
    let sock;
    if (t) { const [host, port] = t.split(':'); sock = net.connect({ host, port: +port }); }
    else sock = tls.connect({ host: 'imap.gmail.com', port: 993, servername: 'imap.gmail.com' });
    sock.once(t ? 'connect' : 'secureConnect', () => { sock.removeListener('error', reject); resolve(sock); });
    sock.once('error', reject);
    sock.setTimeout(SOCKET_TIMEOUT, () => { sock.destroy(new Error('connect timeout')); });
  });
}

async function open(env, mailbox, readOnly) {
  const imap = new Imap(await connect(env));
  await imap.read(); // greeting
  await imap.cmd(`LOGIN ${q(env.GMAIL_USER)} ${q(env.GMAIL_PASSWORD)}`);
  const sel = await imap.cmd(`${readOnly ? 'EXAMINE' : 'SELECT'} ${q(mailbox)}`);
  const exists = sel.find(t => t[2] === 'EXISTS');
  imap.exists = exists ? +exists[1] : 0;
  return imap;
}

const searchUids = async (imap, crit) => (await imap.cmd(`UID SEARCH ${crit}`)).filter(t => t[1] === 'SEARCH').flatMap(t => t.slice(2).map(Number)).filter(Number.isInteger);

async function fetchItems(imap, set, items) {
  const out = new Map();
  for (const t of await imap.cmd(`UID FETCH ${set} (${items})`)) {
    if (t[2] !== 'FETCH' || !Array.isArray(t[3])) continue;
    const d = {};
    for (let i = 0; i + 1 < t[3].length; i += 2) {
      const k = String(t[3][i]).toUpperCase(), v = t[3][i + 1];
      if (k === 'UID') d.uid = +v;
      else if (k === 'FLAGS') d.flags = v.map(f => String(f).toLowerCase());
      else if (k === 'INTERNALDATE') d.internal = v;
      else if (k === 'BODYSTRUCTURE') d.bs = v;
      else if (k.startsWith('BODY[HEADER')) d.header = asBuf(v).toString('utf8');
      else if (k.startsWith('BODY[')) d.body = asBuf(v);
    }
    if (d.uid !== undefined) out.set(d.uid, d);
  }
  return out;
}

async function list(imap, { max, unreadOnly }) {
  const unseen = (await searchUids(imap, 'UNSEEN')).sort((a, b) => b - a);
  const seen = new Set(unseen);
  const rest = unreadOnly ? [] : (await searchUids(imap, 'ALL')).filter(u => !seen.has(u)).sort((a, b) => b - a);
  const picked = [...unseen, ...rest].slice(0, max);
  const messages = [];
  if (picked.length) {
    const heads = await fetchItems(imap, picked.join(','), 'UID FLAGS INTERNALDATE BODY.PEEK[HEADER.FIELDS (FROM SUBJECT DATE)] BODYSTRUCTURE');
    for (const uid of picked) {
      const d = heads.get(uid);
      if (!d) continue;
      const h = parseHeaders(d.header ?? '');
      const part = pickPart(d.bs);
      let snippet = '';
      if (part) {
        const b = (await fetchItems(imap, String(uid), `UID BODY.PEEK[${part.path}]<0.2000>`)).get(uid)?.body;
        if (b) snippet = bodyText(b, part).slice(0, 300);
      }
      const t = Date.parse(h.date ?? '') || Date.parse(d.internal ?? '');
      messages.push({ uid, date: Number.isNaN(t) ? null : new Date(t).toISOString(), from: h.from ?? '', subject: h.subject ?? '', unread: !(d.flags ?? []).includes('\\seen'), starred: (d.flags ?? []).includes('\\flagged'), snippet });
    }
  }
  return { total: imap.exists, unread: unseen.length, messages };
}

// Moves to the mailbox with the given SPECIAL-USE attribute (names are localized).
async function move(imap, set, use) {
  const box = (await imap.cmd('LIST "" "*"')).find(t => t[1] === 'LIST' && Array.isArray(t[2]) && t[2].some(a => a.toLowerCase() === `\\${use}`.toLowerCase()));
  if (!box) throw new Error(`no ${use} mailbox found`);
  await imap.cmd(`UID MOVE ${set} ${q(String(box[box.length - 1]))}`);
}

async function act(imap, cmd, uids) {
  const set = uids.join(',');
  if (cmd === 'trash') await move(imap, set, 'Trash');
  else if (cmd === 'archive') {
    await imap.cmd(`UID STORE ${set} +FLAGS.SILENT (\\Seen)`);
    await move(imap, set, 'All'); // Gmail ignores removing the selected mailbox's \Inbox label; moving to All Mail is the documented archive
  } else await imap.cmd(`UID STORE ${set} +FLAGS.SILENT (${cmd === 'important' ? '\\Seen \\Flagged' : '\\Seen'})`);
  return { ok: true, count: uids.length };
}

export async function run(argv, env, { stdin = '' } = {}) {
  let cmd, v;
  try {
    const p = parseArgs(argv);
    cmd = p.cmd;
    v = validate(cmd, p.opts, stdin);
    if (!env.GMAIL_USER || !env.GMAIL_PASSWORD) throw new Error('missing GMAIL_USER or GMAIL_PASSWORD');
    if (/[\0\r\n]/.test(env.GMAIL_USER + env.GMAIL_PASSWORD)) throw new Error('bad credentials format');
  } catch (e) { return { code: 2, stderr: e.message }; }
  const e2 = { ...env, GMAIL_PASSWORD: env.GMAIL_PASSWORD.replace(/\s+/g, '') }; // Google shows app passwords in groups
  let imap;
  try {
    imap = await open(e2, 'INBOX', cmd === 'list');
    const r = cmd === 'list' ? await list(imap, v) : await act(imap, cmd, v.uids);
    return { code: 0, stdout: JSON.stringify(r) };
  } catch (e) {
    const detail = [env.GMAIL_PASSWORD, e2.GMAIL_PASSWORD, env.GMAIL_USER].reduce((s, x) => s.split(x).join('[redacted]'), String(e.message)).slice(0, 300);
    return { code: 1, stdout: JSON.stringify({ error: 'Gmail request failed', detail }) };
  } finally {
    if (imap) { try { imap.sock.write(`A${++imap.tag} LOGOUT\r\n`); } catch { /* gone */ } imap.sock.destroy(); }
  }
}

if (process.argv[1] && fs.realpathSync(process.argv[1]) === fs.realpathSync(fileURLToPath(import.meta.url))) {
  let stdin = '';
  if (process.argv[2] !== 'list') { try { stdin = fs.readFileSync(0, 'utf8'); } catch { /* no stdin */ } }
  const r = await run(process.argv.slice(2), process.env, { stdin });
  if (r.stdout) console.log(r.stdout);
  if (r.stderr) console.error(r.stderr);
  process.exit(r.code);
}
