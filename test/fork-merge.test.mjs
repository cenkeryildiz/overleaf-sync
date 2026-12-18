// S4-06: a room fork keeps this group's text and offers it through the copy merge plan with no stored base.
import test from 'node:test';
import assert from 'node:assert/strict';
import { run } from '../runtime/chrome-extension/core.mjs';
import { Replica } from '../runtime/chrome-extension/p2p-replica.mjs';
import { sha256 } from '../runtime/chrome-extension/lan-transfer.mjs';

const side = async files => Object.fromEntries(await Promise.all(Object.entries(files).map(async ([path, text]) => [path, { sha256: await sha256(new TextEncoder().encode(text)), text }])));

test('catch-up on a diverged document returns this member\'s text with the path', async () => {
  const replica = new Replica({ name: 'me', limits: { wait: 500 } });
  replica.docs.set('main.tex', { text: 'ours', v: 3, at: 'me.3', base: 'b0', spans: [], log: [{ v: 2, id: 'me.2' }, { v: 3, id: 'me.3' }], bytes: 0 });
  const session = { send: async m => { if (m.k === 'join') queueMicrotask(() => replica.tap({ t: 'doc', path: m.path, v: 3, text: 'theirs', at: 'other.3' }, session)); } };
  const out = await replica.catchUp(session);
  assert.deepEqual(out.diverged, ['main.tex']);
  assert.deepEqual(out.forked, [{ path: 'main.tex', text: 'ours' }]);
});

test('the fork merge never overwrites the room: same text needs nothing, different text keeps both, other files untouched', async () => {
  const NO_BASE = '0'.repeat(64);
  const mine = await side({ 'main.tex': 'group A wrote this\n', 'same.tex': 'equal\n' });
  const theirs = await side({ 'main.tex': 'group B wrote that\n', 'same.tex': 'equal\n', 'other.tex': 'only in the room\n' });
  const base = { 'main.tex': { sha256: NO_BASE }, 'same.tex': { sha256: NO_BASE } };
  const plan = run('ot.copy_merge', { base, mine, theirs });
  assert.ok(plan.ops.every(op => op.kind === 'put'), JSON.stringify(plan.ops)); // nothing edited in place, nothing removed
  assert.ok(plan.ops.every(op => op.path !== 'main.tex' && op.path !== 'other.tex' && op.path !== 'same.tex'));
  const both = plan.conflicts.filter(c => c.kind === 'both-changed');
  assert.deepEqual(both.map(c => c.path), ['main.tex']);
  assert.equal(plan.ops.length, 1); assert.equal(plan.ops[0].path, both[0].mine); assert.equal(plan.ops[0].of, 'main.tex');
});
