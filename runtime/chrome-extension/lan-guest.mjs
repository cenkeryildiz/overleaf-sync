// SPDX-License-Identifier: AGPL-3.0-only
// Participant side of "Share on this network": WebSocket + sealed room session (lan-session-store.mjs) + the document and
// cursor requests that lan-host.mjs serves. Everything stays in memory; ending the session wipes the project store.
// A lost connection wipes it too: a rejoin transfers the project again, so only unacknowledged edits outlive the loss.
import { connectStore } from './lan-session-store.mjs';
import { parseJoinLink, validUsername } from './lan-room.mjs';
import { p2pSocket, OPEN_TIMEOUT } from './p2p-transport.mjs';
import { CONNECT, FIND } from './p2p-signal.mjs';
import { GrantGate, saveStandaloneCopy, exportCopy, copyResources } from './lan-grants.mjs';
import { apply, invert, diff } from './lan-ot.mjs';
import { ProjectTree, SnapshotReceiver, streamFiles, rekey, within, pathKey, encode } from './lan-transfer.mjs';
import { keepName } from './p2p-reconcile.mjs';
import { ReviewReplica } from './review.mjs';
import { run } from './core.mjs'; // RC-05: whether a log entry continues this copy, and the shape of tree and presence messages (collab.rs)
const quietly = (op, args) => { try { return run(op, args); } catch { return null; } }; // a message the wasm boundary cannot carry is ignored, as a malformed one is

const randomHex = bytes => Array.from(globalThis.crypto.getRandomValues(new Uint8Array(bytes)), b => b.toString(16).padStart(2, '0')).join('');
const TIMEOUT = 15000, HOLD = 5000, VIEW_NOTE = 'You can view this project. The owner can let you edit.';
/** Bounded automatic rejoin after a lost connection (about 30 s in all); then the participant rejoins or leaves explicitly. */
export const RETRIES = Object.freeze([1000, 2000, 4000, 8000, 15000]);
const macrotask = () => new Promise(resolve => setTimeout(resolve, 0));
/**
 * SU-08 resume (internet rooms only, which keep their memory copy on loss): verified parts of an interrupted join stay in memory
 * for PARK_MS, one room at a time, so the next join of that room asks only for the rest. Never stored; zeroed when replaced or expired.
 */
export const PARK_MS = 5 * 60_000;
let parked = null; // { roomId, views, clock }
const unpark = keep => { if (!parked || parked.views === keep) return; clearTimeout(parked.clock); for (const v of parked.views) v.fill(0); parked = null; };
const park = (roomId, views) => { unpark(views); const clock = setTimeout(() => unpark(), PARK_MS); clock.unref?.(); parked = { roomId, views, clock }; };

/**
 * Opens the socket, joins with the passcode and username, receives the verified project. Resolves with the controller
 * the native adapter uses: join(path) -> {text, v}, edit(path, {op, v}) -> version, fs(op) -> onFs result, cursor(c), leave(),
 * plus `store`, `docs`, `folders`, `gate`.
 * Handlers: onRemote(path, {op, v, by}), onCursor({name, path, row, column}), onEnd(reason), onGrant(grant), onPresence(names),
 * onLost(reason, {retrying}), onResumed(conflicts), onFs(op) for every file-tree change the owner accepted (already applied to
 * `store`; put ops carry `bytes`); its result answers our own fs().
 *
 * S2-05 host loss: editing locks (onLost), unacknowledged edits stay in this closure only, and a rejoin to the same room
 * (resume token from the last welcome) replays the owner's log after the last known version: own entries acknowledge the
 * pending edit with its original id (cid.n), so an edit applied before the loss never applies twice; unsent edits are then
 * resent with their ids and the owner transforms them. A new room or a log that no longer covers us is reported in
 * onResumed(conflicts); `reconcile` below settles those explicitly. Revoke, stop and leave end everything.
 */
export async function joinSession({ link, passcode, username, onRemote = () => {}, onCursor = () => {}, onEnd = () => {}, onGrant = () => {}, onPresence = () => {}, onFs = () => {},
  onLost = () => {}, onResumed = () => {}, onGroup = () => {}, onEntry = () => {}, retries = RETRIES, WebSocketImpl = globalThis.WebSocket, P2PSocketImpl = null, identity = null, onTap = () => {}, beforeAdopt = async () => {}, keepOnLoss = false, onReview = () => {}, onReviewRefused = () => {}, onDm = () => {} }) {
  // Stage 4 (p2p-room.mjs): identity signs each join; onTap(message, session) sees every owner message first; beforeAdopt(session, first)
  // runs once a new connection holds the project and before it is used (epoch check, handover catch-up); throwing refuses it.
  let target = parseJoinLink(link), current = link, code = passcode; // the passcode stays in this closure for the bounded rejoin; never logged or stored
  const name = validUsername(username), cid = randomHex(16), waiting = new Map(), cursors = new Map(), files = new Map(), byKey = new Map(), counters = new Map();
  let conn = null, state = 'joining', token = null, timer = null, syncs = 0, conflicts = [], viewOnly = false; // viewOnly mirrors a 'view' grant so a viewer's edit never leaves this computer; the owner refuses it as well
  const review = new ReviewReplica({ cid, onChange: () => onReview(review.view()), onRefused: onReviewRefused }); // SU-09: chat, comments, tracked changes (review.mjs)
  const reviewSend = c => m => c.session.send(m);
  const settle = (key, ok, value) => { const w = waiting.get(key); if (w) { waiting.delete(key); ok ? w.resolve(value) : w.reject(value instanceof Error ? value : Error(String(value))); } };
  const failAll = reason => { for (const key of [...waiting.keys()]) settle(key, false, Error(reason)); };
  const wait = key => new Promise((resolve, reject) => {
    const clock = setTimeout(() => settle(key, false, Error('The owner did not answer')), TIMEOUT);
    waiting.set(key, { resolve: value => { clearTimeout(clock); resolve(value); }, reject: error => { clearTimeout(clock); reject(error); } });
  });
  // ---- outstanding edits: o = {path, n, id, key, base, ops, resolve, reject}; one list per file, in submission order
  const ready = f => conn && !conn.dead && !f.hold && !f.stale && !f.syncing; // per file: a released file sends while others still catch up
  const transmit = o => conn.session.send({ t: 'update', k: 'op', path: o.path, cid, n: o.n, base: o.base, src: o.src, ops: o.ops, ref: o.key }).catch(() => {}); // a lost send is resent on rejoin
  const finish = (o, value, error) => {
    byKey.delete(o.key); const f = files.get(o.path); if (f) f.out = f.out.filter(x => x !== o);
    if (error) { if (counters.get(o.path) === o.n) counters.set(o.path, o.n - 1); o.reject(error); } else o.resolve(value); // the owner did not consume a refused op id
  };
  const name_ = (o, n) => { byKey.delete(o.key); Object.assign(o, { n, id: `${cid}.${n}`, key: `${o.path}\0${cid}.${n}` }); byKey.set(o.key, o); };
  // ---- the owner's log for one file, in order: own entries acknowledge, others go to the editor
  const step = (path, f, e) => {
    f.known = e.v; f.at = e.id;
    if (Array.isArray(e.ops)) onEntry(path, { v: e.v, id: e.id, by: e.by, src: e.src, ops: e.ops, own: e.id.startsWith(cid + '.') });
    if (e.id.startsWith(cid + '.')) { const o = byKey.get(`${path}\0${e.id}`); if (o) finish(o, e.v - 1 - f.off); return true; }
    onRemote(path, { op: e.ops, v: e.v - 1 - f.off, by: e.by }); return false;
  };
  const entry = (path, e) => {
    const f = files.get(path);
    if (!f || f.stale) return;
    const kind = run('collab.log_classify', { v: e.v, id: e.id, known: f.known });
    if (kind === 'malformed' || kind === 'old') return;
    if (f.hold) { if (f.hold.length < HOLD) f.hold.push(e); else f.overflow = true; return; }
    if (kind === 'gap') { f.hold = [e]; sync(path); return; } // a gap: catch up from the log
    step(path, f, e);
  };
  const release = (path, f) => { const held = f.hold ?? []; f.hold = null; for (const e of held) entry(path, e); for (const o of f.out) transmit(o); };
  const resumed = () => { if (--syncs > 0) return; syncs = 0; state = 'live'; onResumed(conflicts.splice(0)); };
  // fork: the owner's history lacks ours ('diverged', 'unknown_base'): our copy holds edits made in the old room that the owner's text may not have
  const conflict = (path, hi, reason) => { const f = files.get(path); Object.assign(f, { syncing: false, stale: true, hold: null, hi: Number.isSafeInteger(hi) ? hi : undefined, fork: reason === 'diverged' || reason === 'unknown_base' ? reason : undefined }); conflicts.push(path); resumed(); };
  function sync(path) {
    const f = files.get(path); f.syncing = true; f.hold ??= []; f.replay = Promise.resolve(); syncs++;
    conn.session.send({ t: 'update', k: 'sync', path, cid, base: f.known, ...(f.at ? { at: f.at } : {}) }).catch(() => {});
  }
  function page(m) {
    const f = files.get(m.path);
    if (!f?.syncing || !Array.isArray(m.entries)) return;
    f.replay = f.replay.then(async () => {
      for (const e of m.entries) {
        if (!f.syncing) return;
        const kind = run('collab.log_classify', { v: e?.v, id: e?.id, known: f.known, cid, hasOps: Array.isArray(e?.ops), strict: true });
        if (kind === 'malformed' || kind === 'noops' || kind === 'gap') return conflict(m.path);
        if (kind === 'old') continue;
        if (step(m.path, f, e)) await macrotask(); // the editor takes the acknowledgement before the next remote edit
      }
      if (m.done && f.syncing) { f.syncing = false; release(m.path, f); resumed(); }
    });
  }
  /** Open files, their unacknowledged edits and pending joins follow a rename (to) or fail on delete (to = null). */
  const follow = (from, to) => {
    for (const o of [...byKey.values()]) if (within(o.path, from)) {
      if (to === null) finish(o, null, Error('The file was deleted'));
      else { byKey.delete(o.key); o.path = to + o.path.slice(from.length); o.key = `${o.path}\0${o.id}`; byKey.set(o.key, o); }
    }
    rekey(files, from, to); rekey(counters, from, to);
    for (const w of rekey(waiting, from, to)) w.reject(Error('The file was deleted'));
  };
  /** One owner-accepted file-tree change on connection c, in the owner's order: its memory copy, open files, then the editor. */
  const change = async (c, m, upload) => {
    if (!Number.isSafeInteger(m.seq) || m.seq <= c.seq) return; // already part of the received project
    if (m.seq !== c.seq + 1) throw Error('A change to the shared files was lost');
    const op = c.tree.check(m.op), bytes = op.kind === 'put' ? (upload?.xfer === m.xfer && upload.files.size === 1 ? upload.files.get(op.path) : null) : undefined;
    if (bytes === null || (bytes && bytes.length !== op.size)) throw Error('An uploaded file did not arrive intact');
    if (op.kind === 'doc' || op.kind === 'put') c.store.write(op.path, op.kind === 'doc' ? '' : bytes);
    else if (op.kind === 'relocate') c.store.move(op.from, op.to);
    else if (op.kind === 'main') { if (!c.docs.has(op.path)) throw Error('The owner chose a main document that is not text'); c.store.setMain(op.path); }
    else if (op.kind === 'remove') for (const path of c.tree.paths) if (within(path, op.from)) c.store.remove(path);
    const moved = c.tree.apply(op); c.seq = m.seq;
    if (op.kind === 'doc' || (op.kind === 'put' && op.doc)) c.docs.add(op.path);
    for (const [from, to] of moved) if (c.docs.delete(from) && to !== null) c.docs.add(to);
    if (op.kind === 'put') c.sums.set(op.path, upload.sums.get(op.path)); else if (op.kind === 'doc') c.sums.delete(op.path);
    else if (op.from) rekey(c.sums, op.from, op.kind === 'relocate' ? op.to : null);
    if (op.from && c === conn) follow(op.from, op.kind === 'relocate' ? op.to : null);
    // the native tree follows the adopted connection only; a connection adopted later shows its tree once, through treeChanges
    const result = c.shown ? await (async () => onFs({ ...op, ...(bytes ? { bytes } : {}), by: typeof m.by === 'string' ? m.by : '', src: m.src }))().catch(error => error) : undefined;
    if (typeof m.ref === 'string') settle(`fs:${m.ref}`, !(result instanceof Error), result);
  };
  const fsMessage = async (c, m) => {
    if (m.k === 'blob') { c.blob = null; c.blob = await c.blobs.accept(m.m).catch(() => null); }
    else if (m.k === 'refused') settle(`fs:${m.ref}`, false, Error(String(m.reason ?? 'Refused by the owner')));
    else if (m.k === 'change') { const upload = c.blob; c.blob = null; if (c.tree) await change(c, m, upload); else c.early.push([m, upload]); } // early: the project is still arriving
  };
  // Messages of one connection run in order; a file change finishes before the next message. A broken change ends a live
  // session (as before the merge) and fails a connection that is still opening.
  const onMessage = c => m => { c.tail = c.tail.then(() => handle(c, m)).catch(error => { if (c === conn) end(error.message); else c.project?.reject(error); }); };
  const handle = async (c, m) => {
    if (c.dead) return;
    try { onTap(m, c.session); } catch {} // the tap only observes
    const people = m.t === 'presence' ? quietly('collab.guest_presence', { names: m.names, me: name }) : null;
    if (people) c.presence = people.names; // sent right after the welcome: shown once this connection is adopted
    if (c.gate.receive(m)) return; // grant key, tickets and the denials that answer a ticket request
    if (m.t === 'tree') {
      const tree = c.treeSeen ? null : quietly('collab.guest_tree', { docs: m.docs, seq: m.seq, folders: m.folders, moved: m.moved });
      if (tree) { c.treeSeen = true; c.docs = new Set(tree.docs); c.seq = tree.seq; c.folders = tree.folders; c.moved = new Map(tree.moved); } // moved: earlier names of renamed files (SU-05); only paths of both trees are used
      return;
    }
    if (m.t === 'fs') return fsMessage(c, m);
    if (c !== conn) return; // replies to a connection still being opened; the rejoin catches up from the log
    if (m.t === 'work' || m.t === 'compiled' || m.t === 'pool' || (m.t === 'denied' && m.request === 'work')) { onGroup(m); return; } // stage 3 (lan-compile.mjs); not awaited: a compile must not hold up edits
    switch (m.t) {
      case 'doc': if (typeof m.path === 'string' && typeof m.text === 'string' && Number.isSafeInteger(m.v)) settle(`${m.path}\0join`, true, { text: m.text, v: m.v, at: typeof m.at === 'string' ? m.at : null, spans: m.spans }); break;
      case 'ack': { const o = byKey.get(`${m.path}\0${m.id}`), f = files.get(m.path); if (o && f && Number.isSafeInteger(m.v)) { if (m.v > f.known) { Object.assign(f, { known: m.v, at: m.id }); if (Array.isArray(m.ops)) onEntry(m.path, { v: m.v, id: m.id, by: name, src: m.src, ops: m.ops, own: true }); } finish(o, m.v - 1 - f.off); } break; }
      case 'refused': {
        const o = m.id && byKey.get(`${m.path}\0${m.id}`);
        if (o) finish(o, null, Error(`Refused by the owner (${m.reason})`));
        else if (!m.id && files.get(m.path)?.syncing) conflict(m.path, m.hi, m.reason); // the log no longer covers us; hi says which of our edits it applied
        else settle(`${m.path}\0join`, false, Error(`Refused by the owner (${m.reason})`));
        break;
      }
      case 'denied': { if (m.request === 'review' && typeof m.ref === 'string') { review.receive({ k: 'refused', id: m.ref, reason: 'denied' }); break; } const o = byKey.get(String(m.ref)); if (o) finish(o, null, Error('The owner has not allowed this action')); else settle(m.request === 'fs' ? `fs:${m.ref}` : String(m.ref), false, Error('The owner has not allowed this action')); break; }
      case 'remote': if (typeof m.id === 'string' && !m.id.startsWith(cid + '.') && Array.isArray(m.ops)) entry(m.path, m); break;
      case 'sync': page(m); break;
      case 'review': review.receive(m); break;
      case 'dm': if (typeof m.from === 'string' && m.env && typeof m.env === 'object') onDm(m.from, m.env); break; // sealed private message (private-chat.mjs)
      case 'presence': if (people) onPresence(people.others); break;
      case 'cursor': if (typeof m.name === 'string' && typeof m.path === 'string') { const c = { name: m.name, path: m.path, row: m.row, column: m.column }; cursors.set(m.name, c); onCursor(c); } break;
    }
  };
  /** One authenticated connection with a freshly transferred project; nothing is adopted until it is complete. */
  async function open(t, pass, resume) {
    const c = { gate: new GrantGate({ roomId: t.roomId, name }), blobs: new SnapshotReceiver(), docs: null, folders: [], treeSeen: false, seq: 0, tree: null, blob: null,
      tail: Promise.resolve(), early: [], dead: false, sums: new Map(), moved: new Map(), deferred: [] }; // sums: content digest per file, kept apart from the (wipeable) store
    const transfer = new Promise((resolve, reject) => { c.project = { resolve, reject }; }); transfer.catch(() => {});
    const socket = new (t.p2p ? P2PSocketImpl ?? p2pSocket() : WebSocketImpl)(t.url); socket.binaryType = 'arraybuffer';
    await new Promise((resolve, reject) => { // a dropped SYN (firewall, isolated Wi-Fi) never fires onerror: bound the wait
      const unreachable = error => { clearTimeout(clock); socket.close(); reject(Error(error?.message ? `${error.message}.` : t.p2p
        ? 'Cannot connect to this internet room. Keep the owner’s shared project open.'
        : 'Cannot reach the owner at this link. It is a same-network link: both computers must be on the same network and the owner must allow incoming connections. Guest, hotel and some office networks isolate devices; then ask the owner for an internet link.')); };
      // Internet discovery finishes before the transport's own connection timer starts.
      const clock = setTimeout(unreachable, t.p2p ? CONNECT + FIND + OPEN_TIMEOUT + 1000 : TIMEOUT); socket.onopen = () => { clearTimeout(clock); resolve(); }; socket.onerror = unreachable;
    });
    // The transfer may take longer than TIMEOUT while parts keep arriving; silence for TIMEOUT fails it.
    let clock, fail, settled = false; const timeout = new Promise((_, reject) => { fail = reject; }); timeout.catch(() => {});
    const arm = () => { if (settled) return; clearTimeout(clock); clock = setTimeout(() => fail(Error('The owner did not answer')), TIMEOUT); };
    const kept = keepOnLoss ? conn?.store : null; // parts this computer already holds: the kept copy, then an interrupted join's parts
    const prior = () => [...(parked?.roomId === t.roomId ? parked.views : []), ...(function* () { try { for (const path of kept?.paths() ?? []) yield kept.read(path); } catch {} })()];
    Object.assign(c, connectStore({
      roomId: t.roomId, passcode: pass, username, resume, identity, keepOnLoss, prior, park: keepOnLoss ? views => park(t.roomId, views) : null, onProgress: arm,
      send: bytes => socket.send(bytes), close: () => socket.close(), onMessage: onMessage(c),
      onGrant: g => { c.gate.observeGrant(g); if (c === conn) { viewOnly = g === 'view'; onGrant(g); } }, onProject: p => c.project.resolve(p), onTransferError: e => c.project.reject(e),
      onEnd: (reason, final) => { c.project.reject(Error(reason)); lost(c, reason, final); },
    }));
    socket.onmessage = event => c.session.receive(new Uint8Array(event.data));
    socket.onclose = () => c.session.closed();
    arm();
    try {
      c.welcome = await Promise.race([c.session.joined, timeout]);
      c.gate.observeGrant(c.welcome.grant);
      await c.requestSnapshot();
      const received = await Promise.race([transfer, timeout]);
      await (c.tail = c.tail.then(async () => { // the tree message precedes the bytes; changes made meanwhile are replayed on top, in order
        if (!c.docs) throw Error('The owner sent an incomplete project');
        c.tree = new ProjectTree({ files: [...received.files].map(([path, bytes]) => [path, bytes.length]), folders: c.folders, main: received.main }); c.sums = new Map(received.sums);
        for (const [m, upload] of c.early.splice(0)) await change(c, m, upload);
      }));
      await Promise.race([beforeAdopt(c.session, { first: !conn, docs: c.docs }), timeout]);
      if (c.dead) throw Error('The session ended');
      if (parked?.roomId === t.roomId) unpark();
      return c;
    } catch (error) { c.dead = true; c.blobs.abort(); c.chunks.abort(); c.session.leave(); c.store.wipe(); socket.close(); throw error; }
    finally { settled = true; clearTimeout(clock); }
  }
  const adopt = c => { if (conn && conn !== c) conn.store.wipe(); conn = c; viewOnly = c.welcome.grant === 'view'; token = c.welcome.resume; c.gate.installStorageGuard(); if (c.presence) onPresence(c.presence.filter(n => typeof n === 'string' && n !== name)); };
  function end(reason) {
    if (state === 'ended') return; state = 'ended'; clearTimeout(timer);
    conn.gate.end(); conn.blobs.abort(); conn.store.wipe(); failAll(reason);
    for (const o of [...byKey.values()]) finish(o, null, Error(reason));
    onEnd(reason);
  }
  function lost(c, reason, final) {
    if (c.dead) return; c.dead = true; c.gate.end(); c.blobs.abort();
    if (c !== conn || state === 'ended') return;
    if (final) return end(reason);
    state = 'lost'; syncs = 0; conflicts = []; failAll(reason); review.detach();
    for (const f of files.values()) Object.assign(f, { syncing: false, hold: null });
    onLost(reason, { retrying: retries.length > 0 }); retry(0, reason);
  }
  function retry(i, reason) {
    clearTimeout(timer);
    if (i >= retries.length) { if (state === 'lost') onLost(reason, { retrying: false }); return; }
    timer = setTimeout(() => rejoin().catch(error => { if (state === 'lost') retry(i + 1, error.message); }), retries[i]);
  }
  // ---- SU-05: tree changes that wait for the participant's choice about an open file the owner deleted while it was away
  const held = from => [...files].some(([path, f]) => f.out.length && within(path, from));
  const blocked = (c, op) => c.deferred.some(d => d.kind === 'remove' && [op.from, op.to, op.path].some(p => typeof p === 'string' && within(p, d.from)));
  const show = async (c, op) => { // one view entry that failed must not block the rest
    try { const bytes = op.kind === 'put' ? c.store.read(op.path) : undefined; await onFs({ ...op, ...(bytes ? { bytes } : {}), by: '' }); } catch {}
  };
  const unblock = c => (c.tail = c.tail.then(async () => {
    const waiting = c.deferred; c.deferred = [];
    for (const op of waiting) if (blocked(c, op) || (op.kind === 'remove' && held(op.from))) c.deferred.push(op); else await show(c, op);
  }).catch(() => {}));
  /** Rejoin after a loss: the same link resumes (passcode kept in memory); another link is a new room and every open file is a conflict. */
  async function rejoin({ link: next, passcode: pass } = {}) {
    if (state === 'ended') throw Error('This session has ended');
    if (state !== 'lost') throw Error(state === 'rejoining' ? 'Already reconnecting' : 'Still connected');
    const t = next ? parseJoinLink(next) : target, same = t.url === target.url;
    clearTimeout(timer); state = 'rejoining';
    let c;
    try { c = await open(t, pass || code, same ? token : undefined); }
    catch (error) { state = 'lost'; if (error.code === 'resume') end('The owner removed you from this session'); throw error; }
    if (state === 'ended') { c.dead = true; c.session.leave(); throw Error('This session has ended'); } // left while reconnecting
    const before = { tree: conn.tree, docs: conn.docs, sums: conn.sums };
    c.deferred = conn.deferred; // removals still waiting for an earlier choice stay waiting
    const earlier = conn.tail; // a replay of an earlier rejoin that was cut short finishes first: the native tree never sees two interleaved
    adopt(c); target = t; current = next || current; code = pass || code;
    onGrant(c.welcome.grant);
    // File-tree changes made while we were away reach the native tree before any later change (both run on c.tail). A rename moves
    // the open file and its unsent edits along; removing an open file with unsent edits waits until the participant chooses (reconcile).
    const shown = Promise.all([earlier, c.tail]).then(async () => {
      for (const op of treeChanges(before, c)) {
        if (blocked(c, op) || (op.kind === 'remove' && held(op.from))) { c.deferred.push(op); continue; }
        await show(c, op);
        if (op.kind === 'relocate') follow(op.from, op.to);
      }
      c.shown = true;
    });
    c.tail = shown.catch(() => {}); await shown;
    if (c.dead) return; // lost again meanwhile: lost() already locked editing and retries
    if (!same) { counters.clear(); for (const f of files.values()) Object.assign(f, { stale: true, hold: null, fork: 'room' }); conflicts = [...files.keys()]; }
    syncs = 1; // released by resumed() below once every file has caught up
    review.attach(reviewSend(c));
    for (const [path, f] of files) if (!f.stale) { if (c.docs.has(path)) sync(path); else conflicts.push(path), f.stale = true; }
    resumed();
  }
  async function request(path) {
    if (state !== 'live') throw Error('Not connected');
    if (!conn.docs.has(path)) throw Error('Not a shared text file');
    const ref = `${path}\0join`, answer = wait(ref);
    answer.catch(() => {}); await conn.session.send({ t: 'update', k: 'join', path, ref }).catch(error => { settle(ref, false, error); throw error; });
    return answer;
  }
  try {
    adopt(await open(target, code)); conn.shown = true; // the native view is built from this first store
    state = 'live'; review.attach(reviewSend(conn));
  return {
      cid, name, get state() { return state; }, get link() { return current; }, get store() { return conn.store; }, get session() { return conn.session; },
      get docs() { return conn.docs; }, get folders() { return conn.tree.folders; }, get gate() { return conn.gate; }, get main() { return conn.store.main; }, get grant() { return conn.session.grant; },
      participants: conn.welcome.participants, get projectId() { return conn.welcome.project; }, get ownerName() { return conn.welcome.owner; }, // LAN only: the owner's stable project id and name (null from an internet room)
      /** Current text/version of one shared text file; later remote edits to it are delivered through onRemote. */
      async join(path) {
        const s = await request(path);
        files.set(path, { known: s.v, at: s.at, off: 0, out: [], hold: null, stale: false, syncing: false });
        return s;
      },
      /** Asks the owner for one file-tree change ({kind, ...}; put carries `bytes`); resolves once it is applied here (onFs's result). */
      async fs(op) {
        if (state !== 'live') throw Error('Not connected');
        if (viewOnly) throw Error(VIEW_NOTE);
        const { bytes, source: _, file: __, ...rest } = op ?? {}, ref = randomHex(8), key = `fs:${ref}`, { session } = conn;
        if (rest.kind === 'put') ({ xfer: rest.xfer } = await streamFiles(m => session.send({ t: 'fs', k: 'blob', m }), { files: [{ path: rest.path, bytes }] }));
        const answer = wait(key); answer.catch(() => {});
        await session.send({ t: 'fs', k: 'op', ref, op: rest }).catch(error => { settle(key, false, error); throw error; });
        return answer;
      },
      leaveDoc: path => files.delete(path),
      /** Resolves with the version the editor must report as applied, or null when reconciliation dropped the edit. */
      edit(path, update) {
        if (viewOnly) return Promise.reject(Error(VIEW_NOTE));
        const f = files.get(path);
        if (!f || state === 'ended') return Promise.reject(Error(state !== 'ended' && !conn.docs.has(path) ? 'The file was deleted' : 'Not connected'));
        let base = update.v + f.off, ops = update.op;
        if (update.v < f.floor) { // queued before a reconciliation: the editor's own op was already replaced or dropped there
          const x = f.expect; f.expect = undefined; if (!x) return Promise.resolve(null); ({ base, ops } = x);
        }
        const n = (counters.get(path) ?? 0) + 1; counters.set(path, n);
        return new Promise((resolve, reject) => {
          const o = { path, n, id: `${cid}.${n}`, key: `${path}\0${cid}.${n}`, base, ops, src: update.src ?? 'd', resolve, reject };
          byKey.set(o.key, o); f.out.push(o);
          if (ready(f)) transmit(o);
        });
      },
      cursor: ({ path, row, column }) => state === 'live' ? conn.session.send({ t: 'cursor', path, row, column }).catch(() => {}) : Promise.resolve(),
      cursors: () => [...cursors.values()],
      /** SU-09: submit({k:'chat'|'comment'|'reply'|'resolve'|'remove'|'track'|'decide', ...}) -> id; view() -> {chat, comments, changes}; entries() seeds a successor coordinator. */
      /** Private chat: one sealed envelope to the member `to`, forwarded by the coordinator; dropped while the connection is down (the outbox resends). */
      dm: { send: (to, env) => state === 'live' ? conn.session.send({ t: 'dm', to, env }).catch(() => {}) : undefined },
      review: { submit: item => review.submit(item), view: () => review.view(), entries: () => review.entries.map(e => ({ ...e })), get pending() { return review.pending; } },
      rejoin,
      /**
       * The owner's current text for a conflicted file; its remote edits are held until rebase(). gone: the owner deleted the file
       * while we were away (keep() / drop() settle it); fork: the owner's history lacks ours ('diverged', 'unknown_base', or 'room':
       * a new room, whose history is unknown).
       */
      async adopt(path) {
        if (!conn.docs.has(path) && files.has(path)) return { gone: true };
        const s = await request(path), f = files.get(path) ?? { off: 0, out: [], syncing: false };
        files.set(path, Object.assign(f, { known: s.v, at: s.at, hold: [], overflow: false, stale: false, floor: undefined, expect: undefined }));
        return { ...s, applied: f.hi !== undefined && f.out[0]?.n <= f.hi, fork: f.fork }; // applied: the owner's text already holds our in-flight edit
      },
      /** SU-05: this participant's version of a conflicted file, added next to it as a new shared file (both versions kept). Resolves with its path. */
      async keep(path, text) {
        const dir = path.slice(0, Math.max(0, path.lastIndexOf('/'))), at = dir && !conn.tree.folders.includes(dir) ? path.slice(dir.length + 1) : path; // its folder is gone too: top level
        const name = keepName(at, new Set([...conn.tree.paths, ...conn.tree.folders].map(pathKey)));
        await this.fs({ kind: 'put', path: name, doc: true, bytes: new TextEncoder().encode(text) });
        return name;
      },
      /** A file the owner deleted while we were away: forget its unsent edits here and let the deletion reach the native tree. */
      drop(path) { this.forget(path); return unblock(conn); },
      /** Keep a conflicted file aside (no remote edits) until the participant chooses. */
      park(path) { const f = files.get(path); if (f) Object.assign(f, { hold: null, stale: true }); },
      /** After adopt(): the editor now stands at version v; `op` is its in-flight edit to resend, or null to drop it. */
      rebase(path, { v, op }) {
        const f = files.get(path);
        if (!f?.hold || f.overflow) throw Error('The owner changed this file meanwhile; choose again');
        f.off = f.known - v; f.floor = v;
        const out = [...f.out];
        if (f.hi !== undefined) { counters.set(path, f.hi); if (out[0]?.n <= f.hi) finish(out.shift(), null); } // applied before the loss: reconcile acknowledged it in the editor; the next id follows the owner's
        f.hi = undefined; f.fork = undefined;
        const [first, ...rest] = out;
        for (const o of rest) finish(o, null); // shortcut: the native client has one edit in flight; extra ones would be dropped here
        if (first && op) { name_(first, (counters.get(path) ?? 0) + 1); counters.set(path, first.n); Object.assign(first, { base: f.known, ops: op }); }
        else if (first) finish(first, null);
        else f.expect = op ? { base: f.known, ops: op } : null;
        release(path, f);
      },
      forget(path) { const f = files.get(path); if (!f) return; for (const o of [...f.out]) finish(o, null); files.delete(path); },
      leave: () => { if (state === 'live') conn.session.leave(); else end('You left the session'); },
      /** Owner-permitted, explicit copies. `save(copy)` must create the standalone project (overleafLocalProjects.local); file export gets the released copy. */
      saveCopy: save => saveStandaloneCopy({ gate: conn.gate, store: conn.store, send: m => conn.session.send(m), save: copy => save(copyResources(copy), copy) }),
      exportCopy: kind => exportCopy({ gate: conn.gate, store: conn.store, send: m => conn.session.send(m), kind }),
      /** One owner-signed permit for an action that hands out no source copy (the compiled PDF download). */
      authorize: kind => conn.gate.authorize(m => conn.session.send(m), kind),
    };
  } catch (error) { if (conn) { conn.dead = true; conn.session.leave(); conn.store.wipe(); } throw error; }
}

/**
 * The file-tree ops that turn the view of `before` ({tree, docs, sums?}) into `after` ({tree, docs, sums?, moved?}), in an order onFs
 * accepts: removals (outermost only), new folders (parents first), renames, removals of folders a rename emptied, new files (put;
 * text or binary as `after` says), then the main file. A file whose kind or size changed, or a binary whose digest (`sums`, path ->
 * sha256) changed, is removed and put again. A file gone from its path shows as a rename when `after.moved` (the owner's earlier
 * names) or, for a binary, one equal digest names its new path; a binary renamed and replaced shows as remove + put.
 * shortcut: a text file renamed while a coordinator handover was going on has no `moved` entry and shows as remove + put.
 */
export function treeChanges(before, after) {
  const was = before.tree, now = after.tree, gone = new Set(), sum = (side, path) => side.sums?.get(path) ?? null;
  const binary = (side, path) => !side.docs.has(path);
  const replaced = path => binary(after, path) && (was.size(path) !== now.size(path) || (sum(before, path) !== null && sum(after, path) !== null && sum(before, path) !== sum(after, path)));
  for (const path of was.paths) if (!now.isFile(path) || before.docs.has(path) !== after.docs.has(path) || replaced(path)) gone.add(path);
  const folders = new Set(now.folders), old = new Set(was.folders);
  for (const path of was.folders) if (!folders.has(path)) gone.add(path);
  const fresh = new Set(now.paths.filter(path => !was.isFile(path) || gone.has(path))), moves = new Map();
  for (const from of gone) {
    if (!was.isFile(from) || now.isFile(from)) continue;
    let to = after.moved?.get(from);
    if (to === undefined && binary(before, from) && sum(before, from) !== null) { const same = [...fresh].filter(p => binary(after, p) && sum(after, p) === sum(before, from)); if (same.length === 1) [to] = same; }
    if (!fresh.has(to) || old.has(to) || binary(before, from) !== binary(after, to)) continue;
    if (binary(before, from) && (sum(before, from) === null || sum(before, from) !== sum(after, to))) continue;
    moves.set(from, to); fresh.delete(to);
  }
  const holds = path => [...moves.keys()].some(from => from !== path && within(from, path)); // a folder still holding a file to rename
  const outer = set => path => { for (let p = path.slice(0, Math.max(0, path.lastIndexOf('/'))); p; p = p.slice(0, Math.max(0, p.lastIndexOf('/')))) if (set.has(p)) return false; return true; };
  const first = new Set([...gone].filter(path => !moves.has(path) && !holds(path))), later = new Set([...gone].filter(holds));
  const depth = path => path.split('/').length;
  return [
    ...[...first].filter(outer(first)).map(from => ({ kind: 'remove', from })),
    ...[...folders].filter(path => !old.has(path)).sort((a, b) => depth(a) - depth(b)).map(path => ({ kind: 'folder', path })),
    ...[...moves].map(([from, to]) => ({ kind: 'relocate', from, to })),
    ...[...later].filter(outer(later)).map(from => ({ kind: 'remove', from })),
    ...now.paths.filter(path => fresh.has(path)).map(path => ({ kind: 'put', path, size: now.size(path), doc: after.docs.has(path) })),
    ...(now.main && now.main !== was.main ? [{ kind: 'main', path: now.main }] : []),
  ];
}

/**
 * Explicit reconciliation of one open document after an unsafe rejoin (a new room, or a log that no longer reaches back).
 * doc is the editor's ShareJS document (getSnapshot/getVersion/getInflightOp/getPendingOp/clearInflightAndPendingOps);
 * deliver(op, v) hands it an owner op; deliver(null, v) acknowledges its in-flight op (the owner had applied it). The owner's text is never replaced: its changes since our base reach the editor as one
 * op that the editor's own OT applies under the unsent edits ('keep'), or the unsent edits are dropped ('discard').
 * 'auto' succeeds only when nothing can be lost (the owner's text is unchanged, or there is nothing unsent); otherwise false.
 */
export async function reconcile(ctl, path, doc, deliver, choice = 'auto') {
  const mine = doc.getSnapshot(), pendingOp = doc.getPendingOp(), inflight = doc.getInflightOp(), host = await ctl.adopt(path);
  if (host.gone) { // SU-05: the owner deleted the file while we were away; 'keep' adds our copy as a new file first, so nothing is lost if that fails
    if (choice === 'auto') return false;
    if (choice === 'keep') await ctl.keep(path, mine);
    await ctl.drop(path);
    return true;
  }
  // An in-flight edit the owner applied (its acknowledgement was lost) is in host.text already: it is not unsent, and resending it would apply it twice.
  const base = [pendingOp, host.applied ? null : inflight].reduce((text, op) => op?.length ? apply(text, invert(op)) : text, mine);
  // SU-05: when the owner's history may lack edits our copy holds (a fork, or a new room whose text dropped some of ours), adopting it
  // would erase them: never automatic; 'keep' and 'discard' both keep our version as a new file next to it (with or without the unsent edits).
  const fork = host.text !== base && (host.fork === 'room' ? diff(base, host.text).some(c => c.d) : !!host.fork);
  if (choice === 'auto' && (fork || (mine !== base && host.text !== base))) { ctl.park(path); return false; }
  if (fork) await ctl.keep(path, choice === 'discard' ? base : mine);
  let v = doc.getVersion();
  if (choice === 'discard') doc.clearInflightAndPendingOps();
  else if (host.applied && inflight) { deliver(null, v); v++; } // acknowledge it in the editor; its pending edit becomes the in-flight one
  const op = diff(choice === 'discard' ? mine : base, host.text);
  if (op.length) { deliver(op, v); v++; }
  ctl.rebase(path, { v, op: choice === 'discard' ? null : doc.getInflightOp() ?? null });
  return true;
}

/**
 * A memory-only stand-in for the local project store (project-store.js) so the native adapter can run unchanged on a shared
 * project: reads and saves touch only the session store; everything else the offline store offers is refused.
 */
export async function memoryProjects(shared, template) {
  const workspace = crypto.randomUUID(), account = randomHex(12), docIds = new Map([...shared.docs].map(path => [path, randomHex(12)]));
  const revisions = new Map();
  const refuse = async () => { throw Error('This is not available in a shared session'); };
  const project = { id: workspace, account, project: randomHex(12), main: shared.store.has(shared.main) ? shared.main : shared.store.paths()[0], compiler: 'pdflatex', pdf: null, folders: shared.folders,
    name: 'Shared project', localOnly: true, native: { ...template, projectMeta: {} } };
  const file = path => shared.docs.has(path)
    ? { path, workspace, doc: docIds.get(path) ?? docIds.set(path, randomHex(12)).get(path), content: shared.store.readText(path), revision: revisions.get(path) ?? 0 }
    : { path, workspace, data: encode(shared.store.read(path)), revision: 0 };
  return {
    project, docIds,
    api: Object.freeze({
      read: async () => ({ project, files: shared.store.paths().map(file) }),
      save: async (current, text) => {
        if (!docIds.has(current.path) || (revisions.get(current.path) ?? 0) !== current.revision) throw Error('Another change replaced this file');
        shared.store.write(current.path, text); revisions.set(current.path, current.revision + 1);
        return { ...current, content: text, revision: current.revision + 1 };
      },
      // File-tree changes reach here only after the owner accepted them and lan-guest applied them to the store: these calls
      // just give the native adapter the updated view, keeping each document's id across a rename.
      add: async (_, kind, path) => { project.folders = shared.folders; return { project, ...(kind === 'doc' ? { file: file(path) } : {}) }; },
      change: async (_, __, action) => {
        const main = action.kind === 'settings' && action.main !== undefined && action.compiler === undefined && action.name === undefined && action.preferences === undefined;
        if (action.kind !== 'relocate' && action.kind !== 'remove' && action.kind !== 'put' && !main) return refuse();
        if (action.kind === 'relocate' || action.kind === 'remove') { const to = action.kind === 'relocate' ? action.to : null; rekey(docIds, action.from, to); rekey(revisions, action.from, to); }
        Object.assign(project, { main: shared.store.main, folders: shared.folders });
        return { project, files: shared.store.paths().map(file) };
      },
      // Compiled PDF/SyncTeX stay on this object (session memory); native-workspace serves them from there, never from IndexedDB.
      output: async (current, expected, pdf, synctex, digest) => ({ ...current, pdf, synctex, outputDigest: digest, pdfImported: false, pdfDigest: undefined }),
      create: refuse, list: refuse, blank: refuse, local: refuse, viewPdf: refuse,
    }),
  };
}
