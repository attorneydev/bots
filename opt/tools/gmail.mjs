#!/usr/bin/env node
// Gmail read/organize tool over IMAP (imap.gmail.com:993, app password). No dependencies.
// Env: GMAIL_USER (not a secret), GMAIL_PASSWORD (secret). Neither is ever printed. Never expunges, never deletes for good.
// GMAIL_IMAP_TEST=host:port switches to plain TCP for the tests only; the production unit never sets it.
import fs from 'node:fs';
import net from 'node:net';
import tls from 'node:tls';
import { spawn } from 'node:child_process';
import { fileURLToPath } from 'node:url';

const SOCKET_TIMEOUT = 30_000;
const ACTIONS = ['trash', 'archive', 'important', 'read', 'inbox'];
const MAX_BODY_TEXT = 20_000;
const MAX_ATTACH_TEXT = 40_000;
const JSON_LIMIT = 60_000;
const MAX_PDF_SIZE = 10 * 1024 * 1024;
const MAX_PDF_STDOUT = 2 * 1024 * 1024;
const MAX_MESSAGE_SIZE = 25 * 1024 * 1024;
const MAX_ATTACH_BYTES_TOTAL = 30 * 1024 * 1024;
const MAX_MIME_DEPTH = 10;
const MAX_MIME_PARTS = 300;
const MAX_HTML_INPUT = 300_000;
const MAX_LISTED_ATTACHMENTS = 50;
const MAX_FILENAME = 200;
const GET_DEADLINE_MS = 40_000;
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

// Inbox uids as numbers, All Mail uids (from search) as "a123" strings
export function parseUids(text) {
  const parts = String(text).split(/[\s,]+/).filter(Boolean);
  if (!parts.every(p => /^a?[0-9]{1,10}$/.test(p))) throw new Error('uids must be digits, or a+digits from search');
  const uids = [...new Set(parts.map(p => (p[0] === 'a' ? `a${+p.slice(1)}` : +p)))];
  if (uids.length < 1 || uids.length > 300) throw new Error('give 1-300 uids on stdin');
  return uids;
}

export function validate(cmd, opts, stdin = '') {
  const allowed = cmd === 'list' ? ['max', 'unread-only'] : cmd === 'search' ? ['query', 'max'] : cmd === 'get' ? ['uid'] : cmd === 'attachment' ? ['uid', 'index', 'offset'] : ACTIONS.includes(cmd) ? [] : null;
  if (!allowed) throw new Error('usage: gmail.mjs list|search|get|attachment|trash|archive|important|read|inbox ...');
  for (const k of Object.keys(opts)) if (!allowed.includes(k)) throw new Error(`unknown option --${k}`);
  if (cmd === 'list') {
    if (!/^[0-9]{1,3}$/.test(opts.max ?? '') || +opts.max < 1 || +opts.max > 100) throw new Error('bad --max (1-100)');
    if (!['yes', 'no'].includes(opts['unread-only'] ?? 'no')) throw new Error('bad --unread-only');
    return { max: +opts.max, unreadOnly: opts['unread-only'] === 'yes' };
  }
  if (cmd === 'search') {
    const query = opts.query ?? '';
    if (!query.trim() || query.length > 200 || /[\0-\x1f\x7f]/.test(query)) throw new Error('bad --query (1-200 chars, no control characters)');
    if (!/^[0-9]{1,2}$/.test(opts.max ?? '') || +opts.max < 1 || +opts.max > 50) throw new Error('bad --max (1-50)');
    return { query, max: +opts.max };
  }
  if (cmd === 'get' || cmd === 'attachment') {
    // uid "a123" = uid 123 in All Mail (from search); plain digits = Inbox (from list)
    const m = /^(a?)([0-9]{1,10})$/.exec(opts.uid ?? '');
    if (!m) throw new Error('bad --uid');
    const where = { uid: +m[2], all: m[1] === 'a' };
    if (cmd === 'get') return where;
    if (!/^[0-9]{1,3}$/.test(opts.index ?? '') || +opts.index < 1) throw new Error('bad --index (1-999)');
    if (!/^[0-9]{1,9}$/.test(opts.offset ?? '0')) throw new Error('bad --offset');
    return { ...where, index: +opts.index, offset: +(opts.offset ?? 0) };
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

function decodeEntities(s) {
  return s.replace(/&nbsp;/gi, ' ').replace(/&lt;/gi, '<').replace(/&gt;/gi, '>').replace(/&quot;/gi, '"').replace(/&#39;|&apos;/gi, "'")
    .replace(/&#x([0-9a-f]+);/gi, (_, n) => String.fromCodePoint(Math.min(parseInt(n, 16), 0x10FFFF)))
    .replace(/&#(\d+);/g, (_, n) => String.fromCodePoint(Math.min(+n, 0x10FFFF))).replace(/&amp;/gi, '&');
}

export function stripHtml(html) {
  return decodeEntities(html.replace(/<(script|style|head)[\s\S]*?<\/\1>/gi, ' ').replace(/<[^>]*>/g, ' '));
}

export function htmlToText(html) {
  const src = String(html).slice(0, MAX_HTML_INPUT);
  const lower = src.replace(/[A-Z]/g, c => c.toLowerCase());
  const n = src.length;
  let out = '', i = 0;
  while (i < n) {
    if (src[i] !== '<') {
      const next = src.indexOf('<', i);
      const end = next < 0 ? n : next;
      out += src.slice(i, end);
      i = end;
      continue;
    }
    const gt = src.indexOf('>', i + 1);
    if (gt < 0) { out += src.slice(i); break; }
    let p = i + 1;
    while (p < gt && /\s/.test(src[p])) p++;
    const closing = src[p] === '/';
    if (closing) p++;
    let q = p;
    while (q < gt && /[A-Za-z0-9]/.test(src[q])) q++;
    const name = lower.slice(p, q);
    if (!closing && (name === 'script' || name === 'style' || name === 'head')) {
      const close = lower.indexOf(`</${name}`, gt + 1);
      if (close < 0) { out += ' '; break; }
      const closeGt = src.indexOf('>', close);
      i = closeGt < 0 ? n : closeGt + 1;
      out += ' ';
      continue;
    }
    if (name === 'br') out += '\n';
    else if (closing && (name === 'p' || name === 'div' || name === 'tr' || name === 'li')) out += '\n';
    else out += ' ';
    i = gt + 1;
  }
  return decodeEntities(out).replace(/\r\n?/g, '\n').split('\n').map(l => l.replace(/[ \t\f\v]+/g, ' ').trim()).join('\n')
    .replace(/\n{3,}/g, '\n\n').trim();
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

// ---- MIME parsing ----
function splitParams(s) {
  const out = [];
  let cur = '', quoted = false;
  for (let i = 0; i < s.length; i++) {
    const c = s[i];
    if (quoted && c === '\\' && i + 1 < s.length) cur += c + s[++i];
    else if (c === '"') { quoted = !quoted; cur += c; }
    else if (c === ';' && !quoted) { out.push(cur); cur = ''; }
    else cur += c;
  }
  out.push(cur);
  return out;
}

function parseHeaderParams(raw) {
  const segs = splitParams(String(raw ?? ''));
  const params = {};
  for (const seg of segs.slice(1)) {
    const eq = seg.indexOf('=');
    if (eq < 0) continue;
    const k = seg.slice(0, eq).trim().toLowerCase();
    let v = seg.slice(eq + 1).trim();
    if (v.length >= 2 && v[0] === '"' && v[v.length - 1] === '"') v = v.slice(1, -1).replace(/\\(.)/g, '$1');
    params[k] = v;
  }
  return { value: (segs[0] ?? '').trim().toLowerCase(), params };
}

// RFC 2231: charset'lang'percent-encoded
function rfc2231(v) {
  const m = /^([^']*)'[^']*'(.*)$/.exec(v);
  const cs = m ? m[1] : 'utf-8', s = m ? m[2] : v;
  const out = [];
  for (let i = 0; i < s.length; i++) {
    if (s[i] === '%' && /^[0-9A-Fa-f]{2}$/.test(s.slice(i + 1, i + 3))) { out.push(parseInt(s.slice(i + 1, i + 3), 16)); i += 2; }
    else for (const b of Buffer.from(s[i], 'utf8')) out.push(b);
  }
  return decodeCharset(Buffer.from(out), cs || 'utf-8');
}

const param = (params, name) => params[name + '*'] !== undefined ? rfc2231(params[name + '*']) : (params[name] ?? '');

function splitEntity(buf) {
  const a = buf.indexOf('\r\n\r\n'), b = buf.indexOf('\n\n');
  let sep = -1, len = 0;
  if (a >= 0 && (b < 0 || a < b)) { sep = a; len = 4; }
  else if (b >= 0) { sep = b; len = 2; }
  return sep < 0 ? { header: Buffer.alloc(0), body: buf } : { header: buf.subarray(0, sep), body: buf.subarray(sep + len) };
}

function splitMultipart(buf, boundary) {
  const marker = Buffer.from(`--${boundary}`, 'latin1');
  const delims = [];
  let from = 0;
  while (from <= buf.length) {
    const idx = buf.indexOf(marker, from);
    if (idx < 0) break;
    if (idx === 0 || buf[idx - 1] === 0x0a) {
      let j = idx + marker.length;
      const closing = buf[j] === 0x2d && buf[j + 1] === 0x2d;
      if (closing) j += 2;
      while (j < buf.length && (buf[j] === 0x20 || buf[j] === 0x09)) j++;
      if (buf[j] === 0x0d && buf[j + 1] === 0x0a) j += 2;
      else if (buf[j] === 0x0a) j += 1;
      else if (!(closing && j === buf.length)) { from = idx + marker.length; continue; }
      delims.push({ line: idx, end: j, closing });
      from = j;
    } else from = idx + 1;
  }
  const parts = [];
  for (let k = 0; k < delims.length - 1; k++) {
    if (delims[k].closing) break;
    let end = delims[k + 1].line;
    const start = delims[k].end;
    if (end > start && buf[end - 1] === 0x0a) { end--; if (end > start && buf[end - 1] === 0x0d) end--; }
    parts.push(buf.subarray(start, Math.max(start, end)));
  }
  return parts;
}

function parseEntity(buf) {
  const { header, body } = splitEntity(buf);
  const h = parseHeaders(header.toString('utf8'));
  const ct = parseHeaderParams(h['content-type'] || 'text/plain');
  const type = ct.value.includes('/') ? ct.value : 'text/plain';
  const cd = h['content-disposition'] ? parseHeaderParams(h['content-disposition']) : { value: '', params: {} };
  const filename = param(cd.params, 'filename') || param(ct.params, 'name');
  return {
    headers: h, type, params: ct.params, body, disposition: cd.value, filename: filename || '',
    enc: String(h['content-transfer-encoding'] || '7bit').trim().toLowerCase(), charset: ct.params.charset || 'utf-8',
  };
}

function parseMessage(buf) {
  const root = parseEntity(buf);
  const leaves = [];
  let parts = 0, note = null;
  const walk = (e, depth) => {
    if (note) return;
    if (++parts > MAX_MIME_PARTS) { note = 'MIME structure truncated'; return; }
    if (e.type.startsWith('multipart/')) {
      if (depth >= MAX_MIME_DEPTH) { note = 'MIME structure truncated'; return; }
      if (e.params.boundary) for (const part of splitMultipart(e.body, e.params.boundary)) walk(parseEntity(part), depth + 1);
      return;
    }
    leaves.push(e);
  };
  walk(root, 0);
  return { headers: root.headers, leaves, note };
}

function decodeLeaf(e) {
  if (e.enc === 'base64') return Buffer.from(e.body.toString('latin1').replace(/[^A-Za-z0-9+/=]/g, ''), 'base64');
  if (e.enc === 'quoted-printable') return bytesFromQp(e.body.toString('latin1'), false);
  return e.body;
}

const isAttachment = e => !!e.filename || e.disposition === 'attachment';
const clipFilename = s => String(s ?? '').slice(0, MAX_FILENAME);

// Bytes needed before the next response can be extracted: avoids concatenating per socket chunk.
function bytesNeeded(buf) {
  let pos = 0;
  for (;;) {
    const idx = buf.indexOf('\r\n', pos);
    if (idx < 0) return buf.length + 1;
    const m = /\{(\d+)\}$/.exec(buf.toString('utf8', pos, idx));
    if (!m) return buf.length;
    const start = idx + 2, n = +m[1];
    if (buf.length < start + n) return start + n;
    pos = start + n;
  }
}

// ---- IMAP client ----
class Imap {
  constructor(sock) {
    this.sock = sock; this.buf = Buffer.alloc(0); this.chunks = []; this.chunkLen = 0; this.need = 1;
    this.tag = 0; this.err = null; this.wake = null;
    const poke = () => { const w = this.wake; this.wake = null; w?.(); };
    sock.on('data', d => {
      this.chunks.push(d); this.chunkLen += d.length;
      if (this.buf.length + this.chunkLen >= this.need) poke();
    });
    sock.on('error', e => { this.err ??= e; poke(); });
    sock.on('close', () => { this.err ??= new Error('connection closed'); poke(); });
    sock.setTimeout(SOCKET_TIMEOUT, () => { this.err ??= new Error('socket timeout'); sock.destroy(); poke(); });
  }
  async read() {
    for (;;) {
      const r = extract(this.buf);
      if (r) { this.buf = r.rest; this.need = 1; return r.resp; }
      if (this.err) throw this.err;
      if (this.chunks.length) {
        const total = this.buf.length + this.chunkLen;
        const all = this.chunks.length === 1 ? this.chunks[0] : Buffer.concat(this.chunks, this.chunkLen);
        this.buf = this.buf.length ? Buffer.concat([this.buf, all], total) : all;
        this.chunks = []; this.chunkLen = 0;
        this.need = bytesNeeded(this.buf);
        continue;
      }
      if (this.buf.length >= this.need) this.need = this.buf.length + 1;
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

// Mailbox with the given SPECIAL-USE attribute (names are localized).
async function findUse(imap, use) {
  const box = (await imap.cmd('LIST "" "*"')).find(t => t[1] === 'LIST' && Array.isArray(t[2]) && t[2].some(a => a.toLowerCase() === `\\${use}`.toLowerCase()));
  if (!box) throw new Error(`no ${use} mailbox found`);
  return String(box[box.length - 1]);
}

async function open(env, mailbox, readOnly) {
  const imap = new Imap(await connect(env));
  await imap.read(); // greeting
  await imap.cmd(`LOGIN ${q(env.GMAIL_USER)} ${q(env.GMAIL_PASSWORD)}`);
  if (mailbox.startsWith('\\')) mailbox = await findUse(imap, mailbox.slice(1));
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
      else if (k === 'RFC822.SIZE') d.size = +v;
      else if (k === 'BODYSTRUCTURE') d.bs = v;
      else if (k.startsWith('BODY[HEADER')) d.header = asBuf(v).toString('utf8');
      else if (k.startsWith('BODY[')) d.body = asBuf(v);
    }
    if (d.uid !== undefined) out.set(d.uid, d);
  }
  return out;
}

const escapeLen = s => Buffer.byteLength(JSON.stringify(s)) - 2;

function cutToJsonBytes(s, max) {
  if (escapeLen(s) <= max) return [s, false];
  let lo = 0, hi = Math.min(s.length, max);
  while (lo < hi) {
    const mid = Math.ceil((lo + hi) / 2);
    if (escapeLen(s.slice(0, mid)) <= max) lo = mid; else hi = mid - 1;
  }
  if (lo > 0 && lo < s.length && /[\uD800-\uDBFF]/.test(s[lo - 1])) lo--;
  return [s.slice(0, lo), true];
}

function extractPdf(bytes, timeoutMs = 20_000, timeoutNote = 'pdf text extraction failed') {
  return new Promise(resolve => {
    const chunks = [];
    let size = 0, done = false, truncated = false, timer;
    const finish = r => { if (done) return; done = true; clearTimeout(timer); resolve(r); };
    let child;
    try {
      child = spawn('/usr/bin/pdftotext', ['-layout', '-enc', 'UTF-8', '-', '-'], {
        stdio: ['pipe', 'pipe', 'ignore'], env: { PATH: '/usr/bin:/bin', LANG: 'C.UTF-8' },
      });
    } catch { resolve({ note: 'pdf text extraction failed' }); return; }
    timer = setTimeout(() => { child.kill('SIGKILL'); finish({ note: timeoutNote }); }, timeoutMs);
    child.on('error', () => finish({ note: 'pdf text extraction failed' }));
    child.stdout.on('data', d => {
      if (truncated) return;
      const room = MAX_PDF_STDOUT - size;
      if (d.length > room) {
        if (room > 0) { chunks.push(d.subarray(0, room)); size += room; }
        truncated = true; child.kill('SIGKILL');
      } else {
        chunks.push(d); size += d.length;
        if (size >= MAX_PDF_STDOUT) { truncated = true; child.kill('SIGKILL'); }
      }
    });
    child.on('close', code => {
      if (truncated) finish({ text: decodeCharset(Buffer.concat(chunks), 'utf-8'), truncated: true });
      else if (code !== 0) finish({ note: 'pdf text extraction failed' });
      else finish({ text: decodeCharset(Buffer.concat(chunks), 'utf-8') });
    });
    child.stdin.on('error', () => {});
    child.stdin.end(bytes);
  });
}

async function extractLeaf(e, bytes, deadline) {
  if (e.type === 'application/pdf' || /\.pdf$/i.test(e.filename)) {
    if (bytes.length > MAX_PDF_SIZE) return { note: 'too large' };
    const remaining = deadline ? deadline - Date.now() : 20_000;
    if (remaining <= 0) return { note: 'skipped: time budget' };
    return extractPdf(bytes, Math.min(20_000, remaining), remaining < 20_000 ? 'skipped: time budget' : 'pdf text extraction failed');
  }
  if (e.type === 'text/plain' || e.type === 'text/csv') return { text: decodeCharset(bytes, e.charset) };
  return {};
}

async function fetchMessage(imap, uid) {
  const meta = (await fetchItems(imap, String(uid), 'UID RFC822.SIZE')).get(uid);
  if (!meta) throw new Error('message not found');
  if (meta.size > MAX_MESSAGE_SIZE) {
    const e = new Error('message too large');
    e.size = meta.size;
    throw e;
  }
  const d = (await fetchItems(imap, String(uid), 'UID BODY.PEEK[]')).get(uid);
  if (!d?.body) throw new Error('message not found');
  return d.body;
}

function trimDocToLimit(doc, pending) {
  const size = () => Buffer.byteLength(JSON.stringify(doc));
  while (size() > JSON_LIMIT) {
    const fields = [];
    if (doc.text) fields.push({ len: escapeLen(doc.text), get: () => doc.text, set: v => { doc.text = v; doc.textTruncated = true; } });
    for (const { item } of pending) if (item.text) fields.push({ len: escapeLen(item.text), get: () => item.text, set: v => { item.text = v; item.textTruncated = true; } });
    if (fields.length) {
      fields.sort((a, b) => b.len - a.len);
      const f = fields[0];
      const [cut] = cutToJsonBytes(f.get(), Math.max(0, f.len - (size() - JSON_LIMIT)));
      f.set(cut);
      continue;
    }
    let changed = false;
    for (const k of ['subject', 'from', 'to', 'cc']) {
      if (doc[k].length > 500) { doc[k] = doc[k].slice(0, 500); changed = true; }
    }
    for (const a of doc.attachments) if (a.filename.length > 50) { a.filename = a.filename.slice(0, 50); changed = true; }
    if (!changed) break;
  }
}

async function get(imap, { uid }) {
  const raw = await fetchMessage(imap, uid);
  const { headers: h, leaves, note } = parseMessage(raw);
  const plain = leaves.find(l => !isAttachment(l) && l.type === 'text/plain');
  const html = leaves.find(l => !isAttachment(l) && l.type === 'text/html');
  let text = '';
  if (plain) text = decodeCharset(decodeLeaf(plain), plain.charset).replace(/\r\n?/g, '\n').trim();
  else if (html) text = htmlToText(decodeCharset(decodeLeaf(html), html.charset));
  let textTruncated = false;
  if (text.length > MAX_BODY_TEXT) { text = text.slice(0, MAX_BODY_TEXT); textTruncated = true; }
  const allAtts = leaves.filter(isAttachment);
  const attachments = [], pending = [];
  const deadline = Date.now() + GET_DEADLINE_MS;
  let rawTotal = 0, budgetSkipped = false;
  for (let i = 0; i < allAtts.length && attachments.length < MAX_LISTED_ATTACHMENTS; i++) {
    const e = allAtts[i];
    const item = { index: i + 1, filename: clipFilename(e.filename), type: String(e.type).slice(0, 200), size: 0 };
    if (budgetSkipped || rawTotal + e.body.length > MAX_ATTACH_BYTES_TOTAL) {
      budgetSkipped = true;
      item.size = e.body.length;
      item.note = 'skipped: attachment size budget';
    } else {
      rawTotal += e.body.length;
      const bytes = decodeLeaf(e);
      item.size = bytes.length;
      const ex = await extractLeaf(e, bytes, deadline);
      if (ex.note) item.note = ex.note;
      else if (ex.text !== undefined) {
        if (ex.truncated) item.textTruncated = true;
        pending.push({ item, text: ex.text });
      }
    }
    attachments.push(item);
  }
  const t = Date.parse(h.date ?? '');
  const doc = {
    uid, date: Number.isNaN(t) ? null : new Date(t).toISOString(),
    from: String(h.from ?? '').slice(0, 2000), to: String(h.to ?? '').slice(0, 2000),
    cc: String(h.cc ?? '').slice(0, 2000), subject: String(h.subject ?? '').slice(0, 1000),
    text, textTruncated, attachments,
  };
  if (note) doc.note = note;
  if (allAtts.length > MAX_LISTED_ATTACHMENTS) doc.moreAttachments = allAtts.length - MAX_LISTED_ATTACHMENTS;
  const reserve = 128 + pending.length * 64;
  let docBytes = Buffer.byteLength(JSON.stringify(doc));
  if (docBytes + reserve > JSON_LIMIT) {
    const [cut] = cutToJsonBytes(doc.text, Math.max(0, escapeLen(doc.text) - (docBytes + reserve - JSON_LIMIT)));
    doc.text = cut; doc.textTruncated = true;
    docBytes = Buffer.byteLength(JSON.stringify(doc));
  }
  const share = pending.length ? Math.max(0, Math.floor((JSON_LIMIT - docBytes - reserve) / pending.length)) : 0;
  for (const { item, text: full } of pending) {
    const [cut, wasCut] = cutToJsonBytes(full, share);
    item.text = cut;
    if (wasCut) item.textTruncated = true;
  }
  trimDocToLimit(doc, pending);
  return doc;
}

async function attachment(imap, { uid, index, offset }) {
  const raw = await fetchMessage(imap, uid);
  const { leaves, note: parseNote } = parseMessage(raw);
  const e = leaves.filter(isAttachment)[index - 1];
  if (!e) throw new Error(`attachment ${index} not found`);
  const bytes = decodeLeaf(e);
  const ex = await extractLeaf(e, bytes);
  const full = ex.text ?? '';
  const note = ex.note ?? (ex.truncated ? 'text truncated at 2 MB' : parseNote);
  const filename = clipFilename(e.filename);
  const type = String(e.type).slice(0, 200);
  const build = (text, nextOffset) => {
    const out = { uid, index, filename, type, offset, text, nextOffset };
    if (note) out.note = note;
    return out;
  };
  const safe = n => (n > 0 && offset + n < full.length && /[\uD800-\uDBFF]/.test(full[offset + n - 1]) ? n - 1 : n);
  const maxChars = Math.max(0, Math.min(MAX_ATTACH_TEXT, full.length - offset));
  let n = maxChars;
  let out = build(full.slice(offset, offset + n), offset + n < full.length ? offset + n : null);
  if (Buffer.byteLength(JSON.stringify(out)) > JSON_LIMIT) {
    let lo = 0, hi = maxChars;
    while (lo < hi) {
      const mid = Math.ceil((lo + hi) / 2);
      const m = safe(mid);
      const cand = build(full.slice(offset, offset + m), offset + m < full.length ? offset + m : null);
      if (Buffer.byteLength(JSON.stringify(cand)) <= JSON_LIMIT) lo = mid; else hi = mid - 1;
    }
    n = safe(lo);
    out = build(full.slice(offset, offset + n), offset + n < full.length ? offset + n : null);
  }
  return out;
}

async function list(imap, { max, unreadOnly }) {
  const unseen = (await searchUids(imap, 'UNSEEN')).sort((a, b) => b - a);
  const seen = new Set(unseen);
  const rest = unreadOnly ? [] : (await searchUids(imap, 'ALL')).filter(u => !seen.has(u)).sort((a, b) => b - a);
  const messages = await describe(imap, [...unseen, ...rest].slice(0, max));
  return { total: imap.exists, unread: unseen.length, messages };
}

// Gmail search syntax over All Mail (archived mail included). Non-ASCII goes as a non-synchronizing literal (Gmail has LITERAL-).
async function search(imap, { query, max }) {
  const arg = /^[\x20-\x7e]*$/.test(query) ? q(query) : `{${Buffer.byteLength(query)}+}\r\n${query}`;
  const uids = (await searchUids(imap, `CHARSET UTF-8 X-GM-RAW ${arg}`)).sort((a, b) => b - a);
  const messages = (await describe(imap, uids.slice(0, max))).map(m => ({ ...m, uid: `a${m.uid}` }));
  return { matches: uids.length, messages, note: 'pass uid as is to get/attachment' };
}

async function describe(imap, picked) {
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
  return messages;
}

const move = async (imap, set, use) => imap.cmd(`UID MOVE ${set} ${q(await findUse(imap, use))}`);

async function act(imap, cmd, uids) {
  const inbox = uids.filter(u => typeof u === 'number'), all = uids.filter(u => typeof u === 'string').map(u => +u.slice(1));
  if (inbox.length) await actIn(imap, cmd, inbox.join(','), false);
  if (all.length) {
    await imap.cmd(`SELECT ${q(await findUse(imap, 'All'))}`);
    await actIn(imap, cmd, all.join(','), true);
  }
  return { ok: true, count: uids.length };
}

async function actIn(imap, cmd, set, inAll) {
  if (cmd === 'trash') await move(imap, set, 'Trash');
  else if (cmd === 'inbox') { if (inAll) await imap.cmd(`UID STORE ${set} +X-GM-LABELS (\\Inbox)`); } // Inbox uids are there already
  else if (cmd === 'archive') {
    await imap.cmd(`UID STORE ${set} +FLAGS.SILENT (\\Seen)`);
    // from Inbox: Gmail ignores removing the selected mailbox's \Inbox label, moving to All Mail is the documented archive;
    // in All Mail the message is already there, so only the Inbox label goes
    if (inAll) await imap.cmd(`UID STORE ${set} -X-GM-LABELS (\\Inbox)`);
    else await move(imap, set, 'All');
  } else await imap.cmd(`UID STORE ${set} +FLAGS.SILENT (${cmd === 'important' ? '\\Seen \\Flagged' : '\\Seen'})`);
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
    const readOnly = ['list', 'search', 'get', 'attachment'].includes(cmd);
    imap = await open(e2, cmd === 'search' || v.all ? '\\All' : 'INBOX', readOnly);
    const r = cmd === 'list' ? await list(imap, v) : cmd === 'search' ? await search(imap, v) : cmd === 'get' ? await get(imap, v) : cmd === 'attachment' ? await attachment(imap, v) : await act(imap, cmd, v.uids);
    if (v.all) r.uid = `a${r.uid}`;
    return { code: 0, stdout: JSON.stringify(r) };
  } catch (e) {
    if (e.message === 'message too large') return { code: 1, stdout: JSON.stringify({ error: 'message too large', size: e.size }) };
    const detail = [env.GMAIL_PASSWORD, e2.GMAIL_PASSWORD, env.GMAIL_USER].reduce((s, x) => s.split(x).join('[redacted]'), String(e.message)).slice(0, 300);
    return { code: 1, stdout: JSON.stringify({ error: 'Gmail request failed', detail }) };
  } finally {
    if (imap) { try { imap.sock.write(`A${++imap.tag} LOGOUT\r\n`); } catch { /* gone */ } imap.sock.destroy(); }
  }
}

if (process.argv[1] && fs.realpathSync(process.argv[1]) === fs.realpathSync(fileURLToPath(import.meta.url))) {
  let stdin = '';
  if (!['list', 'search', 'get', 'attachment'].includes(process.argv[2])) { try { stdin = fs.readFileSync(0, 'utf8'); } catch { /* no stdin */ } }
  const r = await run(process.argv.slice(2), process.env, { stdin });
  if (r.stdout) console.log(r.stdout);
  if (r.stderr) console.error(r.stderr);
  process.exit(r.code);
}
