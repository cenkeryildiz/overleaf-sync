// SPDX-License-Identifier: AGPL-3.0-only
// GH-03: automatic saving to GitHub against the fake helper: interval and settings, the durable queue across crashes, classified failures with
// backoff and retry-after, cancellation, the final attempt and the single saving computer of a shared session. Rules: runtime/core/src/github/sync.rs.
import test from 'node:test';
import assert from 'node:assert/strict';
import { githubSync } from '../runtime/chrome-extension/github-sync.mjs';
import { fakeRepoHost, commit } from './fixtures/github-fake-host.mjs';
import { listConflicts, reviewConflict, resolve, describe } from '../runtime/chrome-extension/github-merge.mjs';

const ID = 'abcdef0123456789abcdef01', MIN = 60_000;
const tick = () => new Promise(resolve => setTimeout(resolve, 2));

/** One virtual clock and its timers; `settle` waits until no computer is in the middle of saving. */
function world() {
  let t = 1_800_000_000_000; const jobs = [], all = [];
  const timers = owner => ({ set: (fn, ms) => { const job = { fn, at: t + ms, owner, live: true }; jobs.push(job); return job; }, clear: job => { if (job) job.live = false; } });
  // a hung helper keeps its computer saving, so the wait is bounded
  const settle = async () => { for (let i = 0; i < 6 || (i < 60 && all.some(c => c.state().state === 'saving')); i++) await tick(); await Promise.all(all.map(c => c.idle)); };
  return { now: () => t, timers, all, settle,
    async advance(ms) {
      const end = t + ms; await settle(); // a touch arms its timer after its record is written
      for (;;) {
        const job = jobs.filter(j => j.live && j.at <= end && !j.owner.dead).sort((a, b) => a.at - b.at)[0];
        if (!job) break; job.live = false; t = Math.max(t, job.at); job.fn(); await settle();
      }
      t = end; await settle();
    } };
}
/** The project store: one record per project, written whole (like setMeta's single transaction). */
const memory = () => { const data = new Map(); return { data, getMeta: async (p, k) => structuredClone(data.get(p + k) ?? null), setMeta: async (p, k, v) => { if (v === null) data.delete(p + k); else data.set(p + k, structuredClone(v)); return true; } }; };
const project = (text = { value: 'one\n' }) => ({ text, snapshot: async () => ({ main: 'main.tex', compiler: 'pdflatex', folders: [], files: [{ path: 'main.tex', content: text.value }], history: null, pdf: null }) });
/** A computer: a controller over a helper of its own, the shared repository, the shared clock and its own durable store. */
async function computer(w, { repo, store = memory(), text, room, host = fakeRepoHost(ID, { repo }) } = {}) {
  const owner = { dead: false }, p = project(text);
  const c = await githubSync({ host, project: ID, store, snapshot: p.snapshot, room, now: w.now, timers: w.timers(owner), random: () => 0.5 }).start();
  w.all.push(c); return Object.assign(c, { host, store, text: p.text, crash: () => { owner.dead = true; c.stop(); } });
}

test('the default is automatic, five minutes after the first unsaved change; nothing is sent when nothing changed', async () => {
  const w = world(), a = await computer(w);
  await w.advance(10 * MIN); assert.equal(a.host.repo.commits, 1, 'a linked project that GitHub does not have yet is saved once'); assert.equal(a.state().state, 'idle');
  a.text.value = 'two\n'; a.touch(); await w.advance(0); assert.equal(a.state().state, 'pending');
  await w.advance(5 * MIN - 1000); assert.equal(a.host.repo.commits, 1, 'not before five minutes');
  await w.advance(1000); assert.equal(a.host.repo.commits, 2); assert.equal(a.state().state, 'idle'); assert.equal(a.queue.since, null);
  assert.equal(a.queue.saved.digest, (await a.host.github('status')).projects[0].digest);
  await w.advance(30 * MIN); assert.equal(a.host.repo.commits, 2, 'unchanged: no second commit');
  a.touch(); await w.advance(6 * MIN); assert.equal(a.host.repo.commits, 2, 'touched but identical: GitHub already has it, no commit'); assert.equal(a.state().state, 'idle');
});

test('settings are simple: automatic every 5, 15 or 60 minutes, or only when asked; Save now always works and a bad choice is refused', async () => {
  const w = world(), a = await computer(w);
  await a.settings('auto', 15); a.text.value = 'x'; a.touch(); await w.advance(14 * MIN); assert.equal(a.host.repo.commits, 0); await w.advance(MIN); assert.equal(a.host.repo.commits, 1);
  await a.settings('manual', 5); a.text.value = 'y'; a.touch(); await w.advance(24 * 60 * MIN); assert.equal(a.host.repo.commits, 1, 'manual: never on its own'); assert.equal(a.state().state, 'pending');
  const result = await a.saveNow(); assert.equal(result.ok, true); assert.equal(a.host.repo.commits, 2); assert.equal(a.state().state, 'idle');
  await assert.rejects(a.settings('auto', 0), /from 1 to 1440/); await assert.rejects(a.settings('auto', 1441), /from 1 to 1440/); await assert.rejects(a.settings('often', 5), /when to save/);
  assert.deepEqual([a.queue.mode, a.queue.minutes], ['manual', 5], 'a refused choice changes nothing');
  assert.equal((await a.store.getMeta(ID, 'github')).mode, 'manual', 'stored on the project');
});

test('the queue survives a crash before the remote update: reopening saves the same state once', async () => {
  const w = world(), repo = fakeRepoHost(ID).repo, store = memory(), a = await computer(w, { repo, store });
  a.text.value = 'unsaved\n'; a.touch(); await w.advance(MIN);
  assert.ok((await store.getMeta(ID, 'github')).since, 'the unsaved revision is on disk before anything is sent');
  const stuck = a.host.github; a.host.github = op => op === 'push_commit' ? new Promise(() => {}) : stuck(op); // the computer dies mid-upload
  await w.advance(5 * MIN); a.crash(); assert.equal(repo.commits, 0);
  const b = await computer(w, { repo, store, text: { value: 'unsaved\n' } }); assert.ok(b.queue.since, 'reopened: still unsaved');
  await w.advance(5 * MIN); assert.equal(repo.commits, 1); assert.equal(b.queue.since, null);
});

test('crash after the remote update: the repeat is recognised and makes no second commit', async () => {
  const w = world(), repo = fakeRepoHost(ID).repo, store = memory(), a = await computer(w, { repo, store });
  repo.faults.push({ op: 'push_commit', afterCommit: true, kind: 'transient', message: 'connection lost' }); // GitHub has it, the answer was lost
  a.text.value = 'landed\n'; a.touch(); await w.advance(5 * MIN);
  assert.equal(repo.commits, 1); assert.equal(a.state().state, 'waiting'); assert.ok(a.queue.since, 'not marked saved without the answer');
  a.crash(); const b = await computer(w, { repo, store, text: { value: 'landed\n' } });
  await w.advance(5 * MIN); assert.equal(repo.commits, 1, 'no duplicate'); assert.equal(b.queue.since, null); assert.equal(b.state().state, 'idle');
  const fresh = await computer(w, { repo, text: { value: 'landed\n' } }); // another profile that never recorded it
  fresh.touch(); await w.advance(6 * MIN); assert.equal(repo.commits, 1);
});

test('network loss: backoff doubles, editing carries on, the first success clears the queue; a repository answer is never lost on the way', async () => {
  const w = world(), a = await computer(w), repo = a.host.repo;
  for (let i = 0; i < 3; i++) repo.faults.push({ op: 'push_begin', kind: 'transient', message: 'GitHub is unreachable from this network' });
  a.text.value = 'a'; a.touch(); await w.advance(5 * MIN); assert.equal(a.state().state, 'waiting'); assert.equal(a.queue.attempts, 1);
  a.text.value = 'ab'; a.touch(); // offline editing keeps working and the revision stays queued
  await w.advance(4_900); assert.equal(repo.calls.filter(c => c === 'push_begin').length, 1, 'first retry only after 5 s');
  await w.advance(200); assert.equal(repo.calls.filter(c => c === 'push_begin').length, 2);
  await w.advance(9_800); assert.equal(repo.calls.filter(c => c === 'push_begin').length, 2, 'second retry after 10 s');
  await w.advance(300); assert.equal(repo.calls.filter(c => c === 'push_begin').length, 3);
  await w.advance(20_100); assert.equal(repo.commits, 1); assert.equal(a.state().state, 'idle');
  const files = repo.files.get('main.tex'); assert.equal(new TextDecoder().decode(files), 'ab', 'the latest state was saved');
});

test('retry-after is honoured, and a long outage is bounded: bursts of eight, then a whole interval, never dropped', async () => {
  const w = world(), a = await computer(w), repo = a.host.repo;
  repo.faults.push({ op: 'push_commit', kind: 'rate', retryAfter: 600, message: 'GitHub asked to wait' });
  a.text.value = 'r'; a.touch(); await w.advance(5 * MIN); assert.equal(a.state().state, 'waiting');
  await w.advance(599_000); assert.equal(repo.commits, 0, 'not before the wait GitHub asked for'); await w.advance(2_000); assert.equal(repo.commits, 1);
  for (let i = 0; i < 200; i++) repo.faults.push({ op: 'push_begin', kind: 'transient', message: 'down' });
  a.text.value = 'r2'; a.touch(); await w.advance(5 * MIN + 60 * 60_000 * 3);
  const attempts = repo.calls.filter(c => c === 'push_begin').length; assert.ok(attempts >= 9 && attempts <= 80, `bursts of eight with pauses, not a loop: ${attempts} calls in three hours`);
  assert.ok(a.queue.since, 'still unsaved, never discarded'); repo.faults.length = 0; await w.advance(30 * MIN); assert.equal(a.queue.since, null); assert.equal(repo.commits, 2);
});

test('sign-in lost or access removed: saving pauses with the reason, nothing is retried in a loop, reconnecting then saving now resumes; a reopen tries again', async () => {
  const w = world(), a = await computer(w), repo = a.host.repo, store = a.store;
  repo.faults.push({ op: 'push_begin', kind: 'auth', message: 'Sign in to GitHub again' });
  a.text.value = 'q'; a.touch(); await w.advance(5 * MIN); assert.equal(a.state().state, 'blocked'); assert.match(a.state().message, /Sign in/);
  const calls = repo.calls.length; await w.advance(6 * 60 * MIN); assert.equal(repo.calls.length, calls, 'no retries while blocked'); assert.ok(a.queue.since);
  assert.equal((await store.getMeta(ID, 'github')).blocked.kind, 'auth');
  a.crash(); const b = await computer(w, { repo, store, text: a.text }); assert.equal(b.queue.blocked, null, 'a reopened project tries again'); await w.advance(MIN); assert.equal(repo.commits, 1);
  const c = await computer(w, { repo: fakeRepoHost(ID).repo, text: { value: 'x' } }); c.host.state.connected = false;
  c.text.value = 'y'; c.touch(); await w.advance(5 * MIN); assert.equal(c.state().kind, 'auth'); c.host.state.connected = true;
  assert.equal((await c.saveNow()).ok, true); assert.equal(c.state().state, 'idle');
});

test('a changed repository is never overwritten; the revision stays queued and says why', async () => {
  const w = world(), a = await computer(w), repo = a.host.repo;
  a.text.value = 'mine'; a.touch(); await w.advance(5 * MIN); assert.equal(repo.commits, 1);
  repo.foreign = true; a.text.value = 'mine2'; a.touch(); await w.advance(5 * MIN);
  assert.equal(repo.commits, 1); assert.equal(a.state().kind, 'conflict'); assert.match(a.state().message, /Nothing was overwritten/); assert.ok(a.queue.since);
  await w.advance(120 * MIN); assert.equal(repo.commits, 1);
});

test('cancelling stops the upload and publishes nothing; the revision is tried again later', async () => {
  const w = world(), a = await computer(w), repo = a.host.repo, github = a.host.github.bind(a.host);
  a.host.github = async (op, args) => { if (op === 'push_begin') { a.cancel(); } return github(op, args); };
  a.text.value = 'c'; a.touch(); await w.advance(5 * MIN);
  assert.equal(repo.commits, 0); assert.ok(repo.calls.includes('push_abort')); assert.ok(a.queue.since); assert.equal(a.queue.blocked, null);
  a.host.github = github; await w.advance(5 * MIN); assert.equal(repo.commits, 1);
});

test('leaving: one bounded final attempt saves when it can; when it cannot, the stored queue still carries the revision', async () => {
  const w = world(), a = await computer(w), repo = a.host.repo;
  a.text.value = 'bye'; a.touch(); assert.equal(await a.final(), true); assert.equal(repo.commits, 1); assert.equal(await a.final(), false, 'nothing left to save');
  const b = await computer(w, { repo: fakeRepoHost(ID).repo, text: { value: 'b0' } }), github = b.host.github.bind(b.host);
  b.host.github = (op, args) => op === 'push_commit' ? new Promise(() => {}) : github(op, args); b.text.value = 'b1'; b.touch();
  const gave = b.final(30); await w.advance(60); assert.equal(await gave, false); assert.ok((await b.store.getMeta(ID, 'github')).since, 'the shutdown callback was not needed');
  const blocked = await computer(w, { repo: fakeRepoHost(ID).repo }); blocked.host.repo.faults.push({ op: 'push_begin', kind: 'rate', retryAfter: 900 });
  blocked.text.value = 'z'; blocked.touch(); await w.advance(5 * MIN); assert.equal(await blocked.final(), false, 'a rate limit is honoured even when leaving');
});

test('shared session: only the coordinator saves; when it leaves the next member with the copy permission takes over; guests never save', async () => {
  const w = world(), repo = fakeRepoHost(ID).repo, roles = { own: 'copy', co: 'copy', guest: 'online' };
  const live = { coordinator: 'own', succession: ['co', 'guest'] };
  const mk = (me, text) => computer(w, { repo, text, room: () => ({ me, coordinator: live.coordinator, roles, succession: live.succession.filter(k => k !== me && k !== live.coordinator) }) });
  const text = { value: 'shared\n' }, a = await mk('own', text), b = await mk('co', { value: 'shared\n' }), g = await mk('guest', { value: 'shared\n' });
  for (const x of [a, b, g]) { x.text.value = 'shared edit\n'; x.touch(); }
  await w.advance(5 * MIN); assert.equal(repo.commits, 1, 'one computer pushed'); assert.equal(a.state().state, 'idle');
  assert.equal(b.state().state, 'held'); assert.equal(g.state().state, 'held'); await assert.rejects(b.saveNow(), /Another computer/); await assert.rejects(g.saveNow(), /Another computer/);
  // the coordinator leaves; the room elects the next member; both others learn of it
  a.crash(); live.coordinator = 'co'; live.succession = ['guest'];
  for (const x of [b, g]) { x.text.value = 'after handover\n'; x.touch(); x.roomChanged(); }
  // `co` never saved or opened the repository, so it has no common version with GitHub: refused, nothing is overwritten, its version is kept as a conflict (GH-06)
  await w.advance(5 * MIN); assert.equal(repo.commits, 1, 'refused, not overwritten'); assert.equal(b.state().kind, 'conflict'); assert.ok(b.queue.since, 'kept');
  // a member that knows GitHub's latest commit (it saved, or opened it) takes over and saves once
  b.host.state.projects[0].head = commit(1); await b.refresh(); await w.advance(5 * MIN);
  assert.equal(repo.commits, 2, 'the new coordinator saved, once'); assert.equal(new TextDecoder().decode(repo.files.get('main.tex')), 'after handover\n');
  assert.equal(b.state().state, 'idle'); assert.equal(g.state().state, 'held');
  // the old coordinator reopens as a plain participant: its older queue does not push over the room's work
  const again = await mk('own', { value: 'stale\n' }); again.touch(); await w.advance(30 * MIN); assert.equal(repo.commits, 2); assert.equal(again.state().state, 'held');
  // it coordinates again alone with a stale state and an old record of GitHub: refused, kept
  live.coordinator = 'own'; live.succession = []; again.roomChanged(); again.touch(); await w.advance(5 * MIN);
  assert.equal(repo.commits, 2); assert.equal(again.state().kind, 'conflict'); assert.ok(again.queue.since, 'refused, not discarded');
});

test('a handover changes nothing when both computers already hold the same state: the second save is recognised, not duplicated', async () => {
  const w = world(), repo = fakeRepoHost(ID).repo, roles = { own: 'copy', co: 'copy' }, live = { coordinator: 'own' };
  const mk = me => computer(w, { repo, text: { value: 'same\n' }, room: () => ({ me, coordinator: live.coordinator, roles, succession: ['own', 'co'].filter(k => k !== me && k !== live.coordinator) }) });
  const a = await mk('own'), b = await mk('co'); a.touch(); b.touch(); await w.advance(5 * MIN); assert.equal(repo.commits, 1);
  a.crash(); live.coordinator = 'co'; b.roomChanged(); b.touch(); await w.advance(5 * MIN); assert.equal(repo.commits, 1, 'identical content: unchanged'); assert.equal(b.state().state, 'idle');
});

test('a project that is not linked, or a damaged stored record, is handled without losing the edit', async () => {
  const w = world(), host = fakeRepoHost(ID); host.state.projects = [];
  const off = await computer(w, { host }); off.touch(); assert.equal(off.state().state, 'off'); await w.advance(10 * MIN); assert.equal(host.repo.commits, 0);
  const store = memory(); store.data.set(ID + 'github', { mode: 'sometimes', minutes: 0, since: 'x', blocked: { kind: 'auth' }, attempts: 400, saved: { digest: 5 } });
  const b = await computer(w, { store }); assert.deepEqual([b.queue.mode, b.queue.minutes, b.queue.attempts, b.queue.saved, b.queue.blocked], ['auto', 5, 0, null, null]);
  const broken = { ...store, setMeta: async () => { throw Error('disk full'); } }, c = await computer(w, { store: broken }); c.text.value = 'k'; c.touch(); await w.advance(5 * MIN);
  assert.equal(c.host.repo.commits, 1, 'saving to GitHub does not depend on the local record being written'); assert.equal(c.state().persistError, 'disk full');
});

// ---- GH-06: competing saves, conflicts kept on GitHub, changes brought in from GitHub ------------------------------------------------------
const enc = text => new TextEncoder().encode(text), dec = bytes => new TextDecoder().decode(bytes);
/** An open project of several files, with the workspace's applyIncoming: a put never lands on an existing path, a text change only on one. */
function tree(init) {
  const files = new Map(Object.entries(init)); let touch = () => {};
  const b64 = bytes => btoa(String.fromCharCode(...bytes));
  return { files, set touch(fn) { touch = fn; },
    snapshot: async () => ({ main: 'main.tex', compiler: 'pdflatex', folders: [], files: [...files].map(([path, v]) => typeof v === 'string' ? { path, content: v } : { path, data: b64(v) }), history: null, pdf: null }),
    apply: async ops => { touch(); for (const op of ops) {
      if (op.kind === 'text') { assert.equal(typeof files.get(op.path), 'string', `${op.path} is a text file here`); files.set(op.path, op.text); }
      else if (op.kind === 'remove') assert.ok(files.delete(op.from), `${op.from} exists`);
      else { assert.ok(!files.has(op.path), 'a put never overwrites'); files.set(op.path, op.doc ? dec(op.bytes) : op.bytes); }
    } touch(); } };
}
/** A computer with a project of several files. `opened`: it opened GitHub's current version (GH-04 links it at that commit). */
async function machine(w, repo, init, { store = memory(), opened = false } = {}) {
  const p = tree(init), host = fakeRepoHost(ID, { repo }), owner = { dead: false };
  if (opened) { const pulled = await host.github('pull', {}); await host.github('pull_end'); await host.github('adopt', { project: ID, repository_id: 77, commit: pulled.commit, digest: pulled.digest }); }
  const c = await githubSync({ host, project: ID, store, snapshot: p.snapshot, apply: p.apply, now: w.now, timers: w.timers(owner), random: () => 0.5 }).start();
  p.touch = () => c.touch(); w.all.push(c);
  return Object.assign(c, { host, store, files: p.files, snapshot: p.snapshot, apply: p.apply, crash: () => { owner.dead = true; c.stop(); },
    edit(path, value) { if (value === undefined) p.files.delete(path); else p.files.set(path, value); c.touch(); } });
}
const at = (repo, id) => new Map([...repo.versions.get(id).files].filter(([p]) => !p.startsWith('.latex-local/')).map(([p, b]) => [p, p.endsWith('.png') ? [...b] : dec(b)]));
const BASE = { 'main.tex': 'base\n', 'old.tex': 'old\n', 'fig.png': Uint8Array.of(1, 2, 3) };

test('GH-06: two accounts edit offline and save at once; the second version is kept on GitHub as a conflict, never over the first, and the base stays', async () => {
  const w = world(), a = await machine(w, null, BASE), repo = a.host.repo;
  a.touch(); await w.advance(5 * MIN); assert.equal(repo.commits, 1); const base = commit(1);
  const b = await machine(w, repo, BASE, { opened: true });
  // offline on both sides: an edit on both, an edit against a deletion, a binary change, a new file
  a.edit('main.tex', 'A\n'); a.edit('old.tex'); a.edit('fig.png', Uint8Array.of(9));
  b.edit('main.tex', 'B\n'); b.edit('old.tex', 'old, edited by B\n'); b.edit('b.tex', 'new from B\n');
  await a.saveNow(); await w.advance(5 * MIN); // A reaches GitHub first
  assert.equal(repo.commits, 2, 'one of them saved'); assert.equal(dec(repo.files.get('main.tex')), 'A\n', 'the first save stays the head');
  assert.equal(b.state().kind, 'conflict'); assert.match(b.state().message, /kept on GitHub as an unresolved conflict/); assert.equal(b.files.get('main.tex'), 'B\n', 'nothing changed here');
  const [kept] = await listConflicts(b.host, ID); assert.equal(kept.base, base); assert.equal(kept.head, commit(2));
  assert.deepEqual(at(repo, kept.commit), new Map([['b.tex', 'new from B\n'], ['fig.png', [1, 2, 3]], ['main.tex', 'B\n'], ['old.tex', 'old, edited by B\n']]), 'the whole other version');
  assert.deepEqual(at(repo, base), new Map([['fig.png', [1, 2, 3]], ['main.tex', 'base\n'], ['old.tex', 'old\n']]), 'the common base');
  // retrying (the queue never retries a conflict by itself; a manual save does) keeps the same single conflict
  await b.saveNow(); await w.advance(30 * MIN); assert.equal(repo.branches.size, 1); assert.equal(repo.commits, 2);
});

test('GH-06: a later participant on a third computer finds the conflict and resolves it with both originals offline; both versions stay in history', async () => {
  const w = world(), a = await machine(w, null, BASE), repo = a.host.repo; a.touch(); await w.advance(5 * MIN);
  const b = await machine(w, repo, BASE, { opened: true });
  a.edit('main.tex', 'A\n'); a.edit('old.tex'); a.edit('fig.png', Uint8Array.of(9)); b.edit('main.tex', 'B\n'); b.edit('old.tex', 'old, edited by B\n'); b.edit('b.tex', 'new from B\n');
  await a.saveNow(); await w.advance(5 * MIN); a.crash(); b.crash(); // A reached GitHub first; both leave
  const c = await machine(w, repo, { 'main.tex': 'A\n', 'fig.png': Uint8Array.of(9) }, { opened: true });
  const [found] = await listConflicts(c.host, ID), review = await reviewConflict(c.host, ID, found, await c.snapshot());
  assert.equal(review.incoming, 'conflict', 'this computer has GitHub\'s head, so the other version comes in');
  assert.deepEqual(describe(review.plan), ['From GitHub: b.tex', 'Kept as both versions: main.tex (the other one as main (from GitHub).tex)', 'Changed on one side and deleted on the other, kept: old.tex']);
  assert.equal(c.files.size, 2, 'reviewing changes nothing');
  const r = await resolve(c, review, c.apply, c.snapshot); assert.equal(r.ok, true, r.message);
  assert.deepEqual(at(repo, commit(3)), new Map([['b.tex', 'new from B\n'], ['fig.png', [9]], ['main (from GitHub).tex', 'B\n'], ['main.tex', 'A\n'], ['old.tex', 'old, edited by B\n']]));
  assert.deepEqual(repo.versions.get(commit(3)).parents, [commit(2), found.commit], 'the resolution has both versions as parents');
  assert.equal(repo.branches.size, 0); assert.equal(c.state().state, 'idle'); assert.equal(c.queue.merge, null);
  // the original computer of the conflict reopens: it has changed nothing since, so it brings the resolution in instead of conflicting again
  const back = await machine(w, repo, { 'main.tex': 'B\n', 'old.tex': 'old, edited by B\n', 'b.tex': 'new from B\n', 'fig.png': Uint8Array.of(1, 2, 3) }, { opened: true });
  assert.equal(back.files.get('main.tex'), 'B\n'); back.edit('main.tex', 'A\n'); await w.advance(5 * MIN); // (it was linked at the resolution here; a plain edit now saves)
  assert.equal(repo.commits, 4); assert.equal(back.state().state, 'idle');
});

test('GH-06: an unchanged computer brings in the newer version from GitHub; a computer that never opened the repository is refused, kept as a conflict and resolved', async () => {
  const w = world(), a = await machine(w, null, BASE), repo = a.host.repo; a.touch(); await w.advance(5 * MIN);
  const d = await machine(w, repo, BASE, { opened: true }); await w.advance(5 * MIN); assert.equal(d.state().state, 'idle');
  a.edit('main.tex', 'newer\n'); a.edit('extra.tex', 'x\n'); a.edit('old.tex'); await w.advance(5 * MIN); assert.equal(repo.commits, 2);
  d.touch(); await w.advance(5 * MIN); // its next save checks GitHub first
  assert.deepEqual([...d.files.keys()].sort(), ['extra.tex', 'fig.png', 'main.tex']); assert.equal(d.files.get('main.tex'), 'newer\n');
  assert.equal(d.host.state.projects[0].head, commit(2), 'GitHub\'s head is now its base'); assert.equal(repo.commits, 2, 'bringing in makes no commit');
  // GH-03's gap: a saving computer that never opened the repository, with other content: kept as a conflict without a claimed base, then resolved
  const e = await machine(w, repo, { 'main.tex': 'mine\n' }); e.touch(); await w.advance(5 * MIN);
  assert.equal(e.state().kind, 'conflict'); assert.equal(repo.commits, 2);
  const [found] = await listConflicts(e.host, ID); assert.equal(found.base, null);
  const review = await reviewConflict(e.host, ID, found, await e.snapshot()); assert.equal(review.incoming, 'head');
  assert.deepEqual(describe(review.plan), ['From GitHub: extra.tex, fig.png', 'Kept as both versions: main.tex (the other one as main (from GitHub).tex)']);
  assert.equal((await resolve(e, review, e.apply, e.snapshot)).ok, true);
  assert.deepEqual(at(repo, commit(3)), new Map([['extra.tex', 'x\n'], ['fig.png', [1, 2, 3]], ['main (from GitHub).tex', 'newer\n'], ['main.tex', 'mine\n']]));
  // the same content on a new computer is simply adopted: nothing to resolve
  const f = await machine(w, repo, Object.fromEntries([...e.files])); f.touch(); await w.advance(5 * MIN); assert.equal(f.state().state, 'idle'); assert.equal(repo.commits, 3);
});

test('GH-06: crashes before or after keeping a conflict, or after applying a resolution, lose nothing; malformed or moved versions are never applied', async () => {
  const w = world(), a = await machine(w, null, BASE), repo = a.host.repo; a.touch(); await w.advance(5 * MIN);
  const store = memory(), b = await machine(w, repo, BASE, { opened: true, store });
  a.edit('main.tex', 'A\n'); await w.advance(5 * MIN);
  // before: GitHub cannot take the conflict; the version stays here, honestly reported, and is offered again
  repo.faults.push({ op: 'preserve', message: 'GitHub could not be reached' }); b.edit('main.tex', 'B\n'); await w.advance(5 * MIN);
  assert.match(b.state().message, /kept only here/); assert.equal(repo.branches.size, 0); assert.equal(b.files.get('main.tex'), 'B\n');
  await b.saveNow(); assert.match(b.state().message, /kept on GitHub/); assert.equal(repo.branches.size, 1);
  // after: a crash once it was kept; the reopened computer finds the same conflict, no second one
  b.crash(); const b2 = await machine(w, repo, { ...BASE, 'main.tex': 'B\n' }, { store }); b2.host.state.projects[0].head = commit(1); b2.host.state.projects[0].digest = b.host.state.projects[0].digest;
  await b2.saveNow(); assert.equal(repo.branches.size, 1);
  const [found] = await listConflicts(b2.host, ID);
  // a version on GitHub whose files do not match its manifest is refused before anything here changes
  const good = repo.versions.get(found.commit).files, bad = new Map(good); bad.set('main.tex', enc('tampered\n')); repo.versions.get(found.commit).files = bad;
  const c = await machine(w, repo, { 'main.tex': 'A\n', 'old.tex': 'old\n', 'fig.png': Uint8Array.of(1, 2, 3) }, { opened: true });
  await assert.rejects(reviewConflict(c.host, ID, found, await c.snapshot()), /does not match the snapshot/); assert.equal(c.files.get('main.tex'), 'A\n');
  repo.versions.get(found.commit).files = good;
  // a resolution applied here and then a crash before it was saved: reopening keeps it queued with its head and conflict, and saving closes it
  const review = await reviewConflict(c.host, ID, found, await c.snapshot());
  repo.faults.push({ op: 'push_begin', kind: 'transient', message: 'GitHub is unreachable from this network' });
  assert.equal((await resolve(c, review, c.apply, c.snapshot)).ok, false); assert.equal(c.files.get('main (from GitHub).tex'), 'B\n', 'applied here');
  assert.deepEqual(c.queue.merge, { head: commit(2), commits: [found.commit] });
  c.crash(); const cStore = c.store, c2 = await machine(w, repo, Object.fromEntries([...c.files]), { store: cStore }); Object.assign(c2.host.state.projects[0], c.host.state.projects[0]);
  assert.deepEqual(c2.queue.merge, { head: commit(2), commits: [found.commit] }, 'the resolution survived the crash');
  assert.equal((await c2.saveNow()).ok, true); assert.equal(repo.branches.size, 0); assert.deepEqual(repo.versions.get(commit(3)).parents, [commit(2), found.commit]);
  // a resolution reviewed against a head that moved since is refused, and must be reviewed again
  a.host.state.projects[0].head = commit(3); a.edit('main.tex', 'A again\n');
  const d = await machine(w, repo, Object.fromEntries([...c.files]), { opened: true });
  a.touch(); await w.advance(5 * MIN); assert.equal(repo.commits, 4); // GitHub moves on after d's review
  await d.resolving({ head: commit(3), commits: [found.commit] });
  const moved = await d.saveNow(); assert.equal(moved.ok, false); assert.match(moved.message, /changed on GitHub again/); assert.equal(d.queue.merge, null, 'reviewed again, never pushed as an old resolution');
});

test('GH-06: a resolution that cannot be applied completely never closes the conflict', async () => {
  const w = world(), a = await machine(w, null, BASE), repo = a.host.repo; a.touch(); await w.advance(5 * MIN);
  const b = await machine(w, repo, BASE, { opened: true }); a.edit('main.tex', 'A\n'); await a.saveNow(); b.edit('main.tex', 'B\n'); await b.saveNow();
  const [found] = await listConflicts(a.host, ID), review = await reviewConflict(a.host, ID, found, await a.snapshot());
  await assert.rejects(resolve(a, review, async () => { throw Error('Close main.tex in the other editor, then try again'); }, a.snapshot), /other editor/);
  assert.equal(a.queue.merge, null); await a.saveNow(); assert.equal(repo.branches.size, 1, 'still open on GitHub'); assert.equal(repo.versions.get(commit(repo.commits)).parents.length, 1);
});

// ---- data loss: text typed while another version is being read must survive being brought in (A1 bug hunt, 11 December 2026) ------------------
test('typing while a newer GitHub version is being read is not replaced when that version is brought in; the typed text meets it as a conflict instead', async () => {
  const w = world(), a = await machine(w, null, BASE), repo = a.host.repo; a.touch(); await w.advance(5 * MIN);
  const d = await machine(w, repo, BASE, { opened: true }); await w.advance(5 * MIN);
  a.edit('main.tex', 'newer\n'); await w.advance(5 * MIN); assert.equal(repo.commits, 2);
  const github = d.host.github.bind(d.host); let typed = 0;
  d.host.github = async (op, args) => { if (op === 'pull' && !typed++) { d.files.set('main.tex', 'base\nmy typing\n'); d.touch(); } return github(op, args); };
  d.touch(); await w.advance(5 * MIN);
  assert.ok(typed >= 1, 'the edit happened during the read');
  assert.equal(d.files.get('main.tex'), 'base\nmy typing\n', 'what was typed is still there');
  await w.advance(30 * MIN); assert.equal(d.files.get('main.tex'), 'base\nmy typing\n'); assert.equal(repo.commits, 2, 'nothing was overwritten on GitHub');
  assert.equal(d.state().kind, 'conflict', 'the typed text is kept on GitHub as a conflict to resolve');
});

test('a conflict review that has been open while the person typed in an affected file is refused before anything is applied', async () => {
  const w = world(), a = await machine(w, null, BASE), repo = a.host.repo; a.touch(); await w.advance(5 * MIN);
  const b = await machine(w, repo, BASE, { opened: true }); a.edit('main.tex', 'A\n'); await a.saveNow(); b.edit('old.tex', 'B old\n'); await b.saveNow();
  const [found] = await listConflicts(a.host, ID), review = await reviewConflict(a.host, ID, found, await a.snapshot());
  assert.deepEqual(review.plan.ops.map(op => [op.kind, op.path]), [['text', 'old.tex']]);
  a.files.set('old.tex', 'old\ntyped after the review\n');
  await assert.rejects(resolve(a, review, a.apply, a.snapshot), /old\.tex changed here/);
  assert.equal(a.files.get('old.tex'), 'old\ntyped after the review\n'); assert.equal(a.queue.merge, null);
  const fresh = await reviewConflict(a.host, ID, found, await a.snapshot()); assert.equal((await resolve(a, fresh, a.apply, a.snapshot)).ok, true, 'a new review applies');
});

test('GH-07: a restore adds a new version and keeps every older one; typing while the old version is read stops it before anything is replaced', async () => {
  const { restore } = await import('../runtime/chrome-extension/github-history.mjs');
  const w = world(), a = await machine(w, null, { 'main.tex': 'one\n' }), repo = a.host.repo; a.touch(); await w.advance(5 * MIN);
  a.edit('main.tex', 'two\n'); await w.advance(5 * MIN); assert.equal(repo.commits, 2);
  const context = { host: a.host, sync: a, snapshot: a.snapshot, applyIncoming: a.apply, project: () => ID, shared: () => false };
  const done = await restore(context, commit(1)); assert.equal(a.files.get('main.tex'), 'one\n'); assert.equal(done.saved, true);
  assert.equal(repo.commits, 3, 'a new version, never a rewrite'); assert.equal(dec(repo.versions.get(commit(2)).files.get('main.tex')), 'two\n', 'the version it replaced is still there');
  const github = a.host.github.bind(a.host); let typed = false;
  a.host.github = async (op, args) => { if (op === 'pull' && !typed) { typed = true; a.files.set('main.tex', 'one\ntyped meanwhile\n'); a.touch(); } return github(op, args); };
  await assert.rejects(restore(context, commit(2)), /main\.tex changed here/);
  assert.equal(a.files.get('main.tex'), 'one\ntyped meanwhile\n', 'nothing typed was replaced'); assert.equal(repo.commits, 3);
});

test('opening a project in a browser that never used GitHub does not start the helper', async () => {
  let calls = 0; const host = { github: async () => { calls++; return { projects: [] }; } };
  const store = { getMeta: async () => null, setMeta: async () => {} };
  const quiet = await githubSync({ host, project: ID, store, snapshot: async () => ({}), used: () => false }).start();
  assert.equal(calls, 0); assert.equal(quiet.state?.().bound ?? false, false);
  await githubSync({ host, project: ID, store, snapshot: async () => ({}), used: () => true }).start();
  assert.equal(calls, 1, 'a browser that used GitHub still checks whether the project is linked');
  await githubSync({ host, project: ID, store: { ...store, getMeta: async () => ({ since: null }) }, snapshot: async () => ({}), used: () => false }).start();
  assert.equal(calls, 2, 'a project with a stored GitHub record is always checked');
});
