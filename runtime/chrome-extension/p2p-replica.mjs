// SPDX-License-Identifier: AGPL-3.0-only
// Stage 4 P2P-HANDOVER-01: every member follows the coordinator's log for every shared text file (not only the open ones), so
// whoever coordinates next starts from the same numbering, text and recent log (lan-host.mjs `seed`). Fed by joinSession's
// onTap; it only reads messages and sends its own 'join' requests and handover catch-up ('fill'). Memory only.
import { ot } from './lan-ot.mjs';
import { validKey, applyOps, checked, whole } from './authorship.mjs';
// RC-05: whether an entry continues a document, how a tree change moves documents and what a handover catch-up must send are rules of latex-core (collab.rs).
import { run } from './core.mjs';
export const LIMITS = Object.freeze({ ...run('collab.constants').replica }); // settle: how long a refused fill waits for the entries' authors to fill them
const isInt = n => Number.isSafeInteger(n) && n >= 0, size = v => JSON.stringify(v).length;

export class Replica {
  docs = new Map(); // path -> { text, v, at, spans, log: [{v,id,by,src,ops,len}], bytes }
  #session = null; #waits = new Map();
  constructor({ name, limits = {} }) { Object.assign(this, { name, limits: { ...LIMITS, ...limits } }); }
  /** Ask the coordinator on `session` for every shared text file; their replies (re)start the documents. */
  track(session, paths) {
    this.#session = session;
    for (const path of [...paths].slice(0, this.limits.docs)) session.send({ t: 'update', k: 'join', path, ref: 'replica' }).catch(() => {});
  }
  /** One coordinator message (onTap). Anything that does not continue a document exactly makes it ask for that document again. */
  tap(m, session) {
    if (!m || typeof m.path !== 'string' && m.t !== 'fs') return;
    if (m.t === 'doc') return this.#doc(m, session);
    if (m.t === 'remote' || (m.t === 'ack' && Array.isArray(m.ops))) return this.#entry(m.path, { v: m.v, id: m.id, by: m.t === 'ack' ? this.name : m.by, src: m.src, ops: m.ops, len: m.len }, session);
    if (m.t === 'sync' && Array.isArray(m.entries)) { for (const e of m.entries) if (Array.isArray(e?.ops)) this.#entry(m.path, e, session); return; }
    if (m.t === 'filled' || (m.t === 'refused' && String(m.reason).startsWith('fill'))) { this.#waits.get(`fill\0${m.path}`)?.(m); return; }
    if (m.t === 'fs' && m.k === 'change' && m.op && typeof m.op === 'object') this.#tree(m.op, session);
  }
  #doc(m, session) {
    if (typeof m.text !== 'string' || !isInt(m.v)) return;
    const d = this.docs.get(m.path), at = typeof m.at === 'string' ? m.at : null;
    this.#waits.get(`doc\0${m.path}`)?.({ v: m.v, at, text: m.text });
    if (session !== this.#session) return;
    if (d && d.v === m.v && d.at === at && d.text === m.text) return; // the same history: keep the log
    if (this.docs.size >= this.limits.docs && !d) return;
    this.docs.set(m.path, { text: m.text, v: m.v, at, base: at, spans: checked(m.spans, m.text.length) ?? whole(m.text.length), log: [], bytes: 0 }); // base: the id at the version before the log
  }
  #entry(path, e, session) {
    if (session !== this.#session) return;
    const d = this.docs.get(path), kind = d ? run('collab.log_classify', { v: e?.v, id: e?.id, known: d.v }) : 'malformed';
    if (kind === 'malformed' || kind === 'old') return;
    try {
      if (kind === 'gap' || !validKey(e.src)) throw Error('gap');
      const text = ot.apply(d.text, e.ops), entry = { v: e.v, id: e.id, by: String(e.by ?? ''), src: e.src, ops: e.ops, len: text.length };
      Object.assign(d, { text, v: e.v, at: e.id, spans: applyOps(d.spans, e.ops, e.src) }); d.log.push(entry); d.bytes += size(entry);
      while (d.log.length > this.limits.entries || d.bytes > this.limits.bytes) { const old = d.log.shift(); d.bytes -= size(old); d.base = old.id; }
    } catch { this.docs.delete(path); session.send({ t: 'update', k: 'join', path, ref: 'replica' }).catch(() => {}); }
  }
  #tree(op, session) {
    const r = run('collab.replica_tree', { op: { kind: op.kind, from: op.from, to: op.to, path: op.path, doc: !!op.doc }, docs: [...this.docs.keys()] }), held = new Map(this.docs);
    for (const [from, to] of r.relocate) { this.docs.delete(from); this.docs.set(to, held.get(from)); }
    for (const path of r.remove) this.docs.delete(path);
    if (r.join !== null) session.send({ t: 'update', k: 'join', path: r.join, ref: 'replica' }).catch(() => {});
  }
  #wait(key) {
    return new Promise(resolve => { const clock = setTimeout(() => { this.#waits.delete(key); resolve(null); }, this.limits.wait); this.#waits.set(key, value => { clearTimeout(clock); this.#waits.delete(key); resolve(value); }); });
  }
  /** What a successor coordinator starts from: per document text, version, log tail and the id of its last entry. */
  seed() { return Object.fromEntries([...this.docs].map(([path, d]) => [path, { text: d.text, version: d.v, log: d.log.map(e => ({ ...e })), headId: d.at, spans: d.spans }])); }
  heads() { return Object.fromEntries([...this.docs].map(([path, d]) => [path, { v: d.v, at: d.at }])); }

  /**
   * Handover catch-up, before joinSession resumes on a new coordinator (its beforeAdopt hook): for every document where this
   * member holds confirmed entries the coordinator lacks, and the coordinator's head is one of ours, send them ('fill').
   * Returns { filled, refused, diverged } paths, and `forked`: [{path, text}] this member's text of each diverged document. The coordinator accepts fills only while it has committed nothing of its own.
   */
  async catchUp(session, afterFills = async () => {}) {
    const out = { filled: [], refused: [], diverged: [], forked: [] }, waiting = [];
    const ask = async path => { const reply = this.#wait(`doc\0${path}`); await session.send({ t: 'update', k: 'join', path, ref: 'replica' }).catch(() => {}); return reply; };
    await Promise.all([...this.docs].map(async ([path, d]) => {
      const theirs = await ask(path);
      if (!theirs) return;
      const plan = run('collab.replica_plan', { theirs: { v: theirs.v, at: theirs.at }, v: d.v, first: d.log[0]?.v ?? null, base: d.base ?? null, ids: d.log.map(e => e.id) });
      if (plan.action === 'skip') return;
      if (plan.action === 'refused') { out.refused.push(path); return; } // our log no longer reaches back to their head
      if (plan.action === 'diverged') { out.diverged.push(path); out.forked.push({ path, text: d.text }); return; } // their head is not an entry of ours: a fork; our text is kept for the merge card (S4-06)
      const i = plan.from; // index of our entry right after their head
      const filled = this.#wait(`fill\0${path}`);
      await session.send({ t: 'update', k: 'fill', path, entries: d.log.slice(i) }).catch(() => {});
      if ((await filled)?.t === 'filled') { out.filled.push(path); return; }
      waiting.push([path, d]);
    }));
    await afterFills();
    // Members may fill only their own entries: the author may need to resume to resend an unacknowledged edit.
    await Promise.all(waiting.map(async ([path, d]) => {
      for (const end = Date.now() + this.limits.settle; Date.now() < end;) {
        await new Promise(resolve => setTimeout(resolve, 100));
        const now = await ask(path); if (now && now.v >= d.v) { out.filled.push(path); return; }
      }
      out.refused.push(path);
    }));
    this.#session = session;
    return out;
  }
}
