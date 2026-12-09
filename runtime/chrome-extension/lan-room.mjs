// SPDX-License-Identifier: AGPL-3.0-only
// LAN room protocol. The relay helper (native/src/lan.rs) only forwards bytes; every participant proves the
// passcode and gets its own keys: P-256 ECDH, HKDF salted with the passcode, AES-GCM with strict counters.
// The owner authorizes every participant request here, in its own browser; hidden buttons are not the check.
// RC-05: passcode and link validation, the flood limits and the join/welcome decisions are rules of latex-core (collab.rs); this module keeps
// the sockets-facing state, the timers and the sealing keys (crypto.subtle).
import { run } from './core.mjs';
const subtle = globalThis.crypto.subtle, encoder = new TextEncoder(), decoder = new TextDecoder('utf-8', { fatal: true });
const C = run('collab.constants');
export const EXTENSION_ID = C.extensionId;
export const MAX_MESSAGE = C.maxMessage; // the helper's frame limit
export const GRANTS = Object.freeze(run('policy.roles')); // view < online (edit) < copy (edit + keep a copy); latex-core decides what each may do
const HELLO = 1, CHALLENGE = 2, SEALED = 3, POINT = 65, NONCE = 16, VERSION = 'latex-lan-v1', PROTOCOL = C.protocol; // 2: every edit carries who wrote it (authorship.mjs)
const ALPHABET = 'ABCDEFGHJKLMNPQRSTUVWXYZ23456789'; // 32 unambiguous symbols: 16 of them carry 80 bits
// Participant message type -> the action the owner must allow, and who may do an action: latex-core policy.roomAction / policy.allows. Unknown types end the connection.
const ECDH = { name: 'ECDH', namedCurve: 'P-256' };
// SU-07 hostile peers, enforced here for every transport (LAN helper, WebRTC, broker relay): a connection that has not joined within
// HANDSHAKE ms is dropped (slow-loris; the LAN helper has its own 10 s bound, the WebRTC and relay paths had none once open); at most
// MAX_UNJOINED connections may be mid-handshake and MAX_PEERS connected at all (= p2p-membership MAX_MEMBERS). Per connection, more than
// FLOOD.messages frames or FLOOD.bytes in one FLOOD.window, or FLOOD.queued bytes received but not yet processed, drops it.
// Legitimate peak (a 1000-file replica join, a 64 MB upload in base64 chunks, a 64 MB pull in 64 KB parts) stays well inside.
export const HANDSHAKE = C.handshake, MAX_UNJOINED = C.maxUnjoined, MAX_PEERS = C.maxPeers;
export const FLOOD = Object.freeze({ ...C.flood });

const random = length => globalThis.crypto.getRandomValues(new Uint8Array(length));
const base64url = bytes => btoa(String.fromCharCode(...bytes)).replaceAll('+', '-').replaceAll('/', '_').replace(/=+$/, '');
const concat = (...parts) => { const out = new Uint8Array(parts.reduce((n, p) => n + p.length, 0)); let at = 0; for (const p of parts) { out.set(p, at); at += p.length; } return out; };

export function newRoomSecrets() {
  return { roomId: base64url(random(16)), passcode: Array.from(random(16), byte => ALPHABET[byte & 31]).join('').match(/.{4}/g).join('-') };
}
export function normalizePasscode(value) {
  try { return run('collab.room_passcode', { value: String(value ?? '') }); } catch { return null; } // a string the wasm boundary cannot carry is no passcode
}
export function validUsername(value) {
  const name = String(value ?? '').normalize('NFC').trim();
  return [...name].length >= 1 && [...name].length <= 32 && !/[\p{Cc}\p{Cf}\p{Zl}\p{Zp}]/u.test(name) ? name : null;
}
/** The link carries routing only; the passcode is shared separately and never enters a URL. */
export const joinLink = (host, port, roomId) => run('collab.room_join_link', { host, port, roomId });
/** Stage 4 internet room: the link names the room only; peers are found through the room finder (p2p-signal.mjs). */
export const roomLink = roomId => run('collab.room_room_link', { roomId });
export const parseJoinLink = link => { try { return run('collab.room_parse_link', { link: String(link) }); } catch (error) { throw Error('This is not a valid join link'); } };

async function deriveKeys(privateKey, otherPoint, roomId, passcode, participantPoint, ownerPoint, nonce) {
  const other = await subtle.importKey('raw', otherPoint, ECDH, false, []);
  const shared = await subtle.deriveBits({ name: 'ECDH', public: other }, privateKey, 256);
  const salt = await subtle.digest('SHA-256', encoder.encode(`${VERSION}\n${roomId}\n${passcode}`));
  const material = await subtle.importKey('raw', shared, 'HKDF', false, ['deriveBits']);
  const bits = new Uint8Array(await subtle.deriveBits({ name: 'HKDF', hash: 'SHA-256', salt, info: concat(encoder.encode(VERSION), participantPoint, ownerPoint, nonce) }, material, 512));
  const key = raw => subtle.importKey('raw', raw, 'AES-GCM', false, ['encrypt', 'decrypt']);
  return { toOwner: await key(bits.slice(0, 32)), toParticipant: await key(bits.slice(32)) };
}
/** One direction pair. Counters are the AES-GCM nonces and must arrive in order: replays, drops and reordering fail. */
class Channel {
  #sent = 0n; #received = 0n; #sealing = Promise.resolve();
  constructor(sendKey, receiveKey, roomId, sendLabel, receiveLabel) {
    Object.assign(this, { sendKey, receiveKey, sendData: encoder.encode(`${roomId}|${sendLabel}`), receiveData: encoder.encode(`${roomId}|${receiveLabel}`) });
  }
  seal(message) {
    const plain = encoder.encode(JSON.stringify(message));
    if (plain.length > MAX_MESSAGE - 9 - 16) throw Error('Message too large');
    const counter = this.#sent++, head = new Uint8Array(9); head[0] = SEALED; new DataView(head.buffer).setBigUint64(1, counter);
    const iv = new Uint8Array(12); iv.set(head.subarray(1), 4);
    const sealed = this.#sealing.then(() => subtle.encrypt({ name: 'AES-GCM', iv, additionalData: this.sendData }, this.sendKey, plain)).then(cipher => concat(head, new Uint8Array(cipher)));
    this.#sealing = sealed.catch(() => {});
    return sealed;
  }
  async open(bytes) {
    if (bytes.length < 9 + 16 || bytes.length > MAX_MESSAGE || bytes[0] !== SEALED) throw Error('Malformed message');
    const counter = new DataView(bytes.buffer, bytes.byteOffset).getBigUint64(1);
    if (counter !== this.#received) throw Error('Replayed or missing message');
    const iv = new Uint8Array(12); iv.set(bytes.subarray(1, 9), 4);
    const plain = await subtle.decrypt({ name: 'AES-GCM', iv, additionalData: this.receiveData }, this.receiveKey, bytes.subarray(9));
    this.#received++;
    const message = JSON.parse(decoder.decode(plain));
    if (!message || typeof message !== 'object' || typeof message.t !== 'string') throw Error('Malformed message');
    return message;
  }
}
/** What a stage 4 member signs to join: room, the coordinator's ephemeral point and nonce of this connection, and its name. */
export const joinBinding = (roomId, ownerPoint, nonce, name) => encoder.encode(JSON.stringify(['latex-p2p-join-v1', roomId, base64url(ownerPoint), base64url(nonce), name]));
/** Serializes async handling so each connection's state machine sees frames one at a time. */
const serial = () => { let tail = Promise.resolve(); return task => { const run = tail.then(task); tail = run.catch(() => {}); return run; }; }; // a failed task must not poison the later ones (e.g. the close handler)

/**
 * Owner side. Wire `connected/receive/disconnected` to the helper's peer/data/gone events and pass
 * `send(peer, bytes)`, `admit(peer)` and `drop(peer)` that call the helper. `onMessage` only ever
 * receives requests that passed `authorize`.
 */
export class OwnerRoom {
  #peers = new Map(); #stopped = false; #resume = new Map(); // name -> { token, grant }: an authenticated rejoin keeps the owner's latest grant (memory only)
  #retired = []; // passcodes replaced by rotatePasscode(): they still open a resume, never a new join
  constructor({ send, admit, drop, onJoin = () => {}, onMessage = () => {}, onLeave = () => {}, checkJoin = null, project = null, owner = null }, secrets = newRoomSecrets()) {
    // project: the project's stable id and owner: the owner's name, announced to every participant inside its sealed welcome (a LAN room has a new id each time)
    Object.assign(this, { roomId: secrets.roomId, passcode: secrets.passcode, transport: { send, admit, drop }, onJoin, onMessage, onLeave, checkJoin, project, owner });
    if (Array.isArray(secrets.retired)) this.#retired = secrets.retired.filter(normalizePasscode).slice(0, 8);
  }
  /** Passcodes this room still accepts for members resuming (stage 4 successors inherit them). */
  get retired() { return [...this.#retired]; }
  get participants() { return [...this.#peers].filter(([, p]) => p.state === 'joined').map(([peer, p]) => ({ peer, name: p.name, grant: p.grant, id: p.id ?? null })); }
  /** S2-05/SU-05: participants who lost their connection and can still resume, with the grant a resume gets. */
  get away() { if (this.#stopped) return []; const here = new Set(this.participants.map(p => p.name)); return [...this.#resume].filter(([name]) => !here.has(name)).map(([name, kept]) => ({ name, grant: kept.grant })); }
  /** The owner's choice for an away participant: applies when it resumes, before anything else reaches it. */
  setAwayGrant(name, grant) {
    const kept = this.#resume.get(name);
    if (!GRANTS.includes(grant) || !kept || this.participants.some(p => p.name === name)) throw Error('Unknown participant or permission');
    kept.grant = grant;
  }
  connected(peer) {
    const unjoined = [...this.#peers.values()].filter(p => p.state !== 'joined').length;
    if (!run('collab.room_connect', { stopped: this.#stopped, known: this.#peers.has(peer), unjoined, peers: this.#peers.size })) { this.transport.drop(peer); return; }
    const entry = { state: 'hello', queue: serial(), since: Date.now(), count: 0, bytes: 0, queued: 0 };
    entry.deadline = setTimeout(() => { if (this.#peers.get(peer) === entry && entry.state !== 'joined') this.#remove(peer, true); }, HANDSHAKE);
    entry.deadline.unref?.();
    this.#peers.set(peer, entry);
  }
  receive(peer, bytes) {
    const entry = this.#peers.get(peer);
    if (!entry) return Promise.resolve();
    const { drop, ...window } = run('collab.room_flood', { since: entry.since, count: entry.count, bytes: entry.bytes, queued: entry.queued, len: bytes.length, now: Date.now() });
    Object.assign(entry, window);
    if (drop) { this.#remove(peer, true); return Promise.resolve(); }
    return entry.queue(() => { entry.queued -= bytes.length; return this.#peers.get(peer) === entry && this.#handle(peer, entry, bytes); }).catch(() => this.#remove(peer, true));
  }
  disconnected(peer) { this.#remove(peer, false); }
  authorize(peer, action) {
    const entry = this.#peers.get(peer);
    return run('policy.allows', { live: !this.#stopped && entry?.state === 'joined', grant: entry?.grant, action });
  }
  async setGrant(peer, grant) {
    const entry = this.#peers.get(peer);
    if (!GRANTS.includes(grant) || entry?.state !== 'joined') throw Error('Unknown participant or permission');
    entry.grant = grant; const kept = this.#resume.get(entry.name); if (kept) kept.grant = grant; // also binds a resume of a connection that is already gone on the participant's side
    await this.#send(peer, entry, { t: 'grant', grant });
  }
  async sendTo(peer, message) { const entry = this.#peers.get(peer); if (entry?.state === 'joined') await this.#send(peer, entry, message); }
  async broadcast(message, except) { await Promise.all(this.participants.filter(p => p.peer !== except).map(p => this.sendTo(p.peer, message))); }
  async revoke(peer) {
    const entry = this.#peers.get(peer);
    if (entry?.state === 'joined') { this.#resume.delete(entry.name); await this.#send(peer, entry, { t: 'revoked' }).catch(() => {}); }
    this.#remove(peer, true);
  }
  /**
   * After removing someone: new joins need a new passcode. Participants already in the session keep reconnecting with the
   * old one, because a rejoin under a retired passcode must also prove its resume token (a removed participant has none).
   */
  rotatePasscode() { if (this.#stopped) return this.passcode; this.#retired = [this.passcode, ...this.#retired].slice(0, 8); this.passcode = newRoomSecrets().passcode; return this.passcode; }
  /** Stop sharing: every participant loses access; a new room has a new passcode. */
  async stop() {
    if (this.#stopped) return;
    await this.broadcast({ t: 'stopped' }).catch(() => {});
    this.#stopped = true;
    for (const peer of [...this.#peers.keys()]) this.#remove(peer, true);
  }
  /** The first sealed message decides which passcode the participant used: the current one, or a retired one (resume only). */
  async #openJoin(entry, bytes) {
    try { return await entry.channel.open(bytes); } catch (error) {
      for (const channel of entry.older) { const message = await channel.open(bytes).catch(() => null); if (message) { Object.assign(entry, { channel, retired: true }); return message; } }
      throw error;
    } finally { entry.older = []; }
  }
  async #send(peer, entry, message) { this.transport.send(peer, await entry.channel.seal(message)); }
  #remove(peer, drop) {
    const entry = this.#peers.get(peer);
    if (!entry) return;
    this.#peers.delete(peer); clearTimeout(entry.deadline);
    if (drop) this.transport.drop(peer);
    if (entry.state === 'joined') this.onLeave(peer, entry.name);
  }
  async #handle(peer, entry, bytes) {
    if (entry.state === 'hello') {
      if (bytes.length !== 1 + POINT || bytes[0] !== HELLO) throw Error('Malformed hello');
      const pair = await subtle.generateKey(ECDH, false, ['deriveBits']), own = new Uint8Array(await subtle.exportKey('raw', pair.publicKey)), nonce = random(NONCE);
      const theirs = bytes.slice(1), channels = await Promise.all([this.passcode, ...this.#retired].map(async code => {
        const keys = await deriveKeys(pair.privateKey, theirs, this.roomId, normalizePasscode(code), theirs, own, nonce);
        return new Channel(keys.toParticipant, keys.toOwner, this.roomId, 'to-participant', 'to-owner');
      }));
      Object.assign(entry, { state: 'joining', channel: channels[0], older: channels.slice(1), retired: false, binding: { owner: own, nonce } });
      this.transport.send(peer, concat([CHALLENGE], own, nonce));
      return;
    }
    const message = entry.state === 'joining' ? await this.#openJoin(entry, bytes) : await entry.channel.open(bytes); // a wrong passcode fails here and drops the connection
    if (entry.state === 'joining') {
      const name = message.t === 'join' && validUsername(message.name), pre = run('collab.room_join_pre', { name: name || null, protocol: message.protocol });
      if (pre.refuse) { await this.#send(peer, entry, { t: 'refused', ...pre.refuse }); throw Error(pre.error); }
      if (name === this.owner) { await this.#send(peer, entry, { t: 'refused', reason: 'That name is already in use in this session' }); throw Error('Name in use'); } // nobody may pass for the owner
      // Stage 4: checkJoin verifies a signed identity against the signed member list; a listed member resumes on any coordinator.
      const verdict = this.checkJoin ? await this.checkJoin({ name, id: message.id, proof: message.proof, roomId: this.roomId, binding: entry.binding, retired: entry.retired }) : null;
      // A rejoin proves the token from its last welcome; revoke and leave delete it, so a removed participant cannot resume.
      const resuming = 'resume' in message, held = this.participants.find(p => p.name === name), kept = this.#resume.get(name);
      const decision = run('collab.room_join_admit', { verdictRefuse: verdict?.refuse ? String(verdict.refuse) : null, verdictCode: verdict?.code ?? null, verdictGrant: verdict?.grant ? String(verdict.grant) : null,
        resuming, tokenOk: resuming && typeof message.resume === 'string' && message.resume === kept?.token, retired: !!entry.retired, held: !!held });
      if (decision.refuse) { await this.#send(peer, entry, { t: 'refused', ...decision.refuse }); throw Error(decision.error); }
      if (decision.dropHeld) this.#remove(held.peer, true); // the same participant on a new connection: the old one is stale
      const resume = base64url(random(16)), grant = decision.grant === 'verdict' ? verdict.grant : decision.grant === 'kept' ? kept.grant : 'online'; this.#resume.set(name, { token: resume, grant });
      Object.assign(entry, { state: 'joined', name, grant, id: verdict?.grant ? message.id : null }); clearTimeout(entry.deadline);
      this.transport.admit(peer);
      await this.#send(peer, entry, { t: 'welcome', protocol: PROTOCOL, grant: entry.grant, participants: this.participants.map(p => p.name), resume, ...(this.project ? { project: this.project } : {}), ...(this.owner ? { owner: this.owner } : {}) });
      this.onJoin(peer, name);
      return;
    }
    const action = run('policy.roomAction', { type: message.t, k: typeof message.k === 'string' ? message.k : null });
    if (!action) throw Error('Unknown request');
    if (message.t === 'leave') { this.#resume.delete(entry.name); this.#remove(peer, true); return; }
    if (!this.authorize(peer, action)) { await this.#send(peer, entry, { t: 'denied', request: message.t, ref: message.ref ?? null }); return; }
    this.onMessage(peer, message, entry.name);
  }
}

/**
 * Participant side. `send(bytes)` writes to the WebSocket, `close()` closes it; feed every binary
 * message to `receive` and the socket's close to `closed`. `joined` settles once the owner admits or refuses.
 * Session state stays in memory: this module never persists anything.
 */
export function joinRoom({ roomId, passcode, username, resume, send, close, onMessage = () => {}, onGrant = () => {}, onEnd = () => {}, identity = null }) {
  const code = normalizePasscode(passcode), name = validUsername(username);
  try { roomLink(String(roomId)); } catch { throw Error('This is not a valid join link'); }
  if (!code) throw Error('Enter the passcode exactly as shown by the owner');
  if (!name) throw Error('Choose a name of 1 to 32 visible characters');
  let state = 'connecting', grant = null, channel = null, pair = null, own = null, settle, queued = 0;
  const joined = new Promise((resolve, reject) => { settle = { resolve, reject }; });
  joined.catch(() => {});
  const queue = serial();
  const end = (reason, error, final = false) => { // final: revoked, stopped or left; otherwise the connection was lost and may be resumed
    if (state === 'ended') return;
    const wasJoined = state === 'joined'; state = 'ended'; grant = null; channel = null;
    close();
    if (wasJoined) onEnd(reason, final); else settle.reject(error ?? Error(reason));
  };
  const handle = async bytes => {
    if (state === 'challenge') {
      if (bytes.length !== 1 + POINT + NONCE || bytes[0] !== CHALLENGE) throw Error('Malformed challenge');
      const keys = await deriveKeys(pair.privateKey, bytes.slice(1, 1 + POINT), roomId, code, own, bytes.slice(1, 1 + POINT), bytes.slice(1 + POINT));
      channel = new Channel(keys.toOwner, keys.toParticipant, roomId, 'to-owner', 'to-participant');
      state = 'welcome';
      // Stage 4: the identity signs this connection's own key exchange, so a captured proof cannot open another connection.
      const proof = identity ? { id: identity.key, proof: await identity.sign(joinBinding(roomId, bytes.slice(1, 1 + POINT), bytes.slice(1 + POINT), name)) } : {};
      send(await channel.seal({ t: 'join', protocol: PROTOCOL, name, ...(resume ? { resume } : {}), ...proof }));
      return;
    }
    if (state !== 'welcome' && state !== 'joined') return;
    const message = await channel.open(bytes); // the owner's reply also proves it knows the passcode
    if (state === 'welcome') {
      const reply = run('collab.room_welcome', { t: message.t, protocol: message.protocol, code: message.code, reason: String(message.reason ?? 'The owner refused this join'), grantOk: GRANTS.includes(message.grant), resume: message.resume });
      if (reply.end) { end(reply.end.reason, Object.assign(Error(reply.end.reason), { code: reply.end.code })); return; }
      state = 'joined'; grant = message.grant;
      // project and owner come from the owner's sealed welcome; anything of another shape is ignored
      const project = typeof message.project === 'string' && /^[\w-]{8,64}$/.test(message.project) ? message.project : null, owner = typeof message.owner === 'string' ? validUsername(message.owner) : null;
      settle.resolve({ grant, participants: Array.isArray(message.participants) ? message.participants.map(String) : [], resume: reply.resume, project, owner });
      return;
    }
    if (message.t === 'grant' && GRANTS.includes(message.grant)) { grant = message.grant; onGrant(grant); return; }
    if (message.t === 'revoked' || message.t === 'stopped') { end(message.t === 'revoked' ? 'The owner removed you from this session' : 'The owner stopped sharing', null, true); return; }
    onMessage(message);
  };
  const session = {
    joined,
    get grant() { return grant; },
    get state() { return state; },
    /** Mirrors the owner's grant for the UI only; the owner enforces every request. */
    can(action) { return run('policy.allows', { live: state === 'joined', grant, action }); },
    receive: bytes => { // a hostile owner flooding faster than this side can open frames is cut off at FLOOD.queued, not buffered without end
      if ((queued += bytes.length) > FLOOD.queued) { end('The connection to the owner failed', Error('Room unavailable or passcode incorrect')); return Promise.resolve(); }
      return queue(() => { queued -= bytes.length; return handle(bytes); }).catch(() => end('The connection to the owner failed', Error('Room unavailable or passcode incorrect')));
    },
    closed: () => queue(() => end('The owner is unreachable; editing is locked until you rejoin', Error('Room unavailable or passcode incorrect'))).catch(() => {}),
    async send(message) {
      if (state !== 'joined' || !run('policy.roomAction', { type: message?.t })) throw Error('Not connected');
      send(await channel.seal(message));
    },
    leave() { if (state === 'joined') session.send({ t: 'leave' }).catch(() => {}).finally(() => end('You left the session', null, true)); else end('You left the session', null, true); },
  };
  queue(async () => {
    pair = await subtle.generateKey(ECDH, false, ['deriveBits']); own = new Uint8Array(await subtle.exportKey('raw', pair.publicKey));
    if (state !== 'connecting') return;
    state = 'challenge'; send(concat([HELLO], own));
  }).catch(error => end('Secure connection setup failed', error));
  return session;
}
