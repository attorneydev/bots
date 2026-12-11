import test from 'node:test';
import assert from 'node:assert/strict';
import net from 'node:net';
import { parseArgs, parseUids, validate, decodeWords, parseHeaders, bodyText, extract, tokenize, pickPart, run } from '../opt/tools/gmail.mjs';

test('parseUids and validate', () => {
  assert.deepEqual(parseUids('1, 2\n3 3,40'), [1, 2, 3, 40]);
  for (const bad of ['', '  ', '1;2', 'a', '-1', '1.5', '12345678901']) assert.throws(() => parseUids(bad), /uids|1-300/);
  assert.throws(() => parseUids(Array.from({ length: 301 }, (_, i) => i + 1).join(' ')), /1-300/);
  assert.equal(parseUids(Array.from({ length: 300 }, (_, i) => i + 1).join(' ')).length, 300);
  assert.deepEqual(validate('list', { max: '5' }), { max: 5, unreadOnly: false });
  assert.deepEqual(validate('list', { max: '100', 'unread-only': 'yes' }), { max: 100, unreadOnly: true });
  for (const max of [undefined, '0', '101', 'x', '1000']) assert.throws(() => validate('list', { max }), /max/);
  assert.throws(() => validate('list', { max: '1', 'unread-only': 'maybe' }), /unread-only/);
  assert.throws(() => validate('trash', { x: '1' }, '1'), /unknown option/);
  assert.throws(() => validate('delete', {}), /usage/);
  assert.throws(() => parseArgs(['list', '--max']));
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

function fakeServer({ all = true } = {}) {
  const log = [];
  const socks = new Set();
  const server = net.createServer(sock => {
    socks.add(sock);
    let buf = '';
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
        else if (/^UID FETCH [\d,]+ \(UID FLAGS INTERNALDATE/.test(rest)) {
          let out = '';
          for (const u of rest.split(' ')[2].split(',')) out += `* ${u - 10} FETCH (UID ${u} FLAGS (${FLAGS[u]}) INTERNALDATE "10-Dec-2026 10:00:00 +0000" BODY[HEADER.FIELDS (FROM SUBJECT DATE)] ${lit(HDR[u])} BODYSTRUCTURE ${BS[u]})\r\n`;
          ok(out);
        } else if ((m = /^UID FETCH (\d+) \(UID BODY\.PEEK\[([\d.]+)\]<0\.2000>\)$/.exec(rest))) {
          ok(`* 1 FETCH (UID ${m[1]} BODY[${m[2]}]<0> ${lit(PART[m[1]])})\r\n`);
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

    const bad = await run(['read'], { ...env, GMAIL_PASSWORD: 'wrong' }, { stdin: '1' });
    assert.equal(bad.code, 1);
    assert.equal(JSON.parse(bad.stdout).error, 'Gmail request failed');
    assert.ok(!bad.stdout.includes('wrong') && !bad.stdout.includes('me@x.io'));
  } finally { s.close(); }
});

test('bad input exits 2 before connecting; connection errors exit 1', async () => {
  const env = { GMAIL_USER: 'u', GMAIL_PASSWORD: 'p', GMAIL_IMAP_TEST: '127.0.0.1:1' };
  for (const [argv, stdin] of [[['trash'], 'abc'], [['trash'], ''], [['list'], ''], [['list', '--max', '101'], ''], [['nope'], '']]) assert.equal((await run(argv, env, { stdin })).code, 2);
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
