// SPDX-License-Identifier: AGPL-3.0-only
// S2-05 rejoin and pending-edit reconciliation over lan-room.mjs. Pure state machines: no sockets, no storage.
// The text OT is injected as `ot = { apply(text, ops) -> text, transformX(clientOps, serverOps) -> [clientOps', serverOps'] }`
// (server wins ties). Production wiring supplies the editor's own sharejs-text-ot; this repo contains no importable transform.
//
// Protocol (participant -> owner use the existing 'update'/'snapshot' types; owner -> participant types are unrestricted):
//   {t:'update',k:'op',cid,n,base,src,ops}   src: who wrote it (authorship.mjs), required; one op at a time; id = cid.n; the owner transforms it against the log after `base`
//   {t:'update',k:'sync',cid,base}       rejoin: owner replies {t:'sync',entries,done,head} with every log entry after `base`
//   {t:'snapshot'}                       owner replies {t:'snapshot',v,text}; adopting one is always an explicit step
//   owner: {t:'ack',id,v,len} | {t:'remote',v,id,by,ops,len} | {t:'refused',reason,id?} (a refused sync adds hi: the sender's last applied n)
// A rejoining participant replays the missed entries exactly like live ones (own entries acknowledge its pending head, others
// transform its pending ops), then resumes sending, so no owner-side chain transform is needed and a replayed id never applies twice.
// RC-05: which op, rejoin, catch-up or log entry is acceptable and what state follows are rules of latex-core (collab.rs); the logs, text and OT stay here.
import { run } from './core.mjs';
import { validSource, validKey, applyOps, checked, whole } from './authorship.mjs';
export const LIMITS = Object.freeze({ ...run('collab.constants').sync });
const CID = /^[0-9a-f]{32}$/;
const size = value => JSON.stringify(value).length;
const isInt = n => Number.isSafeInteger(n) && n >= 0;
const noop = () => {};

export class OwnerSync {
  #log = []; #head = null; #bytes = 0; #index = new Map(); #clients = new Map(); #owner = 0; #ops = false; #seeded = false; // #ops: an op of this coordinator's own epoch was committed
  constructor({ room, ot, text = '', version = 0, limits = {}, log = [], headId = null, spans = null }) {
    Object.assign(this, { room, ot, text, version, limits: { ...LIMITS, ...limits } });
    this.spans = checked(spans, text.length) ?? whole(text.length, spans === null ? 'b' : 'u');
    this.#head = headId; // id of the entry at `version` when the seed carries no log (a room reopened from a saved copy)
    // Stage 4 handover: a successor coordinator continues the previous coordinator's numbering and log (p2p-replica.mjs).
    // Seeded ids acknowledge a resubmission without applying it again; their original submission is unknown, so it is not compared.
    for (const e of log) {
      if (!isInt(e?.v) || typeof e.id !== 'string' || !Array.isArray(e.ops)) throw Error('Malformed seed');
      const entry = { v: e.v, id: e.id, by: String(e.by ?? ''), src: validKey(e.src) ? e.src : 'u', ops: e.ops, len: e.len };
      this.#log.push(entry); this.#bytes += size(entry); this.#index.set(e.id, { v: e.v, len: e.len, submitted: null });
      const [cid, n] = e.id.split('.'); const c = this.#clients.get(cid);
      if (CID.test(cid) && isInt(Number(n))) { if (!c) this.#clients.set(cid, { name: entry.by, hi: Number(n) }); else c.hi = Math.max(c.hi, Number(n)); }
    }
    if (log.length && log.at(-1).v !== version) throw Error('Seed log does not end at the seeded version');
    this.#seeded = version > 0; // a successor or reopened room: clients absent from the seed may have ids older than its log
  }
  /** Version and text of this document, the log tail after `base` (or null when it no longer covers it) and the client high marks. */
  state() { return { text: this.text, version: this.version, log: this.log, spans: this.spans }; }
  get log() { return this.#log.map(e => ({ ...e })); }
  /** Id of the entry at the current version (null for an unedited document): identifies this history, not just its length. */
  get headId() { return this.#log.at(-1)?.id ?? this.#head; }
  /** The owner's own edits enter the same ordered log; `ops` apply to the current `this.text` (the editor mirrors the result). */
  localEdit(ops, src = 'd') { this.#ops = true; return this.#commit(`owner.${++this.#owner}`, 'Owner', ops, null, `[${this.version},${JSON.stringify(ops)},${src}]`, src); }
  /** Pass as OwnerRoom's onMessage. Throwing drops the peer: only malformed, replayed or tampered input throws. */
  handle(peer, message, name) {
    if (message.t === 'snapshot') return this.#snapshot(peer);
    if (message.t !== 'update') return;
    if (message.k === 'sync') return this.#sync(peer, name, message);
    if (message.k === 'op') return this.#op(peer, name, message);
    if (message.k === 'fill') return this.#fill(peer, name, message);
    throw Error('Unknown update kind');
  }
  #send(peer, message) { this.room.sendTo(peer, message).catch(noop); }
  #refuse(peer, reason, id) { this.#send(peer, { t: 'refused', reason, ...(id ? { id } : {}) }); }
  #first() { return this.#log[0]?.v ?? this.version + 1; }
  #commit(id, by, ops, except, submitted, src) {
    const text = this.ot.apply(this.text, ops);
    this.text = text; this.version++; this.spans = applyOps(this.spans, ops, src);
    const entry = { v: this.version, id, by, src, ops, len: text.length };
    this.#log.push(entry); this.#bytes += size(entry); this.#index.set(id, { v: entry.v, len: entry.len, submitted });
    while (this.#log.length > this.limits.logEntries || this.#bytes > this.limits.logBytes) {
      const old = this.#log.shift(); this.#bytes -= size(old); this.#index.delete(old.id);
    }
    this.room.broadcast({ t: 'remote', ...entry }, except).catch(noop);
    return entry;
  }
  #op(peer, name, m) {
    const { cid, n, base, ops, src } = m, id = `${cid}.${n}`, array = Array.isArray(ops), seen = this.#index.get(id), submitted = `[${base},${JSON.stringify(ops)},${src}]`;
    const d = run('collab.sync_op', { n, base, ops: array, opBytes: array ? size(ops) : 0, opLimit: this.limits.opBytes, srcOk: validSource(src), cid, name, client: this.#clients.get(cid) ?? null,
      seeded: this.#seeded, seen: seen ? { same: seen.submitted === null || seen.submitted === submitted } : null, version: this.version, first: this.#first() });
    if (d.bind) this.#clients.set(cid, { name, hi: 0, unknown: this.#seeded });
    if (d.then === 'throw') throw Error(d.message);
    if (d.then === 'refuse') return this.#refuse(peer, d.reason, id); // update_extension: never recorded as typed directly; or the log cannot cover `base`
    if (d.then === 'ack') return this.#send(peer, { t: 'ack', id, v: seen.v, len: seen.len }); // the same op again: acknowledge, never apply twice
    const client = this.#clients.get(cid), since = this.#log.slice(d.from);
    client.unknown = false;
    let cur = ops;
    try { for (const entry of since) cur = this.ot.transformX(cur, entry.ops)[0]; this.ot.apply(this.text, cur); }
    catch { return this.#refuse(peer, 'invalid_op', id); }
    client.hi = n; this.#ops = true;
    const entry = this.#commit(id, name, cur, peer, submitted, src);
    this.#send(peer, { t: 'ack', id, v: entry.v, len: entry.len, src, ops: cur }); // ops: the applied form, so every replica can follow the log
  }
  #sync(peer, name, m) {
    const known = Number.isSafeInteger(m.base) && m.base > 0 && typeof m.at === 'string';
    // Stage 4: `at` names the entry the sender holds at `base`; another entry there means separately edited histories (a fork).
    const ours = known ? (m.base === this.version ? this.headId : this.#log[m.base - (this.#log[0]?.v ?? 1)]?.id) ?? null : null;
    const d = run('collab.sync_resume', { base: m.base, cid: m.cid, name, client: this.#clients.get(m.cid) ?? null, seeded: this.#seeded, version: this.version, first: this.#first(), at: known ? m.at : null, ours });
    if (d.bind) this.#clients.set(m.cid, { name, hi: 0, unknown: this.#seeded });
    if (d.then === 'throw') throw Error(d.message);
    // hi: this client's last applied op number, so a participant the log no longer covers knows whether its in-flight edit landed
    if (d.then === 'refuse') return this.#send(peer, { t: 'refused', reason: d.reason, hi: this.#clients.get(m.cid).hi });
    const entries = this.#log.slice(d.from); // own entries keep their ops too: replicas (p2p-replica.mjs) follow the whole log
    let page = [], bytes = 0;
    for (const entry of entries) {
      const s = size(entry);
      if (page.length && bytes + s > this.limits.pageBytes) { this.#send(peer, { t: 'sync', entries: page, done: false, head: this.version }); page = []; bytes = 0; }
      page.push(entry); bytes += s;
    }
    this.#send(peer, { t: 'sync', entries: page, done: true, head: this.version });
  }
  /**
   * Stage 4 handover catch-up: a member that saw entries of the previous coordinator's log beyond this successor's version sends
   * them verbatim. Accepted only while `this.open` allows (the successor has committed nothing of its own epoch yet) and only
   * contiguous from the current version; anything else is refused and the sender reconciles explicitly.
   */
  #fill(peer, name, m) {
    const array = Array.isArray(m.entries), scope = !array || this.#ops ? false : this.fillable?.(peer, name); // true/'all': any entries; 'own': only the sender's own (SU-04)
    const open = run('collab.sync_fill_open', { array, count: array ? m.entries.length : 0, bytes: array ? size(m.entries) : 0, maxEntries: this.limits.logEntries, maxBytes: this.limits.logBytes, ops: this.#ops, scope: scope ?? false });
    if (!open.open) return this.#refuse(peer, 'fill_closed');
    let text = this.text, skip = 0;
    while (skip < m.entries.length && this.#index.get(m.entries[skip]?.id)?.v === m.entries[skip].v && m.entries[skip].v <= this.version) skip++; // already filled by another member
    const entries = m.entries.slice(skip);
    try {
      const heads = entries.map(e => ({ v: e?.v, id: e?.id, by: e?.by, srcOk: validKey(e?.src), ops: Array.isArray(e?.ops), bound: this.#clients.get(String(e?.id).split('.')[0])?.name ?? null }));
      if (!run('collab.sync_fill_check', { version: this.version, own: open.own, name, entries: heads })) throw Error(); // contiguous, valid source, and authorship cannot be forged
      for (const e of entries) text = this.ot.apply(text, e.ops);
    } catch { return this.#refuse(peer, 'fill_mismatch'); }
    for (const e of entries) if (!this.#index.has(e.id)) {
      const [cid, n] = e.id.split('.'), c = this.#clients.get(cid);
      if (CID.test(cid) && isInt(Number(n))) { if (!c) this.#clients.set(cid, { name: String(e.by ?? ''), hi: Number(n) }); else c.hi = Math.max(c.hi, Number(n)); }
      this.#commit(e.id, String(e.by ?? ''), e.ops, null, null, e.src);
    }
    this.#send(peer, { t: 'filled', v: this.version });
  }
  #snapshot(peer) {
    if (this.text.length > this.limits.snapshotBytes / 2 || size(this.text) > this.limits.snapshotBytes) return this.#refuse(peer, 'too_large'); // whole-project transfer is a separate path
    this.#send(peer, { t: 'snapshot', v: this.version, text: this.text });
  }
}

const randomCid = () => Array.from(globalThis.crypto.getRandomValues(new Uint8Array(16)), b => b.toString(16).padStart(2, '0')).join('');

/**
 * States: awaiting_snapshot -> live <-> syncing; locked (host lost, pending kept in memory); needs_snapshot (log cannot cover us);
 * diverged (an invariant failed). Only `live` accepts edits. Nothing is ever persisted here.
 */
export class ParticipantSync {
  #send = null; #inflight = false; #pending = []; #n = 0; #offered = null;
  constructor({ ot, send = null, cid = randomCid(), limits = {}, onState = noop, onRemote = noop }) {
    Object.assign(this, { ot, cid, limits: { ...LIMITS, ...limits }, onState, onRemote, text: null, version: 0, state: 'awaiting_snapshot', reason: '' });
    this.#send = send;
  }
  get pending() { return this.#pending.map(({ id, ops }) => ({ id, ops })); }
  get offered() { return this.#offered ? { v: this.#offered.v } : null; }
  #set(state, reason = '') { this.state = state; this.reason = reason; this.onState(state, reason); }
  #transmit(message) { Promise.resolve().then(() => this.#send(message)).catch(() => this.hostLost()); }
  /** Begin on a fresh or re-established session: first join asks for a snapshot, a rejoin replays the missed entries. */
  attach(send) {
    this.#send = send; this.#inflight = false;
    const next = run('collab.sync_attach', { hasText: this.text !== null, state: this.state });
    if (next.send === 'snapshot') this.#transmit({ t: 'snapshot' });
    else if (next.send === 'sync') { this.#set(next.state); this.#transmit({ t: 'update', k: 'sync', cid: this.cid, base: this.version }); }
  }
  /** Host or connection lost: editing locks, pending edits stay in memory for explicit reconciliation. */
  hostLost() { this.#send = null; this.#inflight = false; const next = run('collab.sync_lost', { state: this.state }); if (next.state) this.#set(next.state, 'The host is unreachable'); }
  requestSnapshot() { if (this.#send) this.#transmit({ t: 'snapshot' }); }
  edit(ops, src = 'd') {
    const bytes = this.state === 'live' ? size(ops) : 0;
    run('collab.sync_edit', { state: this.state, isArray: Array.isArray(ops), bytes, opLimit: this.limits.opBytes, pendingOps: this.#pending.length, pendingBytes: this.#pending.reduce((n, p) => n + p.bytes, 0), maxPending: this.limits.pendingOps, maxPendingBytes: this.limits.pendingBytes });
    const text = this.ot.apply(this.text, ops); // throws on an invalid op before anything is queued
    this.text = text; const id = `${this.cid}.${++this.#n}`;
    this.#pending.push({ id, n: this.#n, src, ops, bytes }); this.#flush();
    return id;
  }
  #flush() {
    const head = this.#pending[0];
    if (this.state !== 'live' || this.#inflight || !head || !this.#send) return;
    this.#inflight = true;
    this.#transmit({ t: 'update', k: 'op', cid: this.cid, n: head.n, base: this.version, src: head.src, ops: head.ops });
  }
  #diverge(reason) { this.#inflight = false; this.#set('diverged', reason); }
  /** One owner log entry, in order: own = acknowledgement of the pending head, other = remote edit transformed past the pending ops. */
  #entry(e) {
    const kind = run('collab.log_classify', { v: e?.v, id: e?.id, known: this.version, cid: this.cid, hasOps: Array.isArray(e?.ops), pendingHead: this.#pending[0]?.id ?? null });
    if (kind === 'malformed') return this.#diverge('Malformed entry');
    if (kind === 'old') return;
    if (kind === 'gap') { if (this.state === 'live') { this.#set('syncing'); this.#transmit({ t: 'update', k: 'sync', cid: this.cid, base: this.version }); } return; }
    if (kind === 'own' || kind === 'unpending') {
      if (kind === 'unpending') return this.#diverge('Acknowledged an edit that is not pending');
      this.#pending.shift(); this.#inflight = false;
    } else {
      if (kind === 'noops') return this.#diverge('Malformed remote edit');
      let remote = e.ops;
      try {
        for (const p of this.#pending) [p.ops, remote] = this.ot.transformX(p.ops, remote);
        this.text = this.ot.apply(this.text, remote);
      } catch { return this.#diverge('A remote edit does not fit this copy'); }
      this.onRemote(remote);
    }
    this.version = e.v;
    if (run('collab.log_length', { pending: this.#pending.length, len: e.len, textLen: this.text.length })) return this.#diverge('Copy length differs from the owner');
  }
  receive(m) {
    if (!m || typeof m !== 'object') return;
    if (m.t === 'remote' || m.t === 'ack') { if (this.text !== null && this.state !== 'diverged' && this.state !== 'needs_snapshot') { this.#entry(m); this.#flush(); } }
    else if (m.t === 'sync') {
      if (this.state !== 'syncing') return;
      for (const e of Array.isArray(m.entries) ? m.entries : []) { this.#entry(e); if (this.state !== 'syncing') return; }
      if (m.done) { this.#set('live'); this.#flush(); }
    } else if (m.t === 'snapshot') this.#snapshot(m);
    else if (m.t === 'refused') {
      const next = run('collab.sync_refused', { reason: String(m.reason) });
      if (next.state === 'needs_snapshot') { this.#inflight = false; this.#set('needs_snapshot', m.reason); }
      else this.#diverge(next.reason);
    }
  }
  #snapshot(m) {
    const next = run('collab.sync_snapshot', { v: m.v, textOk: typeof m.text === 'string', noText: this.text === null, pending: this.#pending.length });
    if (next === 'ignore') return;
    if (next === 'adopt') { this.text = m.text; this.version = m.v; this.#inflight = false; this.#set('live'); return; } // first join: nothing to lose
    this.#offered = { v: m.v, text: m.text }; this.onState('snapshot_offered', '');
  }
  /** Explicit adoption of an offered snapshot. Never automatic: it replaces this copy, so unsent edits must be handed back. */
  acceptSnapshot({ discardPending = false } = {}) {
    const offer = this.#offered;
    run('collab.sync_accept', { offered: !!offer, offerV: offer?.v, version: this.version, state: this.state, pending: this.#pending.length, discard: discardPending });
    const discarded = this.#pending.splice(0).map(({ id, ops }) => ({ id, ops }));
    this.text = offer.text; this.version = offer.v; this.#offered = null; this.#inflight = false;
    this.#set(this.#send ? 'live' : 'locked');
    return { discarded };
  }
}
