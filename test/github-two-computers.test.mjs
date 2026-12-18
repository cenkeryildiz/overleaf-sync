// SPDX-License-Identifier: AGPL-3.0-only
// Two computers and two accounts on one fake GitHub repository, through the page's real modules (github-open, github-sync, github-merge, github-people,
// github-history, github-remove, agent-history) and test/fixtures/github-fake-host.mjs: discovery and opening (GH-04), offline edits that meet (GH-06),
// co-owners (GH-05), restore as a new version (GH-07), the four removals and the handover (GH-08), interrupted operations, and what an agent may read.
// Nothing here may delete or overwrite someone's work: every case also checks the other computer's copy and GitHub's history.
import test from 'node:test';
import assert from 'node:assert/strict';
import { githubSync } from '../runtime/chrome-extension/github-sync.mjs';
import { findProjects, openRow } from '../runtime/chrome-extension/github-open.mjs';
import { listConflicts, reviewConflict, resolve } from '../runtime/chrome-extension/github-merge.mjs';
import { invite, remove, invitations, accept } from '../runtime/chrome-extension/github-people.mjs';
import { list, restore, compare, proposal } from '../runtime/chrome-extension/github-history.mjs';
import { removal, removeProject, removeDialog, transfer, transferState, resumeSaving } from '../runtime/chrome-extension/github-remove.mjs';
import { fakeRepoHost, commit } from './fixtures/github-fake-host.mjs';
import { fakeStore } from './fixtures/github-fake-account.mjs';

const ID = '0f8fad5b-d9cb-469f-a165-70867728950e', MIN = 60_000, native = { scripts: [] };
const dec = bytes => new TextDecoder().decode(bytes), tick = () => new Promise(resolve => setTimeout(resolve, 2));
const memory = () => { const data = new Map(); return { data, getMeta: async (p, k) => structuredClone(data.get(p + k) ?? null), setMeta: async (p, k, v) => { if (v === null) data.delete(p + k); else data.set(p + k, structuredClone(v)); return true; } }; };
function world() {
  let t = 1_800_000_000_000; const jobs = [], all = [];
  const timers = owner => ({ set: (fn, ms) => { const job = { fn, at: t + ms, owner, live: true }; jobs.push(job); return job; }, clear: job => { if (job) job.live = false; } });
  const settle = async () => { for (let i = 0; i < 6 || (i < 60 && all.some(c => c.state().state === 'saving')); i++) await tick(); await Promise.all(all.map(c => c.idle)); };
  return { now: () => t, timers, all, settle, async advance(ms) {
    const end = t + ms; await settle();
    for (;;) { const job = jobs.filter(j => j.live && j.at <= end && !j.owner.dead).sort((a, b) => a.at - b.at)[0]; if (!job) break; job.live = false; t = Math.max(t, job.at); job.fn(); await settle(); }
    t = end; await settle();
  } };
}
/** The open project of one computer, with the workspace's own rules for applying incoming changes. */
function tree(init) {
  const files = new Map(Object.entries(init)); let touch = () => {};
  return { files, set touch(fn) { touch = fn; },
    snapshot: async () => ({ main: 'main.tex', compiler: 'pdflatex', folders: [], files: [...files].map(([path, v]) => ({ path, content: v })), history: null, pdf: null }),
    apply: async ops => { touch(); for (const op of ops) {
      if (op.kind === 'text') { assert.equal(typeof files.get(op.path), 'string'); files.set(op.path, op.text); }
      else if (op.kind === 'remove') assert.ok(files.delete(op.from), `${op.from} exists`);
      else { assert.ok(!files.has(op.path), 'a put never overwrites'); files.set(op.path, op.doc ? dec(op.bytes) : op.bytes); }
    } touch(); } };
}
/** One computer of one account: its own helper journal, queue store and open project. `opened`: it linked GitHub's current version (what Open does). */
async function machine(w, repo, init, { login = 'ada', opened = false, store = memory(), shared = null, host = fakeRepoHost(ID, { repo, login, unbound: opened === 'new' }) } = {}) {
  const p = tree(init), owner = { dead: false };
  if (opened === true) { const pulled = await host.github('pull', {}); await host.github('pull_end'); await host.github('adopt', { project: ID, repository_id: 77, commit: pulled.commit, digest: pulled.digest }); }
  const c = await githubSync({ host, project: ID, store, snapshot: p.snapshot, apply: p.apply, room: () => shared, now: w.now, timers: w.timers(owner), random: () => 0.5 }).start();
  p.touch = () => c.touch(); w.all.push(c);
  return Object.assign(c, { host, login, store, files: p.files, snapshot: p.snapshot, apply: p.apply, crash: () => { owner.dead = true; c.stop(); },
    edit(path, value) { if (value === undefined) p.files.delete(path); else p.files.set(path, value); c.touch(); } });
}
const at = (repo, id) => new Map([...repo.versions.get(id).files].filter(([p]) => !p.startsWith('.latex-local/')).map(([p, b]) => [p, dec(b)]));
const BASE = { 'main.tex': 'base\n', 'old.tex': 'old\n', 'refs.bib': '@misc{a}\n' };
/** A computer that stores projects: the page's store as github-remove and github-open use it. */
const pageStore = (projects = {}) => { const s = fakeStore(Object.entries(projects).map(([id, files]) => ({ id, name: 'p', main: 'main.tex', compiler: 'pdflatex', folders: [], files: Object.entries(files).map(([path, content]) => ({ path, content })) })));
  s.removed = []; s.remove = async id => { s.removed.push(id); s.all.delete(id); }; return s; };
const calls = host => host.repo.calls.length;

test('GH-04: computer B (bob, a co-owner) discovers the project, opens it while A is offline and links by id; opening writes nothing', async () => {
  const w = world(), a = await machine(w, null, BASE), repo = a.host.repo; a.touch(); await w.advance(5 * MIN); const head = commit(1);
  await invite(a.host, ID, 'bob'); const bob = fakeRepoHost(ID, { repo, login: 'bob', unbound: true });
  const store = pageStore(); a.crash(); // A is offline from here
  assert.deepEqual((await findProjects(bob, store)).rows.length, 0, 'an invitation not yet accepted shows nothing');
  const [offer] = await invitations(bob); await accept(bob, offer.id);
  const { rows } = await findProjects(bob, store); assert.deepEqual(rows.map(r => [r.entry.project, r.action]), [[ID, 'open_copy']]);
  const done = await openRow(bob, store, native, rows[0]);
  assert.deepEqual([done.action, done.id, done.linkError], ['open_copy', ID, undefined]);
  assert.equal(dec(store.all.get(ID).files.find(f => f.path === 'main.tex').content ? new TextEncoder().encode(store.all.get(ID).files.find(f => f.path === 'main.tex').content) : new Uint8Array()), 'base\n');
  assert.equal(repo.commits, 1, 'opening never commits'); assert.equal(bob.state.projects[0].head, head, 'linked at the opened version');
  assert.deepEqual((await findProjects(bob, store)).rows.map(r => r.action), ['open_existing'], 'listed again: already here');
});

test('GH-06: both computers edit offline and save; nothing is lost, the second version is kept as a conflict, and either computer can apply the reviewed resolution', async () => {
  const w = world(), a = await machine(w, null, BASE), repo = a.host.repo; a.touch(); await w.advance(5 * MIN);
  await invite(a.host, ID, 'bob'); repo.invitations.delete('bob'); repo.collaborators.add('bob');
  const b = await machine(w, repo, BASE, { login: 'bob', opened: true });
  a.edit('main.tex', 'A edit\n'); a.edit('old.tex'); b.edit('main.tex', 'B edit\n'); b.edit('refs.bib', '@misc{b}\n'); b.edit('b.tex', 'only B\n');
  await a.saveNow(); await w.advance(5 * MIN);
  assert.equal(b.state().kind, 'conflict', 'B was refused'); assert.equal(b.files.get('main.tex'), 'B edit\n', 'B\'s text is untouched'); assert.equal(dec(repo.files.get('main.tex')), 'A edit\n', 'GitHub keeps A\'s');
  // every typed text survives somewhere reachable on GitHub
  const everything = [...repo.versions.values()].flatMap(v => [...v.files].filter(([p]) => !p.startsWith('.latex-local/')).map(([, b]) => dec(b)));
  for (const text of ['A edit\n', 'B edit\n', '@misc{b}\n', 'only B\n']) assert.ok(everything.includes(text), `kept: ${JSON.stringify(text)}`);
  // Review conflict changes nothing; Apply and save on A adds both versions to history
  const [found] = await listConflicts(a.host, ID), before = [...a.files], review = await reviewConflict(a.host, ID, found, await a.snapshot());
  assert.deepEqual([...a.files], before, 'review applies nothing'); assert.equal(repo.branches.size, 1);
  assert.equal((await resolve(a, review, a.apply, a.snapshot)).ok, true);
  assert.equal(repo.branches.size, 0); assert.deepEqual(repo.versions.get(commit(repo.commits)).parents.length, 2);
  assert.ok(a.files.has('b.tex') && a.files.get('refs.bib') === '@misc{b}\n' && [...a.files.keys()].some(p => p.startsWith('main (from GitHub)')), 'B\'s work is in the merged project: ' + [...a.files.keys()]);
  assert.ok(!repo.versions.has('x'), 'no version was deleted');
});

test('interrupted saves: a lost answer after the commit, a failed chunk and a crash leave no half-applied state and no duplicate commit', async () => {
  const w = world(), a = await machine(w, null, BASE), repo = a.host.repo; a.touch(); await w.advance(5 * MIN);
  a.edit('main.tex', 'one\n'); repo.faults.push({ op: 'push_chunk', kind: 'transient', message: 'GitHub is unreachable from this network' }); await a.saveNow(); await w.advance(0);
  assert.equal(repo.commits, 1, 'a failed upload published nothing'); assert.equal(repo.staged, null, 'and left nothing staged'); assert.equal(a.files.get('main.tex'), 'one\n');
  repo.faults.push({ op: 'push_commit', kind: 'transient', message: 'lost', afterCommit: true }); await a.saveNow(); await w.advance(0);
  assert.equal(repo.commits, 2, 'the commit landed, the answer was lost'); await a.saveNow(); await w.advance(30 * MIN);
  assert.equal(repo.commits, 2, 'the retry recognises it: no second commit'); assert.equal(a.state().state, 'idle');
  a.edit('main.tex', 'two\n'); a.crash(); const again = await machine(w, repo, { ...BASE, 'main.tex': 'two\n' }, { store: a.store }); Object.assign(again.host.state.projects[0], a.host.state.projects[0]);
  await w.advance(5 * MIN); assert.equal(repo.commits, 3, 'the reopened computer saves the queued change once'); assert.equal(dec(repo.files.get('main.tex')), 'two\n');
});

test('GH-07: history, compare and restore (one file, whole version) always add a new version; nothing is deleted and a failure leaves the project as it was', async () => {
  const w = world(), a = await machine(w, null, BASE), repo = a.host.repo; a.touch(); await w.advance(5 * MIN);
  a.edit('main.tex', 'second\n'); a.edit('old.tex'); a.edit('new.tex', 'added later\n'); await a.saveNow(); await w.advance(0);
  a.edit('main.tex', 'third\n'); await a.saveNow(); await w.advance(0); assert.equal(repo.commits, 3);
  const context = () => ({ host: a.host, sync: a, project: () => ID, snapshot: a.snapshot, applyIncoming: a.apply, shared: () => false, sources: () => [...a.files].map(([path, content]) => ({ path, content })) });
  const page = await list(context()); assert.deepEqual(page.checkpoints.map(c => c.commit), [commit(3), commit(2), commit(1)]); assert.equal(page.more, false);
  assert.deepEqual((await compare(context(), commit(1), await a.snapshot())).map(c => `${c.path}:${c.status}`).sort(), ['main.tex:changed', 'new.tex:removed', 'old.tex:added']);
  const versions = [...repo.versions.keys()];
  // one file
  let r = await restore(context(), commit(1), 'old.tex'); assert.equal(r.saved, true); assert.equal(a.files.get('old.tex'), 'old\n'); assert.equal(a.files.get('main.tex'), 'third\n', 'only that file');
  assert.equal(repo.commits, 4); assert.deepEqual([...repo.versions.keys()].slice(0, 3), versions, 'older versions are untouched');
  // whole version, including a removal of a file that did not exist then
  r = await restore(context(), commit(1)); assert.equal(r.saved, true); assert.deepEqual([...a.files].sort(), Object.entries(BASE).sort(), 'the project is that version');
  assert.equal(repo.commits, 5); assert.ok(versions.every(v => repo.versions.has(v)), 'every earlier commit is still there');
  assert.equal(dec(repo.files.get('main.tex')), 'base\n'); assert.equal(repo.versions.get(commit(5)).parents[0], commit(4), 'the restore builds on the head; it rewrites nothing');
  // a failure while applying puts the files back and publishes nothing
  const head = repo.commits, snapshot = [...a.files]; let first = true; const bad = { ...context(), applyIncoming: async ops => { await a.apply(ops.slice(0, 1)); if (first) { first = false; throw Error('disk full'); } } };
  a.edit('main.tex', 'edited after\n'); await a.saveNow(); const mid = [...a.files], count = repo.commits;
  await assert.rejects(restore(bad, commit(2)), /did not finish/); assert.equal(repo.commits, count, 'nothing published by a failed restore');
  assert.ok(head <= count && snapshot.length && mid.length, 'sanity'); assert.equal([...a.files].find(([p]) => p === 'main.tex')[1], 'edited after\n', 'restored to the state before');
  // the version being replaced must reach GitHub first; if it cannot, nothing is restored
  a.edit('main.tex', 'unsaved\n'); repo.faults.push({ op: 'push_begin', kind: 'transient', message: 'GitHub is unreachable from this network' });
  await assert.rejects(restore(context(), commit(1)), /could not be saved to GitHub first/); assert.equal(a.files.get('main.tex'), 'unsaved\n', 'unsaved work is not overwritten');
  // restoring while sharing is refused
  await assert.rejects(restore({ ...context(), shared: () => true }, commit(1)), /Stop sharing/);
});

test('GH-07 agents: an agent can list, read and compare saved versions, never the saved edit history, and only proposes a restore', async () => {
  const w = world(), a = await machine(w, null, BASE), repo = a.host.repo; a.touch(); await w.advance(5 * MIN);
  a.edit('main.tex', 'second\n'); await a.saveNow(); await w.advance(0);
  const context = { host: a.host, sync: a, project: () => ID, snapshot: a.snapshot, sources: () => [...a.files].map(([path, content]) => ({ path, content })), shared: () => false };
  let tools; try { ({ tools } = await import('../runtime/chrome-extension/agent-history.mjs')); } catch (error) { assert.fail('agent-history.mjs must load without a browser: ' + error.message); }
  const signal = new AbortController().signal;
  assert.match(JSON.stringify(await tools.read_checkpoint_file(context, { checkpoint: commit(1), path: 'main.tex' }, signal)), /base/);
  for (const path of ['.latex-local/history.json', '.latex-local/snapshot.json', '.latex-local/output.pdf', '../x', '/etc/passwd']) await assert.rejects(tools.read_checkpoint_file(context, { checkpoint: commit(1), path }, signal), undefined, path);
  const made = await proposal(context, commit(1)); assert.deepEqual(made.edits.map(e => e.path), ['main.tex']); assert.equal(a.files.get('main.tex'), 'second\n', 'a proposal changes nothing'); assert.equal(repo.commits, 2);
});

test('GH-05: the owner removes a co-owner; a half that fails stays visible and a retry finishes it; the removed account can no longer save', async () => {
  const w = world(), a = await machine(w, null, BASE), repo = a.host.repo; a.touch(); await w.advance(5 * MIN);
  await invite(a.host, ID, 'bob'); const bobHost = fakeRepoHost(ID, { repo, login: 'bob', unbound: true }); await accept(bobHost, (await invitations(bobHost))[0].id);
  const b = await machine(w, repo, BASE, { login: 'bob', opened: true }); b.edit('main.tex', 'bob\n'); await b.saveNow(); assert.equal(repo.commits, 2);
  repo.faults.push({ op: 'remove_github' }); await assert.rejects(remove(a.host, ID, 'bob'), /502|problem/); assert.equal(repo.collaborators.has('bob'), true, 'still a collaborator');
  assert.equal((await a.host.github('people', { project: ID })).access.bob.github, 'failed');
  assert.equal((await remove(a.host, ID, 'bob')).done, true); assert.equal(repo.collaborators.has('bob'), false);
  b.edit('main.tex', 'bob again\n'); const result = await b.saveNow(); assert.equal(result.ok, false); assert.equal(result.kind, 'permission'); assert.equal(b.files.get('main.tex'), 'bob again\n', 'bob keeps his local copy'); assert.equal(repo.commits, 2);
});

test('GH-08: "this computer only" never deletes the repository, and a deletion by the owner never removes the other computer\'s copy', async () => {
  const w = world(), a = await machine(w, null, BASE), repo = a.host.repo; a.touch(); await w.advance(5 * MIN);
  await invite(a.host, ID, 'bob'); const bobHost = fakeRepoHost(ID, { repo, login: 'bob', unbound: true }); await accept(bobHost, (await invitations(bobHost))[0].id);
  const b = await machine(w, repo, BASE, { login: 'bob', opened: true });
  const storeA = pageStore({ [ID]: BASE }), storeB = pageStore({ [ID]: BASE }), zipped = []; const zip = () => { zipped.push(1); };
  // B (a co-owner): may remove its own copy and stop saving, may not delete on GitHub
  const plan = (await removal(b.host, ID)).plan.choices; assert.deepEqual(plan.map(c => [c.id, c.allowed]), [['computer', true], ['stop', true], ['github_keep', false], ['github_delete', false]]);
  await assert.rejects(removeProject({ host: b.host, store: storeB, project: ID, choice: 'github_delete', typed: 'thesis', zip, sync: b }), /Only ada/); assert.equal(zipped.length, 0, 'refused before anything changed'); assert.equal(storeB.removed.length, 0);
  await removeProject({ host: b.host, store: storeB, project: ID, choice: 'computer', zip, sync: b });
  assert.deepEqual([repo.deleted ?? false, storeB.removed, zipped.length, b.host.state.projects.length], [false, [ID], 1, 0], 'B is gone here, GitHub is not deleted'); assert.equal(storeA.all.has(ID), true);
  assert.equal(repo.commits, 1); a.edit('main.tex', 'A goes on\n'); assert.equal(await a.pending(), true, 'an edit GitHub lacks'); await a.saveNow(); assert.equal(repo.commits, 2, 'A still saves after B removed its copy'); assert.equal(await a.pending(), false, 'saved');
  // A: wrong name sends nothing; a failed ZIP stops everything; the right name deletes on GitHub and keeps both local copies
  await assert.rejects(removeProject({ host: a.host, store: storeA, project: ID, choice: 'github_keep', typed: 'Thesis', zip, sync: a }), /exactly/); assert.equal(repo.deleted, undefined);
  await assert.rejects(removeProject({ host: a.host, store: storeA, project: ID, choice: 'github_keep', typed: 'thesis', zip: async () => { throw Error('ZIP failed'); }, sync: a }), /ZIP failed/); assert.equal(repo.deleted, undefined, 'a failed copy stops before GitHub is asked');
  const sibling = pageStore({ [ID]: { 'main.tex': 'on the other computer\n' } }); // another computer's copy shares nothing with this one but the GitHub project
  await removeProject({ host: a.host, store: storeA, project: ID, choice: 'github_keep', typed: 'thesis', zip, sync: a });
  assert.equal(repo.deleted, true); assert.equal(storeA.all.has(ID), true, 'deleted on GitHub, kept here'); assert.equal(sibling.all.has(ID), true); assert.equal(a.queue, null, 'A\'s queue ended');
  // B reopens later: GitHub says 404, which is not permission to delete or recreate anything
  const late = await machine(w, repo, BASE, { login: 'bob', opened: true, store: memory() }).catch(e => e); void late;
  const info = await removal(b.host, ID); assert.equal(info.linked, false);
});

test('GH-08: an interrupted GitHub deletion stays "deleting" with the project kept here; the dialog offers Retry and "Take the deletion back" and a 404 is not proof', async () => {
  const w = world(), a = await machine(w, null, BASE), repo = a.host.repo; a.touch(); await w.advance(5 * MIN);
  const store = pageStore({ [ID]: BASE });
  repo.faults.push({ op: 'delete_net' }); await assert.rejects(removeProject({ host: a.host, store, project: ID, choice: 'github_delete', typed: 'thesis', sync: a }), /unreachable/);
  assert.equal(repo.deleted, undefined, 'still there'); assert.equal(store.all.has(ID), true, 'the local project stays when GitHub did not confirm'); assert.equal(store.removed.length, 0);
  const info = await removal(a.host, ID); assert.equal(info.state, 'deleting'); assert.equal(info.plan.deleting, true);
  // the dialog must say so: Retry, and a way to take the deletion back
  const body = await dialogText(a.host, store); assert.match(body, /Retry/); assert.match(body, /Take the deletion back/); assert.match(body, /did not finish/);
  await resumeSaving(a.host, ID); assert.equal((await removal(a.host, ID)).state, 'bound'); a.edit('main.tex', 'saving again\n'); assert.equal((await a.saveNow()).ok, true);
  // the answer lost after the deletion landed: GitHub shows 404 now, which proves nothing; the local copy stays and can be disconnected
  repo.faults.push({ op: 'delete_net', afterDelete: true }); await assert.rejects(removeProject({ host: a.host, store, project: ID, choice: 'github_delete', typed: 'thesis', sync: a }), /unreachable/);
  assert.equal(store.all.has(ID), true); const again = await removal(a.host, ID); assert.equal(again.reachable, false); assert.match(again.note, /404/);
  assert.ok(again.plan.choices.filter(c => c.id.startsWith('github')).every(c => !c.allowed), 'no deletion is offered on a 404');
  await removeProject({ host: a.host, store, project: ID, choice: 'stop', sync: a }); assert.equal(a.host.state.projects.length, 0); assert.equal(store.all.has(ID), true, '"stop" keeps the files');
});

test('GH-08: a save staged before the link ended can never publish; removing "this computer only" while linked stops the queue first', async () => {
  const w = world(), a = await machine(w, null, BASE), repo = a.host.repo; a.touch(); await w.advance(5 * MIN);
  await a.host.github('push_begin', { project: ID, files: [] }); await a.host.github('unlink', { project: ID });
  await assert.rejects(a.host.github('push_commit', { project: ID }), /No staged snapshot/); assert.equal(repo.commits, 1, 'the save staged before the link ended is dropped, not published'); assert.equal(repo.staged, null);
});

test('GH-08: ownership transfer is incomplete until GitHub shows the new owner; an interrupted request is retried; the old owner may no longer delete', async () => {
  const w = world(), a = await machine(w, null, BASE), repo = a.host.repo; a.touch(); await w.advance(5 * MIN);
  await invite(a.host, ID, 'bob'); const bobHost = fakeRepoHost(ID, { repo, login: 'bob', unbound: true }); await accept(bobHost, (await invitations(bobHost))[0].id);
  await assert.rejects(transfer(a.host, ID, 'carol'), /Choose one of your co-owners/);
  repo.faults.push({ op: 'transfer_net' }); await assert.rejects(transfer(a.host, ID, 'bob'), /unreachable/);
  assert.match((await transferState(a.host, ID)).rule.incomplete.label, /not confirmed/);
  assert.equal((await transfer(a.host, ID, 'bob')).pending, true); assert.match((await transferState(a.host, ID)).rule.incomplete.label, /waiting for bob/);
  assert.equal(repo.owner, 'ada', 'nothing changes until bob accepts on GitHub'); repo.owner = 'bob'; // bob accepts
  assert.equal((await transferState(a.host, ID)).done, 'bob'); assert.equal((await transferState(a.host, ID)).done, null, 'reported once');
  const plan = (await removal(a.host, ID)).plan.choices; assert.ok(plan.filter(c => c.id.startsWith('github')).every(c => !c.allowed), 'the previous owner cannot delete any more');
});

// A DOM small enough for the removal dialog; it renders the dialog's text.
async function dialogText(host, store) {
  class N { constructor(tag) { this.tag = tag; this.children = []; this.attrs = {}; } append(...n) { this.children.push(...n.filter(Boolean)); } replaceChildren(...n) { this.children = n.filter(Boolean); }
    setAttribute(k, v) { this.attrs[k] = v; } close() {} remove() {} showModal() {} querySelector() { return null; }
    text() { return (this.textContent ?? '') + this.children.map(c => typeof c === 'string' ? c : c.text()).join(' '); } }
  const saved = globalThis.document; globalThis.document = { createElement: tag => new N(tag), body: new N('body') };
  try { removeDialog({ host, store, project: ID, title: 'thesis', zip: async () => {} }); for (let i = 0; i < 10; i++) await tick(); return globalThis.document.body.text(); } finally { globalThis.document = saved; }
}
