// SPDX-License-Identifier: AGPL-3.0-only
// GH-04: discovery, safe open and immutable links, against a fake GitHub account (the helper's own rules are tested in native/src/github/tests/bind_tests.rs).
import test from 'node:test';
import assert from 'node:assert/strict';
import { findProjects, openRow, openSeparate, githubProjects, deleteRow } from '../runtime/chrome-extension/github-open.mjs';
import vm from 'node:vm';
import { readFileSync } from 'node:fs';
import { webcrypto } from 'node:crypto';
import * as core from '../runtime/browser-recovery/core.mjs';
import { fakeAccount, fakeStore } from './fixtures/github-fake-account.mjs';
import { removeProject, removeDialog, zipBytes, saveFirst, unsavedChanges } from '../runtime/chrome-extension/github-remove.mjs';
import { buildSnapshot } from '../runtime/chrome-extension/github-snapshot.mjs';
import { projectZip } from '../runtime/browser-recovery/project-zip.mjs';

const Q = '11111111-1111-4111-8111-111111111111', R = '22222222-2222-4222-8222-222222222222', LOCAL = '33333333-3333-4333-8333-333333333333';
const BINARY = Buffer.from([0, 1, 2, 255, 254]).toString('base64');
const source = (text = 'Hello shared\n') => ({ main: 'main.tex', compiler: 'xelatex', folders: ['empty'], files: [{ path: 'main.tex', content: text }, { path: 'figs/a.bin', data: BINARY }],
  history: JSON.stringify({ entries: [] }), pdf: null });
const local = (id, text = 'Hello shared\n') => ({ id, name: 'mine', main: 'main.tex', compiler: 'xelatex', folders: ['empty'], files: [{ path: 'main.tex', content: text }, { path: 'figs/a.bin', data: BINARY }] });
const row = async (account, store, id) => (await findProjects(account, store)).rows.find(r => r.entry.repository_id === id);
const native = { scripts: [] };

test('a new computer discovers an invited project and opens it as a new local copy, linked by ids, with everyone else offline', async () => {
  const account = fakeAccount(), store = fakeStore();
  await account.add({ id: 10, name: 'grace/paper', project: Q, source: source() });
  await account.add({ id: 11, name: 'grace/notes', project: R, marker: { version: 2 } }); // a newer schema
  const { rows } = await findProjects(account, store);
  assert.deepEqual(rows.map(r => [r.entry.full_name, r.action]), [['grace/paper', 'open_copy'], ['grace/notes', 'inspect']]);
  const done = await openRow(account, store, native, rows[0]);
  assert.deepEqual([done.action, done.id, done.linkError], ['open_copy', Q, undefined]);
  const opened = store.all.get(Q); assert.equal(opened.main, 'main.tex'); assert.equal(opened.compiler, 'xelatex'); assert.deepEqual(opened.folders, ['empty']);
  assert.deepEqual(opened.files.find(f => f.path === 'main.tex'), { path: 'main.tex', content: 'Hello shared\n' }); assert.deepEqual(opened.files.find(f => f.path === 'figs/a.bin'), { path: 'figs/a.bin', data: BINARY });
  assert.deepEqual(account.links, [{ project: Q, repository_id: 10, head: 'c1' }]);
  assert.ok(!account.calls.some(op => op.startsWith('push')), 'opening never writes to GitHub');
  assert.equal(account.calls.at(-2), 'pull_end'); // released before linking
  assert.equal((await row(account, store, 10)).action, 'open_existing', 'listed again: already here, linked');
});

test('renaming or transferring the repository creates no duplicate: the same ids open the same local project', async () => {
  const account = fakeAccount(), store = fakeStore();
  const repo = await account.add({ id: 10, name: 'grace/paper', project: Q, source: source() });
  await openRow(account, store, native, await row(account, store, 10));
  repo.full_name = 'ada/paper-renamed'; // transferred to another owner and renamed; the numeric id and the project UUID stay
  const again = await row(account, store, 10), before = account.calls.length;
  assert.equal(again.entry.full_name, 'ada/paper-renamed'); assert.equal(again.action, 'open_existing');
  const done = await openRow(account, store, native, again);
  assert.deepEqual([done.id, store.all.size, account.links.length], [Q, 1, 1]);
  assert.ok(!account.calls.slice(before).includes('pull'), 'nothing is fetched or copied again');
});

test('an unknown schema, a damaged marker or a snapshot this version cannot read is inspectable but cannot be opened or linked', async () => {
  const account = fakeAccount(), store = fakeStore([local(LOCAL)]);
  await account.add({ id: 10, name: 'grace/future', project: Q, marker: { version: 2 }, source: source() });
  await account.add({ id: 11, name: 'grace/damaged', project: R, marker: { project: 'ABC' } });
  const open = await account.add({ id: 12, name: 'grace/open', project: R, source: source(), privateRepo: false });
  const { rows } = await findProjects(account, store);
  assert.deepEqual(rows.map(r => r.action), ['inspect', 'inspect', 'inspect']); assert.match(rows[0].reason, /does not know/); assert.match(rows[1].reason, /not valid/); assert.match(rows[2].reason, /not private/);
  for (const r of rows) await assert.rejects(openRow(account, store, native, r)); assert.ok(!account.calls.includes('pull') && !account.calls.includes('adopt'));
  // a valid marker over a snapshot whose manifest is unknown: refused by the checks, nothing opened
  open.private = true; const manifest = new TextDecoder().decode(open.files.get('.latex-local/snapshot.json'));
  open.files.set('.latex-local/snapshot.json', new TextEncoder().encode(manifest.replace('"version": 1', '"version": 2')));
  await assert.rejects(openRow(account, store, native, await row(account, store, 12)), /not valid/);
  assert.deepEqual([store.all.size, store.made.length, account.links.length], [1, 0, 0]);
});

test('a local project with the same UUID is never replaced: identical content is linked, different content stays unlinked and GitHub\'s version opens separately', async () => {
  const account = fakeAccount(); await account.add({ id: 10, name: 'grace/paper', project: Q, source: source() });
  const same = fakeStore([local(Q)]), differs = fakeStore([local(Q, 'My own edits\n')]);
  const compare = await row(account, same, 10); assert.equal(compare.action, 'compare');
  assert.equal((await openRow(account, same, native, compare)).action, 'link_existing'); assert.deepEqual(account.links.map(l => l.project), [Q]); assert.deepEqual([same.all.size, same.made.length], [1, 0]);
  account.links.length = 0;
  const done = await openRow(account, differs, native, await row(account, differs, 10));
  assert.equal(done.action, 'separate_copy'); assert.match(done.reason, /not linked and nothing was changed/); assert.equal(account.links.length, 0);
  assert.equal(differs.all.get(Q).files[0].content, 'My own edits\n', 'local work is untouched');
  const separate = await openSeparate(differs, native, await row(account, differs, 10), done.pulled);
  assert.notEqual(separate.id, Q); assert.equal(differs.all.size, 2); assert.equal(account.links.length, 0, 'the separate copy is not linked');
  // the store itself refuses to add over an existing id, whatever the page decided
  await assert.rejects(differs.local(native, 'x', [], 'main.tex', 'pdflatex', undefined, [], Q), /previously saved copy is retained/);
});

test('a link is never changed: a repository claiming a linked project, or two repositories claiming one UUID, are inspect-only', async () => {
  const account = fakeAccount(), store = fakeStore();
  await account.add({ id: 10, name: 'grace/paper', project: Q, source: source() });
  await openRow(account, store, native, await row(account, store, 10));
  await account.add({ id: 20, name: 'eve/fork', project: Q, source: source() }); // a copy of the repository: same project UUID, other repository id
  const fork = await row(account, store, 20); assert.equal(fork.action, 'inspect'); assert.match(fork.reason, /already linked to a different repository/);
  await assert.rejects(openRow(account, store, native, fork), /already linked/);
  assert.equal((await row(account, store, 10)).action, 'open_existing');
  const fresh = fakeAccount(); await fresh.add({ id: 1, name: 'a/one', project: R, source: source() }); await fresh.add({ id: 2, name: 'b/two', project: R, source: source() });
  const rows = (await findProjects(fresh, fakeStore())).rows; assert.deepEqual(rows.map(r => r.action), ['inspect', 'inspect']); assert.match(rows[0].reason, /same project id/);
});

test('revoked access refuses before anything is opened, linked or changed', async () => {
  const account = fakeAccount(), store = fakeStore([local(LOCAL)]); const repo = await account.add({ id: 10, name: 'grace/paper', project: Q, source: source() });
  const listed = await row(account, store, 10); repo.pull = false; // access removed after the list was shown
  await assert.rejects(openRow(account, store, native, listed), /no longer read/);
  assert.deepEqual([store.all.size, store.made.length, account.links.length], [1, 0, 0]);
  assert.equal((await row(account, store, 10)).action, 'inspect', 'and the next listing says so');
  account.repos.delete(10); await assert.rejects(openRow(account, store, native, listed), /cannot find or open/);
});

test('a copy that could not be linked stays, says so, and can be linked later without a second copy', async () => {
  const account = fakeAccount(), store = fakeStore(); const repo = await account.add({ id: 10, name: 'grace/paper', project: Q, source: source() });
  const original = account.github; account.github = async (op, args) => { if (op === 'adopt') { repo.commits++; } return original(op, args); }; // someone pushed while it was opening
  const done = await openRow(account, store, native, await row(account, store, 10));
  assert.match(done.linkError, /changed while it was being opened/); assert.equal(store.all.size, 1); assert.equal(account.links.length, 0);
  account.github = original; repo.commits = 1; // back to the opened version
  const again = await row(account, store, 10); assert.equal(again.action, 'compare', 'the copy is here but not linked: compared, never duplicated or overwritten');
  assert.equal((await openRow(account, store, native, again)).action, 'link_existing'); assert.equal(store.all.size, 1); assert.equal(account.links.length, 1);
});

test('discovery explains a missing or disconnected account instead of listing anything', async () => {
  await assert.rejects(findProjects({ github: async () => ({ configured: false }) }, fakeStore()), /not set up/);
  await assert.rejects(findProjects({ github: async () => ({ configured: true, connected: false }) }, fakeStore()), /Connect to GitHub first/);
});

test('the projects page entry finds, opens and reports in plain words', async () => {
  class Node { constructor(tag) { this.tag = tag; this.children = []; this.textContent = ''; } append(...n) { this.children.push(...n); } replaceChildren(...n) { this.children = n; }
    all() { return [this, ...this.children.flatMap(c => c.all?.() ?? [])]; } }
  globalThis.document = { createElement: tag => new Node(tag) };
  const account = fakeAccount(), store = fakeStore(); await account.add({ id: 10, name: 'grace/paper', project: Q, source: source() }); await account.add({ id: 11, name: 'grace/new', project: R, marker: { version: 2 } });
  const went = [], section = githubProjects(store, native, account, id => went.push(id));
  const buttons = () => section.all().filter(n => n.tag === 'button'), wait = () => new Promise(r => setTimeout(r, 20));
  buttons()[0].onclick(); await wait();
  const status = section.all().find(n => n.tag === 'p'); assert.match(status.textContent, /2 projects found/);
  const names = section.all().filter(n => n.tag === 'strong').map(n => n.textContent); assert.deepEqual(names, ['grace/paper', 'grace/new']);
  assert.deepEqual(buttons().map(b => b.textContent), ['Refresh', 'Open'], 'the unreadable one offers no action, and only the owner is offered Delete');
  await buttons()[1].onclick({ currentTarget: buttons()[1] }); await wait(); assert.deepEqual(went, [Q]);
});

test('the real project store accepts only a UUID as the id of a copy, and decides that before it opens any storage', async () => {
  let opens = 0;
  const context = vm.createContext({ overleafCore: core, overleafCoreReady: Promise.resolve(), TextEncoder, Blob, crypto: webcrypto, atob, indexedDB: { open() { opens++; throw Error('Unexpected storage access'); } } });
  vm.runInContext(readFileSync(new URL('../runtime/browser-recovery/project-store.js', import.meta.url), 'utf8'), context);
  const resources = [{ path: 'main.tex', content: 'x' }];
  for (const id of ['../x', 'ABCDEF', '', 'not-a-uuid']) await assert.rejects(context.overleafLocalProjects.local({ scripts: [], meta: [] }, 'p', resources, 'main.tex', 'pdflatex', undefined, [], id), /Invalid local project/);
  assert.equal(opens, 0);
  await assert.rejects(context.overleafLocalProjects.local({ scripts: [], meta: [] }, 'p', resources, 'main.tex', 'pdflatex', undefined, [], Q), error => !/Invalid local project/.test(error.message), 'a valid UUID passes the id check (this stub has no editor data, so a later check refuses)');
});

test('deleting a listed repository links it only for the deletion, and takes that link back when nothing was deleted', async () => {
  let state = null, refuse = false;
  const host = { github: async op => {
    if (op === 'removal') return { state, linked: !!state, reachable: !!state, owner: 'ada', me: 'ada', name: 'paper' };
    if (op === 'adopt') { state = 'bound'; return {}; }
    if (op === 'unlink') { state = null; return {}; }
    if (op === 'delete') { if (refuse) throw Error('GitHub refused'); state = null; return { deleted: true }; }
    throw Error('unexpected ' + op);
  } };
  const row = { entry: { project: Q, repository_id: 10, full_name: 'ada/paper' } }, noLocal = { list: async () => [] };
  await assert.rejects(deleteRow(host, noLocal, row, 'wrong'), /exactly/); assert.equal(state, null, 'a wrong name: the temporary link is taken back');
  refuse = true; await assert.rejects(deleteRow(host, noLocal, row, 'paper'), /refused/); assert.equal(state, null);
  refuse = false; assert.equal((await deleteRow(host, noLocal, row, 'paper')).deletedOnGithub, true);
  state = 'bound'; refuse = true; await assert.rejects(deleteRow(host, noLocal, row, 'paper'), /refused/); assert.equal(state, 'bound', 'an existing link is never taken away');
  refuse = false; const removed = [], here = { list: async () => [{ id: Q }], remove: async id => { removed.push(id); } };
  assert.equal((await deleteRow(host, here, row, 'paper')).removedHere, true); assert.deepEqual(removed, [Q], 'deleted on GitHub: the copy here goes too');
});

// ---- 18 Dec 2026: the GitHub list looks like "Saved on this device"; the ZIP copy before a removal is complete; unsaved changes are never dropped silently.
const REVIEW = [{ k: 'chat', seq: 1, by: 'ada', at: 1700000000000, id: '0'.repeat(32) + '.r1', text: 'hello' }];
const linkedHost = ({ digest, calls = [] } = {}) => ({ calls, github: async (op, args) => { calls.push(op);
  if (op === 'removal') return { state: 'bound', linked: true, reachable: true, owner: 'ada', me: 'ada', name: 'paper' };
  if (op === 'status') return { projects: [{ project: Q, state: 'bound', digest }] };
  if (op === 'unlink') return {};
  throw Error('unexpected ' + op); } });
const projectStore = (files, removed = [], queue = { since: null }, project = {}) => ({ removed, queue, read: async () => ({ project: { main: 'main.tex', compiler: 'pdflatex', folders: [], ...project }, files }), getMeta: async (_, key) => key === 'review' ? REVIEW : key === 'github' ? queue : null, setMeta: async (_, key, value) => { if (key === 'github') queue = value; }, remove: async id => { removed.push(id); } });

test('the GitHub rows have the structure of the Saved rows: icon, name and meta line, then Open and the secondary Delete… beside it', async () => {
  class Node { constructor(tag) { this.tag = tag; this.children = []; this.textContent = ''; } append(...n) { this.children.push(...n); } replaceChildren(...n) { this.children = n; } all() { return [this, ...this.children.flatMap(c => c.all?.() ?? [])]; } }
  globalThis.document = { createElement: tag => new Node(tag) };
  const account = fakeAccount(), store = fakeStore(); await account.add({ id: 10, name: 'grace/paper', project: Q, source: source() });
  const original = account.github; account.github = async (op, args) => { const r = await original(op, args); return op === 'status' ? { ...r, login: 'grace' } : r; }; // the owner sees Delete…
  const section = githubProjects(store, native, account, () => {}); section.all().find(n => n.tag === 'button').onclick(); await new Promise(r => setTimeout(r, 30));
  const rowNode = section.all().find(n => n.className === 'project-row'), kids = rowNode.children;
  assert.deepEqual(kids.map(n => n.className), ['project-icon', 'project-main', 'primary', 'ghost'], 'icon, main block, then the buttons as direct children of the row');
  assert.deepEqual(kids.slice(2).map(n => n.textContent), ['Open', 'Delete…']);
  const main = kids[1].all(); assert.ok(main.some(n => n.tag === 'strong' && n.textContent === 'grace/paper') && main.some(n => n.className === 'project-meta') && main.some(n => n.tag === 'a' && n.textContent === 'View on GitHub'), 'name, meta line and the small link stay in the main block');
  assert.ok(!main.some(n => n.tag === 'button' && ['Open', 'Delete…'].includes(n.textContent)), 'no action button inside the text block');
  const css = readFileSync(new URL('../runtime/browser-recovery/project-workspace.css', import.meta.url), 'utf8');
  assert.match(css, /#chooser-list \.project-row a::after/, 'the stretched link stays scoped to the saved list, so it cannot cover the GitHub rows\' buttons');
  assert.doesNotMatch(css.replace(/#chooser-list \.project-row a/g, ''), /(^|[^\w-])\.project-row a::after/);
});

test('"Download a ZIP copy first" holds the files (byte order marks included), the edit history and the review log', async () => {
  const files = [{ path: 'main.tex', content: 'x\n', bom: true }, { path: 'figs/a.bin', data: BINARY }];
  const blob = await zipBytes(projectStore(files), Q, { history: async () => '{"entries":[],"authorship":[]}', build: projectZip }), body = Buffer.from(await blob.arrayBuffer());
  assert.ok(body.includes(Buffer.from([0xEF, 0xBB, 0xBF, 0x78, 0x0A])), 'the file bytes carry their mark'); assert.ok(body.includes('.latex-local/history.json') && body.includes('.latex-local/review.json'), 'both members are written'); assert.ok(body.includes('"hello"'));
  await assert.rejects(zipBytes(projectStore(files), Q, { history: async () => { throw Error('The edit history could not be read'); }, build: projectZip }), /edit history could not be read/, 'no copy is made without the history');
});

test('removing from this computer only: changes GitHub does not have stop it, saving first or continuing knowingly is the person\'s choice', async () => {
  const files = [{ path: 'main.tex', content: 'a\n' }], host = linkedHost(), calls = host.calls, unsaved = () => projectStore(files, [], { since: 1700000000000 });
  assert.equal(await unsavedChanges(host, projectStore(files), Q), false, 'the saver\'s record says GitHub has it: nothing to lose');
  assert.equal(await unsavedChanges(host, unsaved(), Q), true);
  assert.equal(await unsavedChanges(host, projectStore(files, [], null), Q), true, 'no record: not known to be saved, so ask');
  const store = unsaved();
  await assert.rejects(removeProject({ host, store, project: Q, choice: 'computer' }), error => error.kind === 'unsaved' && /not on GitHub yet/.test(error.message));
  assert.deepEqual([store.removed, calls.includes('unlink')], [[], false], 'nothing was changed or unlinked');
  const clean = projectStore(files); await removeProject({ host, store: clean, project: Q, choice: 'computer' }); assert.deepEqual(clean.removed, [Q], 'saved: removed without a question');
  const again = unsaved(); await removeProject({ host, store: again, project: Q, choice: 'computer', discard: true }); assert.deepEqual(again.removed, [Q], 'the person went on knowingly');
  await removeProject({ host, store: projectStore(files), project: Q, choice: 'stop' }); // stopping to save keeps the files, so it never asks
  let saves = 0; await saveFirst({ host, store, project: Q, sync: { linked: true, saveNow: async () => { saves++; return { ok: true }; } } }); assert.equal(saves, 1, 'the open project\'s own saver does the save');
  await assert.rejects(saveFirst({ host, store, project: Q, sync: { linked: true, saveNow: async () => ({ ok: false, message: 'GitHub could not be reached' }) } }), /could not be reached/);
  // No open page: one save of what is stored, PDF included (never dropped from GitHub), and the record then says saved, so the removal goes on instead of asking again.
  const pushed = [], pdf = new Blob([Uint8Array.from([37, 80, 68, 70])]), offline = projectStore(files, [], { since: 1, mode: 'auto' }, { pdf, outputDigest: 'a'.repeat(64) });
  const pushing = { github: async (op, args) => { if (op === 'status') return { projects: [{ project: Q, state: 'bound' }] }; pushed.push([op, args]); return op === 'push_begin' ? {} : op === 'push_commit' ? { commit: 'c1', digest: 'd'.repeat(64) } : {}; } };
  await saveFirst({ host: pushing, store: offline, project: Q, history: async () => null });
  assert.ok(pushed.find(([op]) => op === 'push_begin')[1].files.some(f => f.path === '.latex-local/output.pdf'), 'the stored PDF is part of the save');
  assert.equal(await unsavedChanges(pushing, offline, Q), false);
});

test('the removal dialog offers "Save to GitHub first" and "Remove anyway" when GitHub lacks changes', async () => {
  class N { constructor(tag) { this.tag = tag; this.children = []; } append(...n) { this.children.push(...n.filter(Boolean)); } replaceChildren(...n) { this.children = n.filter(Boolean); } setAttribute() {} close() {} remove() {} showModal() {}
    querySelector() { return this.tag === 'dialog' ? { value: 'computer' } : null; } all() { return [this, ...this.children.flatMap(c => typeof c === 'string' ? [] : c.all())]; } }
  const saved = globalThis.document; globalThis.document = { createElement: tag => new N(tag), body: new N('body') };
  try {
    const files = [{ path: 'main.tex', content: 'a\n' }], store = projectStore(files, [], { since: 1 }), host = linkedHost(), done = [];
    const dialog = removeDialog({ host, store, project: Q, title: 'paper', zip: async () => {}, done: r => done.push(r), sync: { linked: true, saveNow: async () => ({ ok: true }), end: async () => {} } });
    const wait = () => new Promise(r => setTimeout(r, 20)), buttons = () => dialog.all().filter(n => n.tag === 'button'), named = text => buttons().find(b => b.textContent === text);
    await wait(); await named('Remove').onclick(); await wait();
    assert.deepEqual(buttons().map(b => b.textContent), ['Save to GitHub first', 'Remove anyway', 'Cancel']); assert.deepEqual(store.removed, []);
    await named('Remove anyway').onclick(); await wait(); assert.deepEqual(store.removed, [Q]); assert.equal(done.length, 1);
  } finally { globalThis.document = saved; }
});
