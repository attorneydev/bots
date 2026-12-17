import { test } from 'node:test';
import assert from 'node:assert/strict';
import { conversationHandoff } from '../lib/handoff.js';

const done = (id, prompt, resultText = '') => ({
  id, trigger: 'chat', status: 'done', prompt, resultText: resultText || null,
});
const live = (id, prompt, status = 'queued') => ({ id, trigger: 'chat', status, prompt });

test('conversation handoff carries visible user and assistant turns in order', () => {
  const runs = [
    done('r1', 'first question', 'first answer'),
    done('r2', 'second question', 'second answer'),
  ];
  const out = conversationHandoff(runs, run => run.prompt);
  assert.match(out, /Conversation handoff \(provider switch\)/);
  assert.match(out, /\[Historical user; user_message; run=r1\]\nfirst question/);
  assert.match(out, /\[Historical assistant; assistant_message; run=r1\]\nfirst answer/);
  assert.ok(out.indexOf('first question') < out.indexOf('first answer'));
  assert.ok(out.indexOf('first answer') < out.indexOf('second question'));
  assert.ok(out.indexOf('second question') < out.indexOf('second answer'));
});

test('conversation handoff skips unfinished runs and failed replies', () => {
  const runs = [
    done('r1', 'real question', 'real answer'),
    live('r2', 'waiting question'),
    { id: 'r3', trigger: 'chat', status: 'error', prompt: 'broken', error: 'boom' },
    { id: 'r4', trigger: 'resume', parentId: 'r1', status: 'done', prompt: 'You were interrupted', resultText: 'resumed answer' },
  ];
  const out = conversationHandoff(runs, run => run.prompt);
  assert.match(out, /real question/);
  assert.match(out, /broken/);
  assert.match(out, /resumed answer/);
  assert.doesNotMatch(out, /waiting question|You were interrupted/);
});

test('conversation handoff strips attachments and credentials', () => {
  const runs = [
    done('r1', 'Look at this\n\nAttached (read with the Read tool; deleted after 7 days, copy what you need to keep):\n- /srv/secret/photo.png', 'token sk-abcdefghijklmnopqrstuvwxyz123456 leaked'),
  ];
  const out = conversationHandoff(runs, run => run.prompt);
  assert.match(out, /Look at this/);
  assert.doesNotMatch(out, /read with the Read tool|photo\.png|sk-abcdefghijklmnopqrstuvwxyz123456/);
  assert.match(out, /\[credential removed\]/);
});

test('conversation handoff keeps the newest turns when over budget', () => {
  const runs = [];
  for (let i = 0; i < 80; i++) runs.push(done(`r${i}`, `question ${i} ${'x'.repeat(1200)}`, `answer ${i} ${'y'.repeat(1200)}`));
  const out = conversationHandoff(runs, run => run.prompt);
  assert.ok(Buffer.byteLength(out) <= 64 * 1024);
  assert.match(out, /omitted for length/);
  assert.match(out, /question 79/);
  assert.doesNotMatch(out, /question 0 /);
});
