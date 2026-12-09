// SPDX-License-Identifier: AGPL-3.0-only
// S2-03 project snapshot transfer over the sealed room layer (lan-room.mjs). The owner sends a manifest, bounded
// base64 chunks and an end marker as 'snapshot'/'file' messages; the participant stages everything privately,
// verifies it and exposes a project only when every byte matches (all-or-nothing). Pure logic: no I/O, no storage.
import { MAX_MESSAGE } from './lan-room.mjs';

export const CHUNK = 360_000;                 // legacy raw bytes per chunk (a manifest without `chunk` uses it; base64 + JSON stays far below MAX_MESSAGE)
export const PUSH = 65_536;                   // RC-03: current senders' chunk. A sealed frame (~88 KB) stays under V8's large-object size, so its copies die in cheap scavenges: peak memory ~2.9x the project instead of ~5x
const MIN_CHUNK = 16_384;                     // a manifest may not ask for more messages than this allows (64 MiB / 16 KiB = 4096)
export const MAX_FILES = 1000, MAX_FILE = 32 * 1024 * 1024, MAX_TOTAL = 64 * 1024 * 1024; // count/total as project-store.js and native MAX; per-file is new
if (Math.ceil(CHUNK / 3) * 4 + 512 >= MAX_MESSAGE) throw Error('Chunk size exceeds the sealed message limit');
const subtle = globalThis.crypto.subtle;
const EMPTY = 'e3b0c44298fc1c149afbf4c8996fb92427ae41e4649b934ca495991b7852b855';
// Union of project-store.js `path` and native safe_path: controls, backslash, colon, quote, backtick, shell characters and lone surrogates are refused.
const FORBIDDEN = /[\\:"`$;&|<>\u0000-\u001f\u007f-\u009f]/;
export const validPath = value => typeof value === 'string' && value.length > 0 && value.length <= 1024 && value.isWellFormed() && !FORBIDDEN.test(value) &&
  value.split('/').every(part => part && part !== '.' && part !== '..');
export const pathKey = path => path.normalize('NFC').toLowerCase();      // case-insensitive file systems must not see duplicates

const BASE64 = /^[A-Za-z0-9+/]+={0,2}$/, native = typeof Uint8Array.fromBase64 === 'function' && typeof Uint8Array.prototype.toBase64 === 'function';
export const encodeFallback = bytes => { let text = ''; for (let i = 0; i < bytes.length; i += 0x8000) text += String.fromCharCode(...bytes.subarray(i, i + 0x8000)); return btoa(text); };
export const decodeFallback = text => Uint8Array.from(atob(text), c => c.charCodeAt(0));
export const encode = native ? bytes => bytes.toBase64() : encodeFallback;
export const decode = text => {
  if (typeof text !== 'string' || text.length % 4 || !BASE64.test(text)) throw Error('Invalid chunk encoding');
  return native ? Uint8Array.fromBase64(text) : decodeFallback(text);
};
const hex = buffer => [...new Uint8Array(buffer)].map(b => b.toString(16).padStart(2, '0')).join('');
export const sha256 = async bytes => hex(await subtle.digest('SHA-256', bytes));
const randomId = () => hex(globalThis.crypto.getRandomValues(new Uint8Array(16)));

/** Throws unless the manifest is one both sides accept: bounded, unique, non-conflicting, internally consistent. */
export function checkManifest(m) {
  if (!m || typeof m.xfer !== 'string' || !/^[a-f0-9]{32}$/.test(m.xfer) || !Array.isArray(m.files) || m.files.length < 1 || m.files.length > MAX_FILES) throw Error('Invalid snapshot manifest');
  const chunk = m.chunk ?? CHUNK;
  if (!Number.isSafeInteger(chunk) || chunk < MIN_CHUNK || chunk > CHUNK) throw Error('Invalid snapshot manifest');
  const keys = new Set(); let total = 0;
  for (const file of m.files) {
    if (!file || !validPath(file.path)) throw Error('Invalid project path');
    if (!Number.isSafeInteger(file.size) || file.size < 0 || file.size > MAX_FILE) throw Error('File size outside limits');
    if (!/^[a-f0-9]{64}$/.test(file.sha256) || file.chunks !== Math.ceil(file.size / chunk)) throw Error('Invalid file entry');
    const key = pathKey(file.path); if (keys.has(key)) throw Error('Duplicate project path');
    keys.add(key); total += file.size;
  }
  if (total > MAX_TOTAL || m.total !== total) throw Error('Project size outside limits');
  for (const key of keys) for (let i = key.indexOf('/'); i > 0; i = key.indexOf('/', i + 1)) if (keys.has(key.slice(0, i))) throw Error('Conflicting project paths');
  if (m.main !== null && m.main !== undefined && !m.files.some(file => file.path === m.main)) throw Error('Main file is not in the project');
}

/** Participant side. accept() takes owner 'snapshot'/'file' messages in order; it resolves a project only on a verified end. */
export class SnapshotReceiver {
  #tail = Promise.resolve(); #x = null;
  accept(message) { const run = this.#tail.then(() => this.#accept(message)); this.#tail = run.catch(() => {}); return run; }
  abort() { this.#discard(); }
  #discard() { for (const buffer of this.#x?.bufs ?? []) buffer?.fill(0); this.#x = null; }
  #advance(x) { // empty files carry no chunks; their hash is the constant empty digest
    while (x.i < x.files.length && x.files[x.i].chunks === 0) { if (x.files[x.i].sha256 !== EMPTY) throw Error('File content does not match manifest'); x.bufs[x.i++] = new Uint8Array(0); }
  }
  async #accept(m) {
    try {
      if (m?.t === 'snapshot' && Array.isArray(m.files)) {
        this.#discard(); checkManifest(m);
        this.#x = { id: m.xfer, chunk: m.chunk ?? CHUNK, files: m.files, total: m.total, main: m.main ?? null, bufs: new Array(m.files.length).fill(null), i: 0, seq: 0 };
        this.#advance(this.#x); return null;
      }
      const x = this.#x;
      if (!x || m?.xfer !== x.id) throw Error('No matching transfer in progress');
      if (m.t === 'snapshot' && m.end === true) {
        if (x.i !== x.files.length) throw Error('Transfer incomplete');
        this.#x = null;                                   // ownership of the verified buffers passes to the caller
        return { files: new Map(x.files.map((file, i) => [file.path, x.bufs[i]])), main: x.main, total: x.total, xfer: x.id, sums: new Map(x.files.map(file => [file.path, file.sha256])) }; // sums: verified content digests (SU-05)
      }
      if (m.t !== 'file' || x.i >= x.files.length || m.i !== x.i || m.seq !== x.seq) throw Error('Out-of-order, repeated or unexpected chunk');
      const file = x.files[x.i], bytes = decode(m.data);
      if (bytes.length !== Math.min(x.chunk, file.size - x.seq * x.chunk)) throw Error('Chunk length does not match manifest');
      (x.bufs[x.i] ??= new Uint8Array(file.size)).set(bytes, x.seq * x.chunk);
      if (++x.seq === file.chunks) {
        const digest = await sha256(x.bufs[x.i]);
        if (this.#x !== x) throw Error('Transfer was cancelled');
        if (digest !== file.sha256) throw Error('File content does not match manifest');
        x.i++; x.seq = 0; this.#advance(x);
      }
      return null;
    } catch (error) { this.#discard(); throw error; }
  }
}

const sending = new WeakMap();                            // room -> peers with a transfer in flight
/** Validates the whole project first, then sends manifest, chunks and end marker through `send`. Resolves with the transfer id. `chunk` below CHUNK is announced in the manifest. */
export async function streamFiles(send, project, chunk = PUSH) {
  const files = project?.files; if (!Array.isArray(files) || files.some(file => !(file?.bytes instanceof Uint8Array))) throw Error('Invalid project');
  const entries = await Promise.all(files.map(async file => ({ path: file.path, size: file.bytes.length, sha256: await sha256(file.bytes), chunks: Math.ceil(file.bytes.length / chunk) })));
  const manifest = { t: 'snapshot', xfer: randomId(), ...chunk === CHUNK ? {} : { chunk }, main: project.main ?? null, total: entries.reduce((n, e) => n + e.size, 0), files: entries };
  checkManifest(manifest);
  await send(manifest);
  for (let i = 0; i < files.length; i++) for (let seq = 0; seq < entries[i].chunks; seq++)
    await send({ t: 'file', xfer: manifest.xfer, i, seq, data: encode(files[i].bytes.subarray(seq * chunk, (seq + 1) * chunk)) });
  await send({ t: 'snapshot', xfer: manifest.xfer, end: true });
  return { xfer: manifest.xfer, files: entries };
}
/** Owner side: the whole project to one participant. project: {files:[{path, bytes}], main?} */
export const sendSnapshot = (room, peer, project, chunk) => streamFiles(m => room.sendTo(peer, m), project, chunk);
/** Plug into OwnerRoom onMessage: answers a participant's {t:'snapshot', req:true}; one transfer per peer at a time. Returns the send promise or null. */
export function handleSnapshotRequest(room, peer, message, getProject) {
  if (message?.t !== 'snapshot' || message.req !== true) return null;
  const busy = sending.get(room) ?? sending.set(room, new Set()).get(room);
  if (busy.has(peer)) return null;
  busy.add(peer);
  return Promise.resolve().then(() => sendSnapshot(room, peer, getProject(), CHUNK)).finally(() => busy.delete(peer)); // CHUNK: an asker without `parts` predates `chunk` too
}

// ---- SU-08 join snapshot: content-addressed parts, pulled by the participant (kept apart from edits by a small window) ----
// Old peers keep the push transfer above: the owner answers {t:'snapshot',req:true} without `parts` with it, so nothing mis-parses.
export const PART = 64 * 1024, WINDOW = 4;  // in flight per joining peer: WINDOW parts (~350 KB sealed), so edits never queue behind a whole figure
const isHash = h => typeof h === 'string' && /^[a-f0-9]{64}$/.test(h);
/** checkManifest plus: every file lists the SHA-256 of each PART-sized piece. */
export function checkParts(m) {
  if (m?.t !== 'chunks' || !Array.isArray(m.files)) throw Error('Invalid snapshot manifest');
  for (const file of m.files) if (!Array.isArray(file?.parts) || !Number.isSafeInteger(file.size) || file.size < 0 || file.parts.length !== Math.ceil(file.size / PART) || !file.parts.every(isHash)) throw Error('Invalid file entry');
  checkManifest({ ...m, chunk: undefined, files: m.files.map(file => ({ ...file, chunks: Math.ceil(file.size / CHUNK) })) });
}
const offers = new WeakMap();                             // room -> Map peer -> { xfer, index: hash -> bytes }
/** Owner: hashes the project into parts and sends the manifest only; parts follow on request (servePart). */
export async function offerSnapshot(room, peer, project) {
  const files = project?.files; if (!Array.isArray(files) || files.some(file => !(file?.bytes instanceof Uint8Array))) throw Error('Invalid project');
  const index = new Map(), entries = [];
  for (const { path, bytes } of files) {
    const parts = [];
    for (let at = 0; at < bytes.length; at += PART) { const piece = bytes.subarray(at, at + PART), h = await sha256(piece); parts.push(h); if (!index.has(h)) index.set(h, piece); }
    entries.push({ path, size: bytes.length, sha256: await sha256(bytes), parts });
  }
  const manifest = { t: 'chunks', xfer: randomId(), main: project.main ?? null, total: entries.reduce((n, e) => n + e.size, 0), files: entries };
  checkParts(manifest);
  // budget: parts this offer may still send. A receiver asks for each missing part once; twice the set (plus a window) leaves room for
  // honest retries, while a peer re-requesting the same valid parts in a loop is cut off instead of costing unbounded uploads (SU-07).
  (offers.get(room) ?? offers.set(room, new Map()).get(room)).set(peer, { xfer: manifest.xfer, index, budget: 2 * index.size + WINDOW });
  await room.sendTo(peer, manifest);
  return manifest;
}
/** Owner: answers {t:'want', xfer, h:[hash...]} (at most WINDOW); an empty list ends the offer. Throws on anything else or past the budget. */
export function servePart(room, peer, m) {
  const offer = offers.get(room)?.get(peer);
  if (!offer || m.xfer !== offer.xfer || !Array.isArray(m.h) || m.h.length > WINDOW || !m.h.every(h => offer.index.has(h))) throw Error('Unexpected snapshot request');
  if (!m.h.length) { offers.get(room).delete(peer); return; }
  if ((offer.budget -= m.h.length) < 0) { offers.get(room).delete(peer); throw Error('Snapshot parts requested too often'); }
  for (const h of m.h) room.sendTo(peer, { t: 'part', xfer: offer.xfer, h, data: encode(offer.index.get(h)) }).catch(() => {});
}
export const dropOffer = (room, peer) => offers.get(room)?.delete(peer);

/**
 * Participant: takes 'chunks'/'part' messages, asks only for parts it does not hold (prior(): byte arrays it already has, e.g. a
 * kept copy or parts of an interrupted join), verifies each part and then every assembled file before resolving a project.
 * abort() hands the verified parts to park(views) when given (resume), otherwise zeroes them. `received`: part bytes received.
 */
export class ChunkReceiver {
  #tail = Promise.resolve(); #x = null; received = 0;
  constructor({ send, prior = () => [], park = null, onProgress = () => {} }) { Object.assign(this, { send, prior, park, onProgress }); }
  accept(message) { const run = this.#tail.then(() => this.#accept(message)); this.#tail = run.catch(() => {}); return run; }
  abort() {
    const x = this.#x; this.#x = null; if (!x) return;
    const held = [...x.have.values()];
    if (this.park && held.length) this.park(held); else for (const buffer of x.bufs) buffer?.fill(0);
  }
  #fill(x, h, piece) {
    for (const [i, at] of x.where.get(h)) (x.bufs[i] ??= new Uint8Array(x.files[i].size)).set(piece, at);
    const [i, at] = x.where.get(h)[0]; x.have.set(h, x.bufs[i].subarray(at, at + piece.length)); x.asked.delete(h);
  }
  #request(x) {
    if (x.asked.size > WINDOW / 2) return;
    const h = x.missing.splice(0, WINDOW - x.asked.size); for (const one of h) x.asked.add(one);
    if (h.length) Promise.resolve().then(() => this.send({ t: 'want', xfer: x.id, h })).catch(() => {});
  }
  async #finish(x) {
    for (let i = 0; i < x.files.length; i++) {
      const bytes = x.bufs[i] ??= new Uint8Array(0), digest = await sha256(bytes);
      if (this.#x !== x) throw Error('Transfer was cancelled');
      if (digest !== x.files[i].sha256) throw Error('File content does not match manifest');
    }
    this.#x = null;                                       // ownership of the verified buffers passes to the caller
    Promise.resolve().then(() => this.send({ t: 'want', xfer: x.id, h: [] })).catch(() => {});
    return { files: new Map(x.files.map((file, i) => [file.path, x.bufs[i]])), main: x.main, total: x.total, xfer: x.id, sums: new Map(x.files.map(file => [file.path, file.sha256])) }; // sums: verified content digests (SU-05)
  }
  async #accept(m) {
    try {
      if (m?.t === 'chunks') {
        const earlier = this.#x ? [...this.#x.have.values()] : []; this.#x = null;
        checkParts(m);
        const x = this.#x = { id: m.xfer, files: m.files, main: m.main ?? null, total: m.total, bufs: new Array(m.files.length).fill(null), where: new Map(), have: new Map(), asked: new Set(), missing: [] };
        m.files.forEach((file, i) => file.parts.forEach((h, k) => { const at = x.where.get(h); if (at) at.push([i, k * PART]); else x.where.set(h, [[i, k * PART]]); }));
        for (const source of [earlier, this.prior()]) for (const bytes of source) {
          if (!(bytes instanceof Uint8Array)) continue;
          for (let at = 0; at < bytes.length; at += PART) {
            const piece = bytes.subarray(at, at + PART), h = await sha256(piece);
            if (this.#x !== x) throw Error('Transfer was cancelled');
            if (x.where.has(h) && !x.have.has(h)) this.#fill(x, h, piece);
          }
        }
        x.missing = [...x.where.keys()].filter(h => !x.have.has(h));
        if (!x.missing.length) return await this.#finish(x);
        this.#request(x); return null;
      }
      const x = this.#x;
      if (!x || m?.t !== 'part' || m.xfer !== x.id || !x.asked.has(m.h)) throw Error('Out-of-order, repeated or unexpected chunk');
      const bytes = decode(m.data), [i, at] = x.where.get(m.h)[0];
      if (bytes.length !== Math.min(PART, x.files[i].size - at) || await sha256(bytes) !== m.h) throw Error('Chunk content does not match manifest');
      if (this.#x !== x) throw Error('Transfer was cancelled');
      this.#fill(x, m.h, bytes); this.received += bytes.length; this.onProgress();
      if (!x.asked.size && !x.missing.length) return await this.#finish(x);
      this.#request(x); return null;
    } catch (error) { this.abort(); throw error; }
  }
}

const parentOf = path => path.slice(0, Math.max(0, path.lastIndexOf('/')));
export const within = (path, root) => path === root || path.startsWith(root + '/');
/** Moves every key of `map` at or below `from` ('path' or 'path\0suffix') to `to` (null: deletes); returns the removed values. */
export const rekey = (map, from, to) => {
  const gone = [];
  for (const [key, value] of [...map]) {
    const cut = key.indexOf('\0'), path = cut < 0 ? key : key.slice(0, cut);
    if (!within(path, from)) continue;
    map.delete(key);
    if (to === null) gone.push(value); else map.set(to + key.slice(from.length), value);
  }
  return gone;
};
/**
 * S2-03 file tree during a session: the owner checks every structural change against this model before applying it, and
 * every participant replays the accepted changes on its own copy. Ops (paths are project paths):
 *   {kind:'folder'|'doc', path}   {kind:'put', path, size, doc}   {kind:'relocate', from, to}   {kind:'remove', from}   {kind:'main', path}
 * A put's bytes travel separately as a verified one-file transfer (streamFiles/SnapshotReceiver) named by the op's `xfer`.
 * Same rules as project-store.js: no overwrite, existing parent folder, the main file stays, one name per case-folded path.
 */
export class ProjectTree {
  #files = new Map(); #folders = new Set(); #keys = new Map(); #total = 0;
  constructor({ files = [], folders = [], main = null } = {}) {   // files: [{path, size}] or [path, size] pairs
    for (const entry of files) { const [path, size] = Array.isArray(entry) ? entry : [entry.path, entry.size]; this.#addFile(path, size); }
    for (const path of folders) this.#addFolder(path);
    this.main = main;
  }
  get paths() { return [...this.#files.keys()]; }
  get folders() { return [...this.#folders]; }
  isFile(path) { return this.#files.has(path); }
  size(path) { return this.#files.get(path); }
  #addFolder(path) { for (let p = path; p && !this.#folders.has(p); p = parentOf(p)) { this.#folders.add(p); this.#keys.set(pathKey(p), p); } }
  #addFile(path, size) { this.#files.set(path, size); this.#keys.set(pathKey(path), path); this.#total += size; if (parentOf(path)) this.#addFolder(parentOf(path)); }
  #free(path, self = null) { const at = this.#keys.get(pathKey(path)); if (at !== undefined && at !== self) throw Error('A file or folder with this name already exists'); }
  #parent(path) { const parent = parentOf(path); if (parent && !this.#folders.has(parent)) throw Error('The destination folder is missing'); }
  /** Returns a clean copy of `op` that apply() accepts, or throws a user-facing reason. Does not change the model. */
  check(op) {
    const kind = op?.kind, count = this.#files.size + this.#folders.size;
    if (['folder', 'doc', 'put'].includes(kind)) {
      if (!validPath(op.path)) throw Error('Invalid project path');
      this.#free(op.path);
      if (kind !== 'put') this.#parent(op.path);
      else for (let p = parentOf(op.path); p; p = parentOf(p)) { const at = this.#keys.get(pathKey(p)); if (at !== undefined && (at !== p || this.#files.has(p))) throw Error('A file or folder with this name already exists'); } // an upload creates its folders, as project-store.js does
      if (count >= MAX_FILES) throw Error('Project exceeds the supported file and folder limit');
      if (kind !== 'put') return { kind, path: op.path };
      if (!Number.isSafeInteger(op.size) || op.size < 0 || op.size > MAX_FILE || this.#total + op.size > MAX_TOTAL) throw Error('File size outside limits');
      if (typeof op.doc !== 'boolean') throw Error('Invalid uploaded file');
      return { kind, path: op.path, size: op.size, doc: op.doc };
    }
    if (kind === 'main') { if (!this.#files.has(op.path)) throw Error('Choose an existing text main document'); return { kind, path: op.path }; }
    if (kind !== 'relocate' && kind !== 'remove') throw Error('Unknown file change');
    if (!validPath(op.from) || (!this.#files.has(op.from) && !this.#folders.has(op.from))) throw Error('The file or folder is missing');
    if (kind === 'remove') { if (this.main && within(this.main, op.from)) throw Error('Choose another main document before deleting this one'); return { kind, from: op.from }; }
    if (!validPath(op.to) || within(op.to, op.from)) throw Error('Choose a different valid destination outside this folder');
    this.#free(op.to, op.from); this.#parent(op.to);
    return { kind, from: op.from, to: op.to };
  }
  /** Applies a checked op; returns the [from, to] path pairs it moved or removed (to = null). */
  apply(op) {
    if (op.kind === 'main') { this.main = op.path; return []; }
    if (op.kind === 'folder') { this.#addFolder(op.path); return []; }
    if (op.kind === 'doc' || op.kind === 'put') { this.#addFile(op.path, op.kind === 'put' ? op.size : 0); return []; }
    const moved = [], target = path => op.kind === 'remove' ? null : op.to + path.slice(op.from.length);
    for (const [path, size] of [...this.#files]) if (within(path, op.from)) { moved.push([path, target(path)]); this.#files.delete(path); this.#keys.delete(pathKey(path)); this.#total -= size; if (op.kind === 'relocate') this.#addFile(target(path), size); }
    for (const path of [...this.#folders]) if (within(path, op.from)) { this.#folders.delete(path); this.#keys.delete(pathKey(path)); if (op.kind === 'relocate') this.#addFolder(target(path)); }
    if (op.kind === 'relocate') { this.#addFolder(parentOf(op.to)); if (this.main && within(this.main, op.from)) this.main = target(this.main); }
    return moved;
  }
}
