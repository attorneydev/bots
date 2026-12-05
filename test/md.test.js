import test from 'node:test';
import assert from 'node:assert/strict';
import { renderMarkdown } from '../public/md.js';

test('md escapes html and drops javascript: links', () => {
  const a = renderMarkdown('<img src=x onerror=alert(1)>');
  assert.ok(a.includes('&lt;img') && !a.includes('<img'));
  assert.ok(!renderMarkdown('[x](javascript:alert(1))').includes('href'));
  assert.ok(!renderMarkdown('[x](JaVa&#115;cript:alert(1))').includes('href'));
  assert.match(renderMarkdown('[x](https://a.com/?q=1&r="2")'), /<a href="https:\/\/a\.com\/\?q=1&amp;r=&quot;2&quot;"[^>]*>x<\/a>/);
  const t = renderMarkdown('| a | b |\n|---|---|\n| 1 | 2 |');
  assert.ok(t.includes('<table>'));
  assert.equal(t.match(/<th>/g).length, 2);
  const c = renderMarkdown('```\n<b>\n```');
  assert.match(c, /<pre>.*&lt;b&gt;.*<\/pre>/s);
});

test('md basic formatting', () => {
  assert.match(renderMarkdown('**b** *i* `c`'), /<strong>b<\/strong> <em>i<\/em> <code>c<\/code>/);
  assert.match(renderMarkdown('## T'), /<h2>T<\/h2>/);
  assert.match(renderMarkdown('- a\n- b'), /<ul><li>a<\/li><li>b<\/li><\/ul>/);
  assert.match(renderMarkdown('1. a\n2. b'), /<ol><li>a<\/li><li>b<\/li><\/ol>/);
  assert.ok(!renderMarkdown('`**x**`').includes('<strong>'));
});

test('md link with * in url keeps href intact; bare --- is not a table', () => {
  const a = renderMarkdown('[x](https://a.com/*b*c) *i*');
  assert.ok(a.includes('href="https://a.com/*b*c"') && a.includes('<em>i</em>'));
  assert.ok(!renderMarkdown('a | b\n---').includes('<table>'));
});
