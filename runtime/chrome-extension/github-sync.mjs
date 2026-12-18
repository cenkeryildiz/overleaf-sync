// SPDX-License-Identifier: AGPL-3.0-only
// GH-03: automatic saving of one linked project to its GitHub repository. The decisions (interval, retry/backoff, who saves in a shared session,
// what a failed attempt does to the queue) are latex-core `github.sync_*` (runtime/core/src/github/sync.rs); this file owns the clock, the timer,
// the helper calls and the storage.
// The queue is one small record on the project itself (IndexedDB, key `github`, written in one transaction): "unsaved since T", the retry time,
// the reason a block waits for the person, and the digest GitHub last confirmed. The project's own files are the revision; a newer state
// supersedes an older one and the edit history rides inside every snapshot. The record is written when the project first changes and after every
// attempt, so a crash or a closed browser loses nothing; the final attempt when leaving only saves time and is never relied on. A save that
// reached GitHub but whose answer was lost is repeated on the next attempt and the helper answers "unchanged" (same content), so there is no
// duplicate commit; a changed repository refuses the overwrite (conflict) and the revision stays queued.
// GH-06: before an unchanged project is called saved, GitHub's head is checked; a newer version there is brought in (github-merge.mjs `bringIn`).
// A changed project that meets a newer head is kept on GitHub as an unresolved conflict by the helper, and saving waits until it is resolved.
// A resolution applied here is recorded first (`merge`), so its save always closes the conflict and builds on the head it was reviewed against.
import { run } from './core.mjs';
import { buildSnapshot, pushSnapshot } from './github-snapshot.mjs';
import { bringIn } from './github-merge.mjs';

const KEY = 'github', WATCH = 30_000, LONGEST = 2 ** 31 - 1;

/**
 * host: the helper client ({ github(op, args) }). store: { getMeta, setMeta } of the project store. snapshot(): what the open project provides
 * (it flushes pending edits). room(): null outside a shared session, else { me, coordinator, roles, succession } (p2p-room `publishView`).
 * apply(ops): the workspace's way to change the open project (context.applyIncoming); without it a newer version on GitHub is never applied here.
 * clock/timers/random are injectable for tests.
 */
export function githubSync({ host, project, store, snapshot, apply = null, room = () => null, onChange = () => {}, now = Date.now, timers = { set: (...a) => setTimeout(...a), clear: id => clearTimeout(id) }, random = Math.random, used = () => { try { return localStorage.getItem('latex-local-github-used') === '1'; } catch { return true; } } }) {
  let record = null, bound = null, timer = null, running = null, abort = null, touched = 0, stopped = false, ended = false, persistError = null, chain = Promise.resolve();
  const sync = (op, args) => run('github.sync_' + op, { now: now(), record, ...args });
  const view = () => { const r = room(); return r ? { shared: true, ...r } : { shared: false, me: 'this computer' }; };
  const publisher = () => sync('publisher', view()).publisher;

  const persist = () => { if (ended) return chain; const copy = structuredClone(record); chain = chain.then(() => store.setMeta(project, KEY, copy)).then(() => { persistError = null; }, error => { persistError = error.message; }); return chain; };
  const change = async (next, { write = true } = {}) => { if (ended) return; record = next; onChange(state()); if (write) await persist(); arm(); };

  /** What the person should see: one of off, idle, pending, saving, waiting, held, blocked, with the plain reason. */
  function state() {
    if (!record) return { state: 'off', message: 'Not linked to GitHub' };
    const plan = sync('next', { publisher: publisher(), manual: false }), at = now();
    const base = { mode: record.mode, minutes: record.minutes, since: record.since, saved: record.saved, retryAt: record.next && record.next > at ? record.next : null, persistError };
    if (running) return { ...base, state: 'saving', message: 'Saving to GitHub…' };
    if (plan.action === 'blocked') return { ...base, state: 'blocked', kind: record.blocked.kind, message: record.blocked.message || 'Saving to GitHub is paused' };
    if (plan.action === 'hold') return { ...base, state: 'held', message: 'Another computer in this session saves this project to GitHub' };
    if (record.since === null) return { ...base, state: 'idle', message: 'Everything is saved to GitHub' };
    if (record.mode === 'manual') return { ...base, state: 'pending', message: 'Changes here are not on GitHub yet. Save when you are ready' };
    if (record.mode === 'compile' && !record.due && !(record.next > at)) return { ...base, state: 'pending', message: 'Changes here are saved to GitHub after the next compile' };
    return { ...base, state: record.next && record.next > at ? 'waiting' : 'pending', message: record.next && record.next > at ? `GitHub could not be reached. Trying again at ${new Date(record.next).toLocaleTimeString()}` : 'Changes here will be saved to GitHub soon' };
  }

  function arm() {
    timers.clear(timer); timer = null;
    if (!record || stopped || running) return;
    const plan = sync('next', { publisher: publisher(), manual: false });
    const watch = view().shared ? WATCH : LONGEST; // a hand-over in a shared session is noticed within half a minute
    if (plan.action === 'save') timer = timers.set(() => attempt(), 0);
    else if (plan.action === 'wait') timer = timers.set(arm, Math.min(Math.max(plan.at - now(), 0), watch, LONGEST));
    else if (view().shared) timer = timers.set(arm, watch);
  }

  const kindOf = error => error?.kind ?? (error?.name === 'AbortError' ? 'cancelled' : 'transient'); // a missing helper or network is retried; only the helper's own verdicts block

  /** One attempt: build the snapshot, skip it when GitHub already holds that state, else upload. Never throws; the outcome goes through the queue rules. */
  async function attempt({ manual = false, deadline = 0 } = {}) {
    if (running) return running;
    if (!manual && !publisher()) return null; // the timer fired just as another computer took over
    return running = (async () => {
      const started = now(), control = abort = new AbortController(), cut = deadline && timers.set(() => control.abort(), deadline);
      let outcome;
      try {
        const status = await host.github('status'), entry = status.projects?.find(p => p.project === project);
        if (!status.connected) outcome = { ok: false, kind: 'auth', message: 'Sign in to GitHub again to continue saving' };
        else if (entry?.state !== 'bound') { bound = false; return; } // not linked (any more): nothing to save; the queue stays
        else {
          bound = true;
          let snap, source; try { source = await snapshot(); snap = await buildSnapshot(source); } catch (error) { outcome = { ok: false, kind: 'local', message: error.message }; }
          if (!outcome) { const complete = snap.complete ? [] : snap.omitted, merge = record.merge;
            if (!merge && entry.digest === snap.digest) { // nothing changed here since GitHub last had this version: is that still GitHub's newest?
              const { changed } = await host.github('check', { project });
              outcome = changed ? await bringIn(host, project, entry, source, apply, snapshot) : { ok: true, digest: snap.digest, commit: entry.head ?? '', unchanged: true, omitted: complete };
            } else { const r = await pushSnapshot(host, project, snap, { signal: control.signal, ...(merge ? { expect: merge.head, merge: merge.commits } : {}) }); outcome = { ok: true, digest: r.digest ?? snap.digest, commit: r.commit, unchanged: !!r.unchanged, files: r.files, omitted: complete, resolved: r.resolved }; }
          }
        }
      } catch (error) { outcome = { ok: false, kind: kindOf(error), retryAfter: error.retryAfter, message: error.message }; }
      finally { timers.clear(cut); abort = null; }
      const done = run('github.sync_result', { now: now(), record, started, touched, jitter: random(), outcome });
      running = null; if (ended) return null; // GH-08: unlinked or deleted meanwhile; the outcome is dropped
      await change(done.record);
      return { ...outcome, manual };
    })().finally(() => { running = null; });
  }

  return {
    /** True once the project is linked to a repository (saveNow can run). */
    get linked() { return !!record && bound !== false; },
    /** Load the record (repairing a damaged one), find out whether the project is linked, and start the clock. A reopened project is unsaved until proven saved. */
    async start() {
      ended = false; const stored = await store.getMeta(project, KEY).catch(() => null);
      record = run('github.sync_normal', { now: now(), record: stored ?? {}, reopen: true });
      // A project never saved to GitHub, in a browser that never used GitHub, cannot be linked: do not start the helper on open.
      if (!stored && !used()) { bound = false; record = null; onChange(state()); return this; }
      const status = await host.github('status').catch(() => null);
      bound = status?.projects?.some(p => p.project === project && p.state === 'bound') ?? false;
      if (!bound) { record = null; onChange(state()); return this; }
      if (record.since === null) record = sync('touch'); // proof that nothing was missed comes from the first digest comparison
      await persist(); onChange(state()); arm(); return this;
    },
    /** Something in the project changed (called on every saved edit; cheap). */
    touch() { if (!record) return; touched = now(); if (record.since === null) change(sync('touch')); },
    /** The linked repository or the sign-in changed (github-ui calls this after connecting or creating the repository). */
    async refresh() { if (!record) await this.start(); else if (record.blocked) await change(sync('unblock')); },
    /** The room's coordinator or member list changed: who saves may be someone else now. */
    roomChanged() { onChange(state()); arm(); },
    /** The person pressed Save: the manual rules, then an attempt that also clears an earlier block. */
    async saveNow() {
      if (!record) throw Error('This project is not linked to a GitHub repository');
      const status = await host.github('status').catch(() => ({})), v = view();
      const rule = sync('may_save', { bound: bound !== false, connected: !!status.connected, shared: v.shared, publisher: publisher() });
      if (!rule.allowed) throw Error(rule.why);
      record = sync('unblock'); // a manual save also tries again after a block or a backoff
      return attempt({ manual: true });
    },
    /** GH-06: a reviewed resolution is about to be applied here ({ head, commits }); stored before the project changes, cleared by the save that closes it. */
    async resolving(merge) { if (!record) throw Error('This project is not linked to a GitHub repository'); record = run('github.sync_normal', { now: now(), record: { ...record, merge } }); await persist(); },
    /** The person cancelled a save in progress: nothing is published by an unfinished upload; the revision stays queued. */
    cancel() { abort?.abort(); },
    /** A compile succeeded: in "after every compile" mode an unsaved project is saved (at most once a minute; core `sync_compiled`). */
    async compiled() { if (record && record.mode === 'compile' && !ended) await change(sync('compiled')); },
    /** Automatic or manual, and the interval. */
    async settings(mode, minutes) { if (!record) throw Error('This project is not linked to a GitHub repository'); await change(run('github.sync_set', { record, now: now(), mode, minutes })); },
    /** Leaving (last browser closing, stopping a session): one bounded best-effort attempt. Correctness never depends on it: the record is already stored. */
    async final(ms = 8000) {
      if (!record || running || record.since === null || record.blocked || record.mode === 'manual' || record.next > now() || !publisher()) return false; // a rate limit or backoff is honoured even when leaving
      const gone = new Promise(resolve => timers.set(() => resolve(null), ms)); // a hung helper must not hold the page that is closing
      return !!(await Promise.race([attempt({ deadline: ms }), gone]))?.ok;
    },
    /** GH-08: the project is no longer linked (disconnected, or deleted on GitHub): the queue stops for good, an attempt in flight is cancelled and its outcome dropped, and the stored queue is removed.
     * The helper refuses a save staged before the link ended (save generation), so nothing started earlier can still be published. `refresh()` starts a new queue after a new link. */
    async end() {
      ended = true; timers.clear(timer); timer = null; const last = running; abort?.abort(); record = null; bound = false; onChange(state());
      await last?.catch(() => {}); await chain; await store.setMeta(project, KEY, null).catch(() => {}); // the project may already be gone
    },
    stop() { stopped = true; timers.clear(timer); abort?.abort(); },
    state,
    /** True while GitHub may lack this project's current state: nothing unsaved is recorded, or the page's full snapshot equals GitHub's digest. Never throws (unknown counts as unsaved). */
    async pending() {
      if (!record) return true; if (record.since === null) return false;
      try { const entry = (await host.github('status')).projects?.find(p => p.project === project); return entry?.digest !== (await buildSnapshot(await snapshot())).digest; } catch { return true; }
    },
    get queue() { return record; },
    get idle() { return chain; },
  };
}
