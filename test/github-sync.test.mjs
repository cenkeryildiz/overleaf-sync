// SPDX-License-Identifier: AGPL-3.0-only
// GH-03: automatic saving to GitHub against the fake helper: interval and settings, the durable queue across crashes, classified failures with
// backoff and retry-after, cancellation, the final attempt and the single saving computer of a shared session. Rules: runtime/core/src/github/sync.rs.
import test from 'node:test';
import assert from 'node:assert/strict';
import { githubSync } from '../runtime/chrome-extension/github-sync.mjs';
import { fakeRepoHost } from './fixtures/github-fake-host.mjs';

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
  await assert.rejects(a.settings('auto', 7), /offered intervals/); await assert.rejects(a.settings('often', 5), /automatic or manual/);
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
  assert.equal(repo.commits, 1); assert.equal(a.state().kind, 'conflict'); assert.match(a.state().message, /Nothing was uploaded/); assert.ok(a.queue.since);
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
  // `co` never saved or opened the repository, so its record of GitHub's latest commit is older: GitHub refuses, nothing is overwritten (GH-06 resolves this)
  await w.advance(5 * MIN); assert.equal(repo.commits, 1, 'refused, not overwritten'); assert.equal(b.state().kind, 'conflict'); assert.ok(b.queue.since, 'kept');
  // a member that knows GitHub's latest commit (it saved, or opened it) takes over and saves once
  b.host.state.projects[0].head = 'c1'; await b.refresh(); await w.advance(5 * MIN);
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
  const store = memory(); store.data.set(ID + 'github', { mode: 'sometimes', minutes: 3, since: 'x', blocked: { kind: 'auth' }, attempts: 400, saved: { digest: 5 } });
  const b = await computer(w, { store }); assert.deepEqual([b.queue.mode, b.queue.minutes, b.queue.attempts, b.queue.saved, b.queue.blocked], ['auto', 5, 0, null, null]);
  const broken = { ...store, setMeta: async () => { throw Error('disk full'); } }, c = await computer(w, { store: broken }); c.text.value = 'k'; c.touch(); await w.advance(5 * MIN);
  assert.equal(c.host.repo.commits, 1, 'saving to GitHub does not depend on the local record being written'); assert.equal(c.state().persistError, 'disk full');
});
