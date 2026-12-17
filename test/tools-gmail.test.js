import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import net from 'node:net';
import { parseArgs, parseUids, validate, decodeWords, parseHeaders, bodyText, htmlToText, extract, tokenize, pickPart, run } from '../opt/tools/gmail.mjs';

test('parseUids and validate', () => {
  assert.deepEqual(parseUids('1, 2\n3 3,40'), [1, 2, 3, 40]);
  for (const bad of ['', '  ', '1;2', 'a', 'A1', 'aa1', '-1', '1.5', '12345678901']) assert.throws(() => parseUids(bad), /uids|1-300/);
  assert.deepEqual(parseUids('12 a12 a012 12'), [12, 'a12']);
  assert.throws(() => parseUids(Array.from({ length: 301 }, (_, i) => i + 1).join(' ')), /1-300/);
  assert.equal(parseUids(Array.from({ length: 300 }, (_, i) => i + 1).join(' ')).length, 300);
  assert.deepEqual(validate('list', { max: '5' }), { max: 5, unreadOnly: false });
  assert.deepEqual(validate('list', { max: '100', 'unread-only': 'yes' }), { max: 100, unreadOnly: true });
  for (const max of [undefined, '0', '101', 'x', '1000']) assert.throws(() => validate('list', { max }), /max/);
  assert.throws(() => validate('list', { max: '1', 'unread-only': 'maybe' }), /unread-only/);
  assert.throws(() => validate('trash', { x: '1' }, '1'), /unknown option/);
  assert.throws(() => validate('delete', {}), /usage/);
  assert.throws(() => parseArgs(['list', '--max']));
  assert.deepEqual(validate('get', { uid: '123' }), { uid: 123, all: false });
  assert.deepEqual(validate('get', { uid: 'a123' }), { uid: 123, all: true });
  assert.deepEqual(validate('attachment', { uid: '12', index: '3' }), { uid: 12, all: false, index: 3, offset: 0 });
  assert.deepEqual(validate('attachment', { uid: 'a12', index: '3', offset: '5' }), { uid: 12, all: true, index: 3, offset: 5 });
  for (const uid of [undefined, '', 'x', 'a', 'A1', 'aa1', '12345678901', '-1']) assert.throws(() => validate('get', { uid }), /uid/);
  assert.deepEqual(validate('search', { query: 'from:whoop refund', max: '10' }), { query: 'from:whoop refund', max: 10 });
  for (const query of [undefined, '', '  ', 'a\r\nA1 LOGOUT', 'x'.repeat(201)]) assert.throws(() => validate('search', { query, max: '5' }), /query/);
  for (const max of [undefined, '0', '51', 'x']) assert.throws(() => validate('search', { query: 'a', max }), /max/);
  assert.throws(() => validate('search', { query: 'a', max: '5', uid: '1' }), /unknown option/);
  assert.throws(() => validate('get', { uid: '1', index: '1' }), /unknown option/);
  assert.throws(() => validate('attachment', { uid: '1', index: '0' }), /index/);
  assert.throws(() => validate('attachment', { uid: '1', index: '1000' }), /index/);
  assert.throws(() => validate('attachment', { uid: '1' }), /index/);
  assert.throws(() => validate('attachment', { uid: '1', index: '1', offset: '-1' }), /offset/);
  assert.throws(() => validate('attachment', { uid: '1', index: '1', offset: '1234567890' }), /offset/);
  assert.throws(() => validate('attachment', { uid: '1', index: '1', x: 'y' }), /unknown option/);
});

test('encoded words, headers, quoted-printable, base64, html', () => {
  assert.equal(decodeWords('=?UTF-8?B?w4fDtnA=?='), 'Çöp');
  assert.equal(decodeWords('=?utf-8?Q?Caf=C3=A9_au_lait?= =?utf-8?Q?_!?='), 'Café au lait !');
  assert.equal(decodeWords('=?ISO-8859-1?Q?Fran=E7ois?= <f@x.fr>'), 'François <f@x.fr>');
  assert.equal(decodeWords('=?x-nope?Q?abc?='), 'abc');
  const h = parseHeaders('From: =?UTF-8?B?w4fDtnA=?= <a@b.c>\r\nSubject: long\r\n  folded\r\nDate: Thu, 10 Dec 2026 10:00:00 +0000\r\n\r\n');
  assert.deepEqual([h.from, h.subject, h.date], ['Çöp <a@b.c>', 'long folded', 'Thu, 10 Dec 2026 10:00:00 +0000']);
  assert.equal(bodyText('Caf=C3=A9 =\r\nbar', { enc: 'quoted-printable' }), 'Café bar');
  assert.equal(bodyText('SGVsbG8gw7w=', { enc: 'base64' }), 'Hello ü');
  assert.equal(bodyText('<style>x{}</style><p>Hi&nbsp;<b>you</b> &amp; me</p>', { html: true }), 'Hi you & me');
  assert.equal(bodyText(Buffer.from([0x66, 0xfc, 0x72]), { charset: 'iso-8859-1' }), 'für');
  assert.equal(htmlToText('<style>x{}</style><p>Hi&nbsp;<b>you</b> &amp; me</p><br>next<div>a &lt; b</div>'), 'Hi you & me\n\nnext a < b');
});

test('response parser: literals, brackets, quoted escapes, split chunks', () => {
  const raw = Buffer.from('* 1 FETCH (UID 7 FLAGS (\\Seen) BODY[HEADER.FIELDS (FROM SUBJECT)] {14}\r\nSubject: a)b\r\n BODYSTRUCTURE ("TEXT" "PLAIN" ("CHARSET" "UTF-8") NIL NIL "7BIT" 4 1))\r\nrest');
  assert.equal(extract(raw.subarray(0, 90)), null); // literal incomplete
  const { resp, rest } = extract(raw);
  assert.equal(rest.toString(), 'rest');
  const d = tokenize(resp.text, resp.lits)[3];
  assert.deepEqual(d.slice(0, 4), ['UID', '7', 'FLAGS', ['\\Seen']]);
  assert.equal(d[4], 'BODY[HEADER.FIELDS (FROM SUBJECT)]');
  assert.equal(d[5].toString(), 'Subject: a)b\r\n');
  assert.deepEqual(pickPart(d[7]), { path: '1', html: false, plain: true, enc: '7BIT', charset: 'UTF-8' });
  assert.deepEqual(tokenize('* LIST (\\HasNoChildren \\Trash) "/" "[Gmail]/\\"x\\\\y"'), ['*', 'LIST', ['\\HasNoChildren', '\\Trash'], '/', '[Gmail]/"x\\y']);
  assert.throws(() => tokenize('* (a'));
});

test('pickPart prefers text/plain inside multipart, falls back to html', () => {
  const alt = tokenize('(("TEXT" "PLAIN" ("CHARSET" "iso-8859-9") NIL NIL "QUOTED-PRINTABLE" 5 1)("TEXT" "HTML" NIL NIL NIL "BASE64" 9 1) "ALTERNATIVE")');
  assert.deepEqual(pickPart(alt[0]), { path: '1', html: false, plain: true, enc: 'QUOTED-PRINTABLE', charset: 'iso-8859-9' });
  const mixed = tokenize('((("TEXT" "HTML" ("CHARSET" "utf-8") NIL NIL "BASE64" 9 1) "RELATED")("APPLICATION" "PDF" NIL NIL NIL "BASE64" 3) "MIXED")');
  assert.deepEqual(pickPart(mixed[0]), { path: '1.1', html: true, plain: false, enc: 'BASE64', charset: 'utf-8' });
  assert.equal(pickPart(tokenize('(("APPLICATION" "PDF" NIL NIL NIL "BASE64" 3) "MIXED")')[0]), null);
});

// ---- end to end against a fake IMAP server over plain TCP ----
const HDR = {
  11: 'From: =?UTF-8?B?w4fDtnA=?= <a@b.c>\r\nSubject: Old one\r\nDate: Mon, 01 Dec 2026 09:00:00 +0000\r\n\r\n',
  12: 'From: News <n@x.io>\r\nSubject: =?utf-8?Q?Caf=C3=A9?=\r\nDate: Wed, 09 Dec 2026 09:00:00 +0000\r\n\r\n',
  13: 'From: Boss <b@x.io>\r\nSubject: Urgent\r\nDate: Thu, 10 Dec 2026 09:00:00 +0000\r\n\r\n',
};
const BS = {
  11: '("TEXT" "PLAIN" ("CHARSET" "utf-8") NIL NIL "QUOTED-PRINTABLE" 20 1)',
  12: '(("TEXT" "HTML" ("CHARSET" "utf-8") NIL NIL "BASE64" 40 1) "ALTERNATIVE")',
  13: '(("TEXT" "PLAIN" ("CHARSET" "utf-8") NIL NIL "7BIT" 10 1)("TEXT" "HTML" ("CHARSET" "utf-8") NIL NIL "7BIT" 10 1) "ALTERNATIVE")',
};
const PART = { 11: 'Caf=C3=A9 plain', 12: Buffer.from('<p>Hello <b>html</b></p>').toString('base64'), 13: 'Please call me' };
const FLAGS = { 11: '\\Seen', 12: '', 13: '\\Flagged' };

function tinyPdf(line) {
  const content = `BT /F1 12 Tf 20 100 Td (${line}) Tj ET\n`;
  const objs = [
    '<< /Type /Catalog /Pages 2 0 R >>',
    '<< /Type /Pages /Kids [3 0 R] /Count 1 >>',
    '<< /Type /Page /Parent 2 0 R /MediaBox [0 0 300 144] /Contents 4 0 R /Resources << /Font << /F1 5 0 R >> >> >>',
    `<< /Length ${Buffer.byteLength(content)} >>\nstream\n${content}endstream`,
    '<< /Type /Font /Subtype /Type1 /BaseFont /Helvetica >>',
  ];
  let out = '%PDF-1.4\n';
  const offs = [];
  objs.forEach((o, i) => { offs.push(Buffer.byteLength(out)); out += `${i + 1} 0 obj\n${o}\nendobj\n`; });
  const xref = Buffer.byteLength(out);
  out += `xref\n0 ${objs.length + 1}\n0000000000 65535 f \n${offs.map(o => `${String(o).padStart(10, '0')} 00000 n \n`).join('')}trailer\n<< /Size ${objs.length + 1} /Root 1 0 R >>\nstartxref\n${xref}\n%%EOF\n`;
  return out;
}

const PDF_BYTES = tinyPdf('Invoice 42');
const PDF_B64 = Buffer.from(PDF_BYTES, 'latin1').toString('base64');
const CSV_TEXT = '"Konu,Tutar"\nÇöp,10 EUR\n' + Array.from({ length: 4000 }, (_, i) => `Satır ${i},${i} EUR`).join('\n') + '\n';
const CSV_B64 = Buffer.from(CSV_TEXT, 'utf8').toString('base64');
const PLAIN_QP = 'Merhaba =C3=87=C3=B6p,\r\nCaf=C3=A9 au lait =\r\nve =C4=B0stanbul.';
const PLAIN_TEXT = 'Merhaba Çöp,\nCafé au lait ve İstanbul.';
const HTML_B64 = Buffer.from('<html><head><style>p{}</style></head><body><p>HTML &amp; alternative</p><br>second</body></html>').toString('base64');
const RAW = {
  14: [
    'From: =?UTF-8?B?w4fDtnA=?= <a@b.c>', 'To: Me <me@x.io>', 'Cc: Boss <boss@x.io>, Other <o@x.io>',
    'Subject: =?UTF-8?Q?Fatura_Caf=C3=A9?=', 'Date: Thu, 10 Dec 2026 11:30:00 +0000', 'MIME-Version: 1.0',
    'Content-Type: multipart/mixed; boundary="outer"', '',
    '--outer', 'Content-Type: multipart/alternative; boundary="alt"', '',
    '--alt', 'Content-Type: text/plain; charset=utf-8', 'Content-Transfer-Encoding: quoted-printable', '', PLAIN_QP,
    '--alt', 'Content-Type: text/html; charset=utf-8', 'Content-Transfer-Encoding: base64', '', HTML_B64,
    '--alt--',
    '--outer', 'Content-Type: application/pdf; name="invoice-42.pdf"', 'Content-Disposition: attachment; filename="invoice-42.pdf"',
    'Content-Transfer-Encoding: base64', '', PDF_B64,
    '--outer', 'Content-Type: text/csv; charset=utf-8; name="ignored.csv"',
    "Content-Disposition: attachment; filename*=UTF-8''rapor%20%C3%87%C3%B6p.csv", 'Content-Transfer-Encoding: base64', '', CSV_B64,
    '--outer', 'Content-Type: image/png', 'Content-Disposition: inline', 'Content-Transfer-Encoding: base64', '', 'aGk=',
    '--outer--', '',
  ].join('\r\n'),
  15: ['From: big@x.io', 'Subject: Big', 'Date: Thu, 10 Dec 2026 12:00:00 +0000', 'Content-Type: text/plain; charset=utf-8', '', 'A'.repeat(20010)].join('\r\n'),
  16: [
    'From: nest@x.io', 'Subject: Nested', 'Date: Thu, 10 Dec 2026 12:30:00 +0000', 'MIME-Version: 1.0',
    'Content-Type: multipart/mixed; boundary="outer2"', '',
    '--outer2', 'Content-Type: multipart/alternative; boundary="inner2"', '',
    '--inner2', 'Content-Type: text/html; charset=utf-8', '', '<p>html first</p>',
    '--inner2', 'Content-Type: text/plain; charset=utf-8', '', 'plain last part survives',
    '--inner2--', '--outer2--', '',
  ].join('\r\n'),
};
const LONG_FULL = 'İ'.repeat(40000) + '😀'.repeat(2000);
RAW[18] = [
  'From: m@x.io', 'Subject: UTF', 'Date: Fri, 11 Dec 2026 09:00:00 +0000', 'MIME-Version: 1.0',
  'Content-Type: multipart/mixed; boundary="b18"', '',
  '--b18', 'Content-Type: text/plain; charset=utf-8', '', 'Gövde 😀',
  '--b18', 'Content-Type: text/plain; charset=utf-8', `Content-Disposition: attachment; filename="${'u'.repeat(240)}.txt"`,
  'Content-Transfer-Encoding: base64', '', Buffer.from(LONG_FULL, 'utf8').toString('base64'),
  '--b18--', '',
].join('\r\n');
const MANY_PARTS = Array.from({ length: 55 }, (_, i) => `--b19\r\nContent-Type: text/plain; charset=utf-8\r\nContent-Disposition: attachment; filename="a${i + 1}.txt"\r\n\r\npart ${i + 1}`).join('\r\n');
RAW[19] = ['From: many@x.io', 'Subject: Many', 'Date: Fri, 11 Dec 2026 10:00:00 +0000', 'MIME-Version: 1.0',
  'Content-Type: multipart/mixed; boundary="b19"', '', MANY_PARTS, '--b19--', ''].join('\r\n');
let deepInner = 'Content-Type: text/plain; charset=utf-8\r\n\r\nDeep text';
for (let d = 12; d >= 1; d--) deepInner = `Content-Type: multipart/mixed; boundary="d${d}"\r\n\r\n--d${d}\r\n${deepInner}\r\n--d${d}--`;
RAW[20] = ['From: deep@x.io', 'Subject: Deep', 'Date: Fri, 11 Dec 2026 11:00:00 +0000', 'MIME-Version: 1.0', deepInner].join('\r\n');
const OVER_PARTS = Array.from({ length: 305 }, (_, i) => `--b21\r\nContent-Type: text/plain; charset=utf-8\r\nContent-Disposition: attachment; filename="p${i + 1}.txt"\r\n\r\nx`).join('\r\n');
RAW[21] = ['From: limit@x.io', 'Subject: Limit', 'Date: Fri, 11 Dec 2026 12:00:00 +0000', 'MIME-Version: 1.0',
  'Content-Type: multipart/mixed; boundary="b21"', '', OVER_PARTS, '--b21--', ''].join('\r\n');

function fakeServer({ all = true, sizes = {} } = {}) {
  const log = [];
  const socks = new Set();
  const server = net.createServer(sock => {
    socks.add(sock);
    let buf = '', lit6 = null;
    const lit = s => `{${Buffer.byteLength(s)}}\r\n${s}`;
    sock.write('* OK fake ready\r\n');
    sock.on('data', d => {
      buf += d;
      let i;
      while ((i = buf.indexOf('\r\n')) >= 0) {
        const line = buf.slice(0, i); buf = buf.slice(i + 2);
        const [tag, ...r] = line.split(' ');
        const rest = r.join(' ');
        log.push(rest);
        const ok = (extra = '') => sock.write(`${extra}${tag} OK done\r\n`);
        let m;
        if (/^LOGIN /.test(rest)) { if (rest === 'LOGIN "me@x.io" "pa\\"ss\\\\w"') ok(); else sock.write(`${tag} NO [AUTHENTICATIONFAILED] bad\r\n`); }
        else if (/^(EXAMINE|SELECT) /.test(rest)) ok('* 3 EXISTS\r\n');
        else if (rest === 'UID SEARCH UNSEEN') ok('* SEARCH 12 13\r\n');
        else if (rest === 'UID SEARCH ALL') ok('* SEARCH 11 12 13\r\n');
        else if (rest === 'UID SEARCH CHARSET UTF-8 X-GM-RAW "from:boss \\"x\\""') ok('* SEARCH 11 13\r\n');
        else if (rest === 'UID SEARCH CHARSET UTF-8 X-GM-RAW {5+}') { lit6 = tag; }
        else if (lit6 && rest === '' && line === 'çöp') { log.push(`literal:${line}`); sock.write(`* SEARCH\r\n${lit6} OK done\r\n`); lit6 = null; }
        else if (/^UID FETCH [\d,]+ \(UID FLAGS INTERNALDATE/.test(rest)) {
          let out = '';
          for (const u of rest.split(' ')[2].split(',')) out += `* ${u - 10} FETCH (UID ${u} FLAGS (${FLAGS[u]}) INTERNALDATE "10-Dec-2026 10:00:00 +0000" BODY[HEADER.FIELDS (FROM SUBJECT DATE)] ${lit(HDR[u])} BODYSTRUCTURE ${BS[u]})\r\n`;
          ok(out);
        } else if ((m = /^UID FETCH (\d+) \(UID BODY\.PEEK\[([\d.]+)\]<0\.2000>\)$/.exec(rest))) {
          ok(`* 1 FETCH (UID ${m[1]} BODY[${m[2]}]<0> ${lit(PART[m[1]])})\r\n`);
        } else if ((m = /^UID FETCH (\d+) \(UID RFC822\.SIZE\)$/.exec(rest))) {
          const sz = sizes[m[1]] ?? (RAW[m[1]] !== undefined ? Buffer.byteLength(RAW[m[1]]) : null);
          if (sz === null) ok();
          else ok(`* 1 FETCH (UID ${m[1]} RFC822.SIZE ${sz})\r\n`);
        } else if ((m = /^UID FETCH (\d+) \(UID BODY\.PEEK\[\]\)$/.exec(rest))) {
          if (RAW[m[1]] === undefined) ok();
          else ok(`* 1 FETCH (UID ${m[1]} BODY[] ${lit(RAW[m[1]])})\r\n`);
        } else if (rest === 'LIST "" "*"') ok('* LIST (\\HasNoChildren) "/" "INBOX"\r\n* LIST (\\HasNoChildren \\Trash) "/" "[Gmail]/&ANc-p Kutusu"\r\n' + (all ? '* LIST (\\HasNoChildren \\All) "/" "[Gmail]/T&APw-m Postalar"\r\n' : ''));
        else if (/^UID (MOVE|STORE) /.test(rest)) ok();
        else if (/^LOGOUT/.test(rest)) sock.end();
        else sock.write(`${tag} BAD what\r\n`);
      }
    });
  });
  return new Promise(res => server.listen(0, '127.0.0.1', () => res({ log, close: () => { server.close(); socks.forEach(x => x.destroy()); }, port: server.address().port })));
}

test('end to end: list, actions, login failure, nothing sensitive leaked', async () => {
  const s = await fakeServer();
  const env = { GMAIL_USER: 'me@x.io', GMAIL_PASSWORD: 'pa"ss\\w', GMAIL_IMAP_TEST: `127.0.0.1:${s.port}` };
  try {
    const r = await run(['list', '--max', '2'], env);
    assert.equal(r.code, 0);
    const j = JSON.parse(r.stdout);
    assert.deepEqual([j.total, j.unread], [3, 2]);
    assert.deepEqual(j.messages.map(m => m.uid), [13, 12]); // unread, newest first, capped
    assert.deepEqual(j.messages[0], { uid: 13, date: '2026-12-10T09:00:00.000Z', from: 'Boss <b@x.io>', subject: 'Urgent', unread: true, starred: true, snippet: 'Please call me' });
    assert.equal(j.messages[1].subject, 'Café');
    assert.equal(j.messages[1].snippet, 'Hello html');
    assert.equal(j.messages[1].starred, false);
    const all = JSON.parse((await run(['list', '--max', '10'], env)).stdout);
    assert.deepEqual(all.messages.map(m => [m.uid, m.unread, m.snippet]), [[13, true, 'Please call me'], [12, true, 'Hello html'], [11, false, 'Café plain']]);
    assert.equal(all.messages[2].from, 'Çöp <a@b.c>');
    assert.equal(JSON.parse((await run(['list', '--max', '10', '--unread-only', 'yes'], env)).stdout).messages.length, 2);
    assert.ok(s.log.some(l => /^EXAMINE /.test(l)) && !s.log.some(l => /^SELECT /.test(l) || /FETCH.*BODY\[/.test(l))); // read-only, PEEK only

    s.log.length = 0;
    assert.deepEqual(JSON.parse((await run(['trash'], env, { stdin: '12, 13\n' })).stdout), { ok: true, count: 2 });
    assert.ok(s.log.includes('UID MOVE 12,13 "[Gmail]/&ANc-p Kutusu"'));
    assert.deepEqual(JSON.parse((await run(['archive'], env, { stdin: '12' })).stdout), { ok: true, count: 1 });
    assert.ok(s.log.includes('UID STORE 12 +FLAGS.SILENT (\\Seen)') && s.log.includes('UID MOVE 12 "[Gmail]/T&APw-m Postalar"'));
    assert.ok(!s.log.some(l => /X-GM-LABELS/.test(l)));
    assert.equal(JSON.parse((await run(['important'], env, { stdin: '12' })).stdout).ok, true);
    assert.ok(s.log.includes('UID STORE 12 +FLAGS.SILENT (\\Seen \\Flagged)'));
    assert.equal(JSON.parse((await run(['read'], env, { stdin: '12' })).stdout).count, 1);
    assert.ok(!s.log.some(l => /EXPUNGE|DELETE/i.test(l)));

    s.log.length = 0; // archived mail from search: actions run in All Mail
    assert.deepEqual(JSON.parse((await run(['trash'], env, { stdin: '12 a7 a8' })).stdout), { ok: true, count: 3 });
    assert.deepEqual(s.log.filter(l => /^(SELECT|EXAMINE|UID MOVE)/.test(l)), ['SELECT "INBOX"', 'UID MOVE 12 "[Gmail]/&ANc-p Kutusu"', 'SELECT "[Gmail]/T&APw-m Postalar"', 'UID MOVE 7,8 "[Gmail]/&ANc-p Kutusu"']);
    s.log.length = 0;
    await run(['archive'], env, { stdin: 'a7' });
    assert.ok(s.log.includes('UID STORE 7 -X-GM-LABELS (\\Inbox)') && !s.log.some(l => /^UID MOVE/.test(l)));
    s.log.length = 0;
    assert.deepEqual(JSON.parse((await run(['inbox'], env, { stdin: '12 a7,a8' })).stdout), { ok: true, count: 3 });
    assert.deepEqual(s.log.filter(l => /^UID /.test(l)), ['UID STORE 7,8 +X-GM-LABELS (\\Inbox)']); // back to the Inbox; 12 is there already
    s.log.length = 0;
    await run(['important'], env, { stdin: 'a7' });
    assert.ok(s.log.includes('UID STORE 7 +FLAGS.SILENT (\\Seen \\Flagged)'));

    s.log.length = 0;
    const found = JSON.parse((await run(['search', '--query', 'from:boss "x"', '--max', '1'], env)).stdout);
    assert.equal(found.matches, 2);
    assert.deepEqual(found.messages.map(m => [m.uid, m.subject]), [['a13', 'Urgent']]); // newest first, All Mail uid form
    assert.ok(s.log.includes('EXAMINE "[Gmail]/T&APw-m Postalar"') && !s.log.some(l => /^SELECT /.test(l)));
    const r8 = await run(['search', '--query', 'çöp', '--max', '5'], env);
    assert.deepEqual(JSON.parse(r8.stdout).matches, 0);
    assert.ok(s.log.includes('literal:çöp'));

    const bad = await run(['read'], { ...env, GMAIL_PASSWORD: 'wrong' }, { stdin: '1' });
    assert.equal(bad.code, 1);
    assert.equal(JSON.parse(bad.stdout).error, 'Gmail request failed');
    assert.ok(!bad.stdout.includes('wrong') && !bad.stdout.includes('me@x.io'));
  } finally { s.close(); }
});

test('end to end: get and attachment', async () => {
  const s = await fakeServer();
  const env = { GMAIL_USER: 'me@x.io', GMAIL_PASSWORD: 'pa"ss\\w', GMAIL_IMAP_TEST: `127.0.0.1:${s.port}` };
  const hasPdf = fs.existsSync('/usr/bin/pdftotext');
  try {
    const r = await run(['get', '--uid', '14'], env);
    assert.equal(r.code, 0);
    assert.ok(Buffer.byteLength(r.stdout) < 60000);
    const j = JSON.parse(r.stdout);
    assert.equal(j.uid, 14);
    assert.equal(j.date, '2026-12-10T11:30:00.000Z');
    assert.equal(j.from, 'Çöp <a@b.c>');
    assert.equal(j.to, 'Me <me@x.io>');
    assert.equal(j.cc, 'Boss <boss@x.io>, Other <o@x.io>');
    assert.equal(j.subject, 'Fatura Café');
    assert.equal(j.text, PLAIN_TEXT);
    assert.equal(j.textTruncated, false);
    assert.deepEqual(j.attachments.map(a => [a.index, a.filename, a.type, a.size]), [
      [1, 'invoice-42.pdf', 'application/pdf', Buffer.from(PDF_BYTES, 'latin1').length],
      [2, 'rapor Çöp.csv', 'text/csv', Buffer.byteLength(CSV_TEXT)],
    ]);
    if (hasPdf) assert.match(j.attachments[0].text, /Invoice 42/);
    assert.equal(j.attachments[0].textTruncated, undefined);
    assert.equal(j.attachments[1].textTruncated, true);
    assert.ok(CSV_TEXT.startsWith(j.attachments[1].text));
    assert.ok(s.log.some(l => /^EXAMINE /.test(l)) && !s.log.some(l => /^SELECT /.test(l)));
    assert.ok(s.log.includes('UID FETCH 14 (UID RFC822.SIZE)'));
    assert.ok(s.log.includes('UID FETCH 14 (UID BODY.PEEK[])'));
    assert.ok(!s.log.some(l => /FETCH.*BODY\[/.test(l))); // body is fetched with PEEK only

    const a = JSON.parse((await run(['attachment', '--uid', '14', '--index', '2'], env)).stdout);
    assert.deepEqual(Object.keys(a), ['uid', 'index', 'filename', 'type', 'offset', 'text', 'nextOffset']);
    assert.equal(a.filename, 'rapor Çöp.csv');
    assert.equal(a.offset, 0);
    assert.equal(a.nextOffset, 40000);
    assert.equal(a.text.length, 40000);
    const b = JSON.parse((await run(['attachment', '--uid', '14', '--index', '2', '--offset', '40000'], env)).stdout);
    assert.equal(b.offset, 40000);
    assert.equal(b.nextOffset, null);
    assert.equal(a.text + b.text, CSV_TEXT);
    const p = JSON.parse((await run(['attachment', '--uid', '14', '--index', '1'], env)).stdout);
    assert.equal(p.filename, 'invoice-42.pdf');
    assert.equal(p.nextOffset, null);
    if (hasPdf) assert.match(p.text, /Invoice 42/);

    const big = JSON.parse((await run(['get', '--uid', '15'], env)).stdout);
    assert.equal(big.text.length, 20000);
    assert.equal(big.textTruncated, true);
    assert.deepEqual(big.attachments, []);

    const nested = JSON.parse((await run(['get', '--uid', '16'], env)).stdout);
    assert.equal(nested.text, 'plain last part survives'); // final nested part survives a closing boundary at EOF

    const utf = await run(['get', '--uid', '18'], env);
    assert.ok(Buffer.byteLength(utf.stdout) <= 60000);
    const uj = JSON.parse(utf.stdout);
    assert.equal(uj.text, 'Gövde 😀');
    assert.equal(uj.attachments[0].filename.length, 200);
    assert.equal(uj.attachments[0].textTruncated, true);
    let off = 0, got = '';
    for (;;) {
      const pr = await run(['attachment', '--uid', '18', '--index', '1', '--offset', String(off)], env);
      assert.ok(Buffer.byteLength(pr.stdout) <= 60000);
      const pg = JSON.parse(pr.stdout);
      assert.ok(pg.text.length <= 40000);
      assert.equal(pg.offset, off);
      got += pg.text;
      if (pg.nextOffset === null) break;
      assert.equal(pg.nextOffset, off + pg.text.length);
      off = pg.nextOffset;
    }
    assert.equal(got, LONG_FULL);
    assert.ok(off > 0);

    const many = JSON.parse((await run(['get', '--uid', '19'], env)).stdout);
    assert.equal(many.attachments.length, 50);
    assert.equal(many.attachments[49].index, 50);
    assert.equal(many.moreAttachments, 5);

    const deep = JSON.parse((await run(['get', '--uid', '20'], env)).stdout);
    assert.equal(deep.text, '');
    assert.match(deep.note, /truncated/);
    const over = JSON.parse((await run(['get', '--uid', '21'], env)).stdout);
    assert.match(over.note, /truncated/);
    assert.equal(over.attachments.length, 50);
    assert.equal(over.moreAttachments, 249);
  } finally { s.close(); }
});

test('get refuses messages over 25 MB using RFC822.SIZE before fetching the body', async () => {
  const size = 25 * 1024 * 1024 + 1;
  const s = await fakeServer({ sizes: { 17: size } });
  const env = { GMAIL_USER: 'me@x.io', GMAIL_PASSWORD: 'pa"ss\\w', GMAIL_IMAP_TEST: `127.0.0.1:${s.port}` };
  try {
    const r = await run(['get', '--uid', '17'], env);
    assert.equal(r.code, 1);
    assert.deepEqual(JSON.parse(r.stdout), { error: 'message too large', size });
    assert.ok(s.log.includes('UID FETCH 17 (UID RFC822.SIZE)'));
    assert.ok(!s.log.some(l => /^UID FETCH 17 \(UID BODY/.test(l)));
  } finally { s.close(); }
});

test('htmlToText is linear on pathological input', () => {
  for (const input of ['<'.repeat(300000), '<a '.repeat(100000), '<script>'.repeat(30000)]) {
    const t0 = Date.now();
    const out = htmlToText(input);
    assert.equal(typeof out, 'string');
    assert.ok(Date.now() - t0 < 1000);
  }
});

test('bad input exits 2 before connecting; connection errors exit 1', async () => {
  const env = { GMAIL_USER: 'u', GMAIL_PASSWORD: 'p', GMAIL_IMAP_TEST: '127.0.0.1:1' };
  const bads = [[['trash'], 'abc'], [['trash'], ''], [['list'], ''], [['list', '--max', '101'], ''], [['nope'], ''],
    [['get'], ''], [['get', '--uid', 'x'], ''], [['get', '--uid', '1', '--max', '2'], ''],
    [['attachment', '--uid', '1'], ''], [['attachment', '--uid', '1', '--index', '0'], ''],
    [['attachment', '--uid', '1', '--index', '1', '--offset', 'x'], '']];
  for (const [argv, stdin] of bads) assert.equal((await run(argv, env, { stdin })).code, 2);
  assert.equal((await run(['read'], { GMAIL_USER: 'u' }, { stdin: '1' })).code, 2);
  assert.equal((await run(['read'], { ...env, GMAIL_USER: 'a\r\nb' }, { stdin: '1' })).code, 2);
  const r = await run(['read'], env, { stdin: '1' }); // nothing listens on port 1
  assert.equal(r.code, 1);
  assert.equal(JSON.parse(r.stdout).error, 'Gmail request failed');
});

test('archive without an \\All mailbox fails instead of reporting success', async () => {
  const s = await fakeServer({ all: false });
  try {
    const r = await run(['archive'], { GMAIL_USER: 'me@x.io', GMAIL_PASSWORD: 'pa"ss\\w', GMAIL_IMAP_TEST: `127.0.0.1:${s.port}` }, { stdin: '12' });
    assert.equal(r.code, 1);
    assert.match(JSON.parse(r.stdout).detail, /no All mailbox/);
    assert.ok(!s.log.some(l => /^UID MOVE/.test(l)));
  } finally { s.close(); }
});
