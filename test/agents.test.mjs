// SPDX-License-Identifier: AGPL-3.0-only
import assert from 'node:assert/strict';
import { test } from 'node:test';
import { splice, applyOps, checked, total, validSource } from '../runtime/chrome-extension/authorship.mjs';
import { logErrors } from '../runtime/chrome-extension/agent-pdf.mjs';
import { createAgent } from '../runtime/chrome-extension/agent.mjs';

test('authorship spans equal a per-character record for random edits', () => {
  let seed = 7; const random = n => (seed = (seed * 1103515245 + 12345) >>> 0) % n;
  let keys = [], spans = [];
  for (let i = 0; i < 4000; i++) {
    const at = random(keys.length + 1), removed = random(Math.min(6, keys.length - at) + 1), added = random(7), key = ['d', 'a:X', 'u'][random(3)];
    keys.splice(at, removed, ...Array(added).fill(key)); spans = splice(spans, at, removed, added, key);
    assert.deepEqual(spans.flatMap(([n, k]) => Array(n).fill(k)), keys);
  }
  assert.equal(total(spans), keys.length); assert.ok(checked(spans, keys.length)); assert.equal(checked(spans, keys.length + 1), null);
  assert.deepEqual(applyOps([[3, 'b']], [{ p: 1, i: 'xy' }, { p: 0, d: 'a' }], 'a:X'), [[2, 'a:X'], [2, 'b']]);
  for (const bad of [undefined, null, 'x', 'a:', 'a:\u200b', 'b', 'u', 'a:' + 'n'.repeat(81)]) assert.equal(validSource(bad), false);
});

test('log errors name the project file and line', () => {
  const paths = ['main.tex', 'sections/two.tex'];
  assert.deepEqual(logErrors('(./main.tex (./sections/two.tex\n! Undefined control sequence.\nl.4 \\nope\n        x\n) )', paths), [{ file: 'sections/two.tex', line: 4, message: 'Undefined control sequence.' }]);
  assert.deepEqual(logErrors('(./main.tex (./sections/two.tex) (/usr/x/article.cls)\n! Missing $ inserted.\nl.9 a_b\n', paths)[0], { file: 'main.tex', line: 9, message: 'Missing $ inserted.' });
  assert.deepEqual(logErrors('./sections/two.tex:12: Undefined control sequence.\n', paths)[0], { file: 'sections/two.tex', line: 12, message: 'Undefined control sequence.' });
  assert.equal(logErrors('/private/elsewhere.sty:3: Bad\n', paths)[0].file, undefined);
});

test('access off, refused or ended answers nothing', async () => {
  const port = () => { const on = []; return { sent: [], on, onMessage: { addListener: f => on.push(f) }, onDisconnect: { addListener() {} }, disconnect() { this.closed = true; }, postMessage(m) { this.sent.push(m); } }; };
  let reason = 'no', p = port(); const agent = createAgent({ info: () => ({ id: 1 }) }, { blocked: async () => reason, connect: () => p });
  await assert.rejects(agent.start(), /no/); reason = '';
  const starting = agent.start(); await new Promise(r => setTimeout(r)); p.on[0]({ ev: 'ready' }); await starting; assert.equal(agent.state.on, true);
  const call = (id, tool, args = {}) => p.on[0]({ ev: 'call', id, client: 'c', agent: 'A', tool, args }); const wait = () => new Promise(r => setTimeout(r, 5));
  call(1, 'list_projects'); call(2, 'constructor'); call(3, 'list_projects', { x: 1 }); await wait();
  assert.deepEqual(p.sent, [{ id: 1, result: { id: 1 } }, { id: 2, error: 'Unknown tool' }, { id: 3, error: 'Unknown argument' }].sort((a, b) => p.sent.findIndex(m => m.id === a.id) - p.sent.findIndex(m => m.id === b.id)));
  reason = 'ended'; call(4, 'list_projects'); await wait(); assert.deepEqual(p.sent.at(-1), { id: 4, error: 'ended' });
  agent.stop(); assert.equal(p.closed, true); const n = p.sent.length; call(5, 'list_projects'); await wait(); assert.equal(p.sent.length, n);
});
