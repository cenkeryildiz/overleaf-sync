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
  const starting = agent.start(); await new Promise(r => setTimeout(r)); p.on[0]({ ev: 'ready' }); await starting; assert.equal(agent.state.on, true); assert.deepEqual(p.sent.splice(0), [{ op: 'agent_serve' }]);
  const call = (id, tool, args = {}) => p.on[0]({ ev: 'call', id, client: 'c', agent: 'A', tool, args }); const wait = () => new Promise(r => setTimeout(r, 5));
  call(1, 'list_projects'); call(2, 'constructor'); call(3, 'list_projects', { x: 1 }); await wait();
  assert.deepEqual(p.sent, [{ id: 1, result: { id: 1 } }, { id: 2, error: 'Unknown tool' }, { id: 3, error: 'Unknown argument' }].sort((a, b) => p.sent.findIndex(m => m.id === a.id) - p.sent.findIndex(m => m.id === b.id)));
  reason = 'ended'; call(4, 'list_projects'); await wait(); assert.deepEqual(p.sent.at(-1), { id: 4, error: 'ended' });
  agent.stop(); assert.equal(p.closed, true); const n = p.sent.length; call(5, 'list_projects'); await wait(); assert.equal(p.sent.length, n);
});

test('policy refuses unknown tools, malformed arguments, forged sources and cleans the agent name (latex-core, same answers as the helper)', async () => {
  const port = { sent: [], on: [], onMessage: { addListener(f) { port.on.push(f); } }, onDisconnect: { addListener() {} }, disconnect() {}, postMessage(m) { port.sent.push(m); } };
  const agent = createAgent({ info: () => ({ id: 1 }) }, { blocked: async () => '', connect: () => port, tools: { suggest_create: (_, args, signal, who) => who } });
  const starting = agent.start(); await new Promise(r => setTimeout(r)); port.on[0]({ ev: 'ready' }); await starting;
  const calls = [[1, 'approve_suggestion', {}], [2, 'suggest_create', { path: '../x', content: 'a' }], [3, 'suggest_create', { path: 'a.tex', content: 'a\0' }], [4, 'read_file', { path: 'a', from_line: 0 }],
    [5, 'suggest_create', { path: 'a.tex', content: 'ok' }]];
  for (const [id, tool, args] of calls) port.on[0]({ ev: 'call', id, client: 'c', agent: ' Cla\u200bude\u0007 ', tool, args });
  await new Promise(r => setTimeout(r, 20));
  const answer = id => port.sent.find(m => m.id === id);
  assert.deepEqual([1, 2, 3, 4].map(id => answer(id).error), ['Unknown tool', 'Invalid path', 'Invalid content', 'Invalid from_line']);
  assert.equal(answer(5).result.agent, 'Claude');
  assert.equal(validSource('a:\u202eX'), false); assert.equal(validSource('a:Codex'), true); assert.equal(validSource('b'), false);
});

test('TEMPORARY agent chat: refused when not shared; sends under the agent name; reads only newer messages', async () => {
  const port = { sent: [], on: [], onMessage: { addListener(f) { port.on.push(f); } }, onDisconnect: { addListener() {} }, disconnect() {}, postMessage(m) { port.sent.push(m); } };
  let room = null; const log = [{ by: 'Ann', at: 0, text: 'hello' }];
  const agent = createAgent({ info: () => ({ id: 1 }), chat: () => room }, { blocked: async () => '', connect: () => port });
  const starting = agent.start(); await new Promise(r => setTimeout(r)); port.on[0]({ ev: 'ready' }); await starting;
  const call = async (id, tool, args) => { port.on[0]({ ev: 'call', id, client: 'c', agent: 'Claude', tool, args }); await new Promise(r => setTimeout(r, 10)); return port.sent.find(m => m.id === id); };
  assert.match((await call(1, 'read_chat', {})).error, /not shared/);
  room = { view: () => ({ chat: log }), submit: item => { assert.equal(item.k, 'chat'); log.push({ by: 'Bob', at: 1, text: item.text }); } };
  assert.equal((await call(2, 'send_chat', { text: 'ready on Mac B' })).result.sent, true);
  const read = (await call(3, 'read_chat', { since: 1 })).result;
  assert.deepEqual(read.messages.map(m => [m.n, m.by, m.text]), [[2, 'Bob', '[Claude] ready on Mac B']]); assert.equal(read.last, 2);
  assert.equal((await call(4, 'send_chat', { text: '' })).error, 'Invalid text');
});

// AG-07: history in the project ZIP. The worker is run here as it runs in the extension, on ZIPs made by projectZip.
globalThis.self = globalThis; const answers = []; globalThis.postMessage = message => answers.push(message);
await import('../runtime/chrome-extension/zip-worker.mjs');
const importZip = async blob => { answers.length = 0; await globalThis.onmessage({ data: [new File([blob], 'p.zip')] }); return answers[0]; };
const digestOf = async text => [...new Uint8Array(await crypto.subtle.digest('SHA-256', new TextEncoder().encode(text)))].map(b => b.toString(16).padStart(2, '0')).join('');
const HISTORY = '.latex-local/history.json';

test('a ZIP carries the history as one member and import hands it back without making it a file', async () => {
  const { projectZip } = await import('../runtime/browser-recovery/project-zip.mjs'), text = 'Hello 😀\n', record = JSON.stringify({ entries: [{ path: 'main.tex' }], authorship: [] });
  const files = [{ path: 'main.tex', content: text }, { path: 'img.bin', data: 'AAEC' }];
  const got = await importZip(await projectZip(files, record));
  assert.deepEqual(got.resources.map(r => r.path), ['main.tex', 'img.bin']); assert.deepEqual(got.folders, []); assert.equal(got.resources[0].content, text); assert.deepEqual(got.history, JSON.parse(record));
  const none = await importZip(await projectZip(files)); assert.equal(none.history, undefined); assert.equal(none.resources.length, 2);
  const blocked = await projectZip([...files, { path: HISTORY, content: 'mine' }], record); const mine = await importZip(blocked); assert.equal(mine.history, undefined); assert.equal(mine.resources.length, 2); // a project file of that name is kept at export, and read back as no history
});

test('a malformed or oversized history member is ignored and the project still imports', async () => {
  const { projectZip } = await import('../runtime/browser-recovery/project-zip.mjs'), main = { path: 'main.tex', content: 'x\n' };
  for (const [what, member] of [['not JSON', 'not json {'], ['bad UTF-8', null], ['too large', '"' + 'a'.repeat(13 * 1024 * 1024) + '"'], ['deep', '['.repeat(200000)]]) {
    const files = [main, member === null ? { path: HISTORY, data: '/w==' } : { path: HISTORY, content: member }];
    const got = await importZip(await projectZip(files)); assert.deepEqual(got.resources.map(r => r.path), ['main.tex'], what); assert.equal(got.history, undefined, what); assert.equal(got.error, undefined, what);
  }
  const folder = await importZip(await projectZip([main, { path: '.latex-local/other.txt', content: 'k' }])); assert.deepEqual(folder.resources.map(r => r.path), ['main.tex', '.latex-local/other.txt']); // only the one reserved name is special
});

test('only history that fits the project is restored; nothing in it is trusted', async () => {
  const { clean } = await import('../runtime/chrome-extension/history.mjs'), text = 'AB\nCD\n', files = [{ path: 'main.tex', doc: 'newdoc', content: text }, { path: 'b.png', data: 'AA==' }];
  const entry = (extra = {}) => ({ doc: 'old', path: 'main.tex', time: 5, end: 6, source: { kind: 'a', agent: 'Claude Code', approver: 'You' }, state: 'saved', changes: [{ at: 0, del: '', ins: 'AB' }], ...extra });
  const row = async (extra = {}) => ({ doc: 'old', path: 'main.tex', digest: await digestOf(text), spans: [[3, 'd'], [3, 'a:Claude Code']], ...extra });
  const good = await clean({ entries: [entry(), entry({ event: 'created', to: 'x.tex', compacted: true, changes: [] })], authorship: [await row()] }, files);
  assert.deepEqual(good.heads, [{ doc: 'newdoc', digest: await digestOf(text), spans: [[3, 'd'], [3, 'a:Claude Code']] }]); assert.equal(good.entries.length, 2); assert.equal(good.entries[0].doc, 'newdoc'); assert.deepEqual(good.entries[1], { ...entry({ event: 'created', to: 'x.tex', compacted: true, changes: [] }), doc: 'newdoc' });
  const hostile = [{ ...entry(), source: { kind: 'x' } }, entry({ source: { kind: 'a', agent: 'x‮y' } }), entry({ state: 'saved!' }), entry({ time: 'now' }), entry({ end: -1 }), entry({ event: 'wipe' }), entry({ changes: [{ at: -1, del: '', ins: '' }] }),
    entry({ changes: [{ at: 0, del: '', ins: 'x'.repeat(30000) }] }), entry({ path: '../../x' }), entry({ path: 'a\\b' }), null, 7, entry({ source: { kind: 'd', by: 'a'.repeat(300) } }), { ...entry(), __proto__: { kind: 'd' } }];
  assert.equal((await clean({ entries: hostile, authorship: [] }, files)).entries.length, 1); // only the last, whose own fields are fine
  for (const bad of [{ spans: [[3, 'd']] }, { spans: [[6, 'zz']] }, { spans: [[-1, 'd'], [7, 'd']] }, { digest: await digestOf('other') }, { path: 'b.png' }, { path: '../main.tex' }]) assert.deepEqual((await clean({ entries: [], authorship: [await row(bad)] }, files)).heads, []);
  for (const bad of [null, [], 'x', { entries: {}, authorship: [] }, { entries: [], authorship: 3 }]) assert.deepEqual(await clean(bad, files), { entries: [], heads: [] });
});
