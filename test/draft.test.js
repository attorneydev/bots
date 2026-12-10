import test from 'node:test';
import assert from 'node:assert/strict';
import { extractDraft, stripDraft, proposalView } from '../public/draft.js';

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

test('extractDraft: new fields; old drafts still valid', () => {
  const d = extractDraft(blk({ name: 'a', displayName: 'Ay', persona: 'Calm.', responsibilities: ['x', 'y'], project: 'p1' }));
  assert.deepEqual(d.responsibilities, ['x', 'y']);
  assert.equal(extractDraft(blk({ name: 'old', description: 'd', instructions: 'i' })).name, 'old');
});
test('stripDraft removes the block, keeps the summary', () => {
  assert.equal(stripDraft('Summary.\n\n' + blk({ name: 'a' }) + '\nPress Approve.'), 'Summary.\n\nPress Approve.');
  assert.equal(stripDraft('plain'), 'plain');
  assert.equal(stripDraft(blk({ name: 'a' })), '');
});
test('proposalView: defaults and project lookup', () => {
  const v = proposalView({ name: 'a', project: 'p1' }, [{ id: 'p1', name: 'Proj' }]);
  assert.deepEqual([v.displayName, v.engine, v.project, v.timeout], ['a', 'Claude · Opus · medium', 'Proj', '30 min']);
  const w = proposalView({ name: 'a', displayName: 'Ay', model: 'haiku', effort: 'low', timeoutMin: 5, responsibilities: [' x ', 3, ''] });
  assert.deepEqual([w.displayName, w.engine, w.project, w.timeout, w.responsibilities], ['Ay', 'Claude · Haiku · low', 'None', '5 min', ['x']]);
});
