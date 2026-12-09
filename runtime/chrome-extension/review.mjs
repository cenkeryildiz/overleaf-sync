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
export const LIMITS = Object.freeze({ entries: 5000, bytes: 2 * 1024 * 1024, text: 8000, mine: 200, page: 100 * 1024 });
export const ID = /^[0-9a-f]{32}\.r\d{1,9}$/;
const bad = () => { throw Error('Malformed review item'); };
const str = (v, max, min = 0) => typeof v === 'string' && v.length >= min && v.length <= max && v.isWellFormed() ? v : bad();
const int = v => Number.isSafeInteger(v) && v >= 0 ? v : bad();
const ref = v => typeof v === 'string' && ID.test(v) ? v : bad();
const flag = v => typeof v === 'boolean' ? v : bad();
const anchor = i => { const a = { path: str(i.path, 1024, 1), v: int(i.v), from: int(i.from), to: int(i.to) }; return a.to >= a.from ? a : bad(); };
const SHAPES = {
  chat: i => ({ text: str(i.text, LIMITS.text, 1) }),
  comment: i => ({ ...anchor(i), text: str(i.text, LIMITS.text, 1) }),
  reply: i => ({ to: ref(i.to), text: str(i.text, LIMITS.text, 1) }),
  resolve: i => ({ to: ref(i.to), on: flag(i.on) }),
  remove: i => ({ to: ref(i.to) }),
  track: i => { const t = { ...anchor(i), old: str(i.old, LIMITS.text), text: str(i.text, LIMITS.text) }; return t.old || t.text ? t : bad(); },
  decide: i => ({ to: ref(i.to), accept: flag(i.accept) }),
};
/** The item reduced to its known, bounded fields; throws on anything else. */
export function clean(item) {
  if (!item || typeof item !== 'object' || !Object.hasOwn(SHAPES, item.k)) bad();
  return { k: item.k, ...SHAPES[item.k](item) };
}
const size = v => JSON.stringify(v).length;
const isEntry = (e, seq) => e && e.seq === seq && typeof e.by === 'string' && e.by.length <= 64 && Number.isFinite(e.at) && typeof e.id === 'string' && ID.test(e.id);

/** The shared state of an ordered log: {chat, comments (with replies), changes}. Dangling references are ignored, wherever they sit in the log. */
export function fold(entries) {
  const chat = [], comments = new Map(), changes = new Map(), view = e => { const { seq, k, ...rest } = e; return rest; };
  for (const e of entries) {
    if (e.k === 'chat') chat.push(view(e));
    else if (e.k === 'comment') comments.set(e.id, { ...view(e), resolved: false, replies: [] });
    else if (e.k === 'track') changes.set(e.id, { ...view(e), state: 'open' });
  }
  for (const e of entries) {
    const c = comments.get(e.to), t = changes.get(e.to);
    if (e.k === 'reply' && c) c.replies.push(view(e));
    else if (e.k === 'resolve' && c) c.resolved = e.on; // the last one wins
    else if (e.k === 'decide' && t?.state === 'open') Object.assign(t, { state: e.accept ? 'accepted' : 'rejected', decidedBy: e.by }); // the first one wins
    else if (e.k === 'remove') { // only the author withdraws a comment, a reply or a change that is still open
      if (c?.by === e.by) comments.delete(e.to); else if (t?.by === e.by && t.state === 'open') changes.delete(e.to);
      else for (const x of comments.values()) x.replies = x.replies.filter(r => r.id !== e.to || r.by !== e.by);
    }
  }
  return { chat, comments: [...comments.values()], changes: [...changes.values()] };
}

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
  constructor(seed = []) { for (const e of seed) { if (this.entries.length >= LIMITS.entries || this.#bytes + size(e) > LIMITS.bytes) break; try { this.#push({ seq: this.entries.length + 1, id: e.id, by: e.by, at: e.at, ...clean(e) }, true); } catch { break; } } } // the first bad entry ends the seed: the rest is resent by its authors
  #push(entry, seeded = false) {
    if (!isEntry(entry, this.entries.length + 1)) bad();
    if (seeded && this.#ids.has(entry.id)) bad();
    this.entries.push(entry); this.#ids.add(entry.id); this.#bytes += size(entry); this.#authors.set(entry.id.split('.')[0], entry.by);
    return entry;
  }
  /** The committed entry, or null when this id is already in the log. Throws on a malformed item or a client id of another participant; code 'full' at the limits. */
  add(by, id, item, at = Date.now()) {
    if (typeof id !== 'string' || !ID.test(id)) bad();
    if (this.#ids.has(id)) return null;
    const owner = this.#authors.get(id.split('.')[0]), entry = { seq: this.entries.length + 1, id, by, at, ...clean(item) };
    if (owner !== undefined && owner !== by) throw Error('Client id belongs to another participant');
    if (this.entries.length >= LIMITS.entries || this.#bytes + size(entry) > LIMITS.bytes) throw Object.assign(Error('The review log is full'), { code: 'full' });
    return this.#push(entry);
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
      if (!isEntry(e, this.entries.length + 1)) return this.attach(this.#send); // a gap: ask again
      this.#take(e); this.onChange();
    } else if (m.k === 'page' && Array.isArray(m.entries)) {
      if (m.first && m.reset === true) { this.entries = []; this.#seen.clear(); }
      for (const e of m.entries) if (isEntry(e, this.entries.length + 1)) this.#take(e); else if (e?.seq > this.entries.length) break;
      if (m.done) { for (const o of this.#mine) if (!this.#seen.has(o.id)) this.#tx({ t: 'review', k: 'add', id: o.id, item: o.item }); this.onChange(); } // resend what this log lacks
    } else if (m.k === 'refused' && typeof m.id === 'string') { this.#mine = this.#mine.filter(o => o.id !== m.id); this.onRefused(m.id, String(m.reason)); }
  }
  #take(e) {
    try { this.entries.push({ ...clean(e), seq: e.seq, id: e.id, by: e.by, at: e.at }); this.#seen.add(e.id); } catch { /* a malformed entry from the coordinator is ignored; a gap then triggers a new sync */ }
  }
}

/**
 * A stored or downloaded copy of the public log, reduced to what a log may hold: the valid, in-order prefix within the same limits as a live
 * room (a bad or surplus entry ends it). Only the kinds above exist, so a private message can never be part of it.
 */
export const sanitize = entries => Array.isArray(entries) ? new ReviewLog(entries).entries : [];
