// SPDX-License-Identifier: AGPL-3.0-only
// SU-09: chat, comments and tracked changes for LAN and internet rooms. One append-only log per room, ordered by the coordinator
// (lan-host.mjs), followed by every member (lan-guest.mjs). State is a pure fold of the log, so replicas holding the same log hold the
// same chat, threads and change states. Items carry no document text of their own: an anchor is {path, v, from, to} on document
// version v and is moved to the current text with anchorNow() from the same shared document log. Memory only; nothing is stored.
//
// participant -> coordinator: {t:'review',k:'add',id,item} | {k:'sync',have,at}   (id = `${cid}.r${n}`, unique per author and item)
// coordinator -> participant: {k:'entry',entry} to everyone, {k:'page',reset,entries,done} answering a sync, {k:'refused',id,reason}
// A member keeps its own recent items until it sees them in the log, and resends the missing ones to a new coordinator after a
// handover or reconnect (the coordinator ignores an id it holds), so nothing a member wrote is lost with the old coordinator.
// RC-05: the shape of an item, whether an entry continues a log and the fold into chat/threads/changes are rules of latex-core (collab.rs);
// the logs themselves (state, ids, byte counts) stay here.
import { run } from './core.mjs';
export const LIMITS = Object.freeze({ ...run('collab.constants').review });
// Rust refuses with the same messages; a string the wasm boundary cannot carry (a lone surrogate) is a malformed item too.
const rule = (op, args) => { try { return run(op, args); } catch (error) { throw Error(/^(Malformed review item|Client id belongs to another participant)$/.test(error.message) ? error.message : 'Malformed review item'); } };
/** The item reduced to its known, bounded fields; throws on anything else. */
export const clean = item => rule('collab.review_clean', { item });
const size = v => JSON.stringify(v).length;

/** The shared state of an ordered log: {chat, comments (with replies), changes}. Dangling references are ignored, wherever they sit in the log. */
export const fold = entries => run('collab.review_fold', { entries });

/** An anchor's range on the current text: moved through the shared document log entries after its version. */
export function anchorNow({ v, from, to }, log) {
  for (const e of log) if (e.v > v) for (const c of e.ops) {
    if (c.i !== undefined) { if (c.p <= from) { from += c.i.length; to += c.i.length; } else if (c.p < to) to += c.i.length; }
    else { const move = at => at <= c.p ? at : Math.max(c.p, at - c.d.length); from = move(from); to = move(to); }
  }
  return { from, to };
}

/** Coordinator side: validates, orders and de-duplicates. `entries` seeds a successor with the log its replica followed. */
export class ReviewLog {
  entries = []; #ids = new Set(); #authors = new Map(); #bytes = 0;
  constructor(seed = []) { // the first bad entry ends the seed: the rest is resent by its authors
    const { entries, bytes } = run('collab.review_sanitize', { entries: Array.isArray(seed) ? seed.slice(0, LIMITS.entries) : [] });
    for (const e of entries) { this.#ids.add(e.id); this.#authors.set(e.id.split('.')[0], e.by); }
    this.entries = entries; this.#bytes = bytes;
  }
  /** The committed entry, or null when this id is already in the log. Throws on a malformed item or a client id of another participant; code 'full' at the limits. */
  add(by, id, item, at = Date.now()) {
    const r = rule('collab.review_admit', { by, id, item, at, seq: this.entries.length + 1, count: this.entries.length, bytes: this.#bytes, owner: this.#authors.get(String(id).split('.')[0]) ?? null, dup: this.#ids.has(id) });
    if (r.status === 'dup') return null;
    if (r.status === 'full') throw Object.assign(Error('The review log is full'), { code: 'full' });
    this.entries.push(r.entry); this.#ids.add(id); this.#bytes += r.size; this.#authors.set(id.split('.')[0], by);
    return r.entry;
  }
  /** Messages answering a sync: only the tail when `at` is the entry this log holds at `have`, else the whole log (reset). */
  pages(have, at) {
    const same = have === 0 || this.entries[have - 1]?.id === at, rest = same ? this.entries.slice(have) : this.entries, pages = [];
    let page = [], bytes = 0;
    for (const e of rest) { const s = size(e); if (page.length && bytes + s > LIMITS.page) { pages.push(page); page = []; bytes = 0; } page.push(e); bytes += s; }
    pages.push(page);
    return pages.map((entries, i) => ({ t: 'review', k: 'page', reset: !same, first: i === 0, entries, done: i === pages.length - 1 }));
  }
}

/** Member side: the coordinator's log, the member's own recent items and the resend after a rejoin. */
export class ReviewReplica {
  entries = []; #mine = []; #n = 0; #send = null; #seen = new Set();
  constructor({ cid, onChange = () => {}, onRefused = () => {} }) { Object.assign(this, { cid, onChange, onRefused }); }
  view() { return fold(this.entries); }
  /** Own items not yet in the log. */
  get pending() { return this.#mine.filter(m => !this.#seen.has(m.id)).map(m => m.id); }
  #tx(m) { const send = this.#send; if (send) Promise.resolve().then(() => send(m)).catch(() => {}); }
  /** A fresh or resumed connection: ask for what this member has not seen. */
  attach(send) { this.#send = send; this.#tx({ t: 'review', k: 'sync', have: this.entries.length, at: this.entries.at(-1)?.id ?? null }); }
  detach() { this.#send = null; }
  /** Queues one item (sent now, or after the next attach). Throws on a malformed item. Returns its id. */
  submit(item) {
    const id = `${this.cid}.r${++this.#n}`, entry = { id, item: clean(item) };
    this.#mine.push(entry); if (this.#mine.length > LIMITS.mine) this.#mine.shift();
    this.#tx({ t: 'review', k: 'add', id, item: entry.item });
    return id;
  }
  receive(m) {
    if (m.k === 'entry') {
      const e = m.entry;
      if (e?.seq <= this.entries.length) return;
      if (this.#take(e) === 'invalid') return this.attach(this.#send); // a gap: ask again
      this.onChange();
    } else if (m.k === 'page' && Array.isArray(m.entries)) {
      if (m.first && m.reset === true) { this.entries = []; this.#seen.clear(); }
      for (const e of m.entries) if (this.#take(e) === 'invalid' && e?.seq > this.entries.length) break;
      if (m.done) { for (const o of this.#mine) if (!this.#seen.has(o.id)) this.#tx({ t: 'review', k: 'add', id: o.id, item: o.item }); this.onChange(); } // resend what this log lacks
    } else if (m.k === 'refused' && typeof m.id === 'string') { this.#mine = this.#mine.filter(o => o.id !== m.id); this.onRefused(m.id, String(m.reason)); }
  }
  /** invalid: does not continue the log; malformed: ignored (a gap then triggers a new sync); else taken. */
  #take(e) {
    let r; try { r = run('collab.review_take', { entry: e, seq: this.entries.length + 1 }); } catch { return 'malformed'; }
    if (r.status === 'entry') { this.entries.push(r.entry); this.#seen.add(e.id); }
    return r.status;
  }
}

/**
 * A stored or downloaded copy of the public log, reduced to what a log may hold: the valid, in-order prefix within the same limits as a live
 * room (a bad or surplus entry ends it). Only the kinds above exist, so a private message can never be part of it.
 */
export const sanitize = entries => new ReviewLog(entries).entries;
