import test from 'node:test';
import assert from 'node:assert/strict';
import { extractDraft } from '../public/draft.js';

const blk = o => '```bot-draft\n' + (typeof o === 'string' ? o : JSON.stringify(o)) + '\n```';

test('extractDraft: one block', () => {
  assert.deepEqual(extractDraft('Tamam.\n\n' + blk({ name: 'a' }) + '\nDüğmeye bas.'), { name: 'a' });
});
test('extractDraft: two blocks -> last', () => {
  assert.equal(extractDraft(blk({ name: 'a' }) + '\n' + blk({ name: 'b' })).name, 'b');
});
test('extractDraft: bad JSON, none, non-object', () => {
  assert.equal(extractDraft(blk('{ nope')), null);
  assert.equal(extractDraft('```json\n{"name":"a"}\n```'), null);
  assert.equal(extractDraft(blk('[1]')), null);
  assert.equal(extractDraft(undefined), null);
});
