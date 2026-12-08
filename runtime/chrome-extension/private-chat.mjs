// SPDX-License-Identifier: AGPL-3.0-only
// Private chat between two room members, end-to-end encrypted and kept only by those two. A message is never part of the room's
// shared log: the coordinator forwards it to the recipient's connection and keeps nothing (lan-host.mjs `dm`); no other member
// receives it. The sender holds it in its outbox until the recipient's app acknowledges it, and resends after a reconnect or a
// coordinator handover, so it is delivered when both are online at the same time. What the coordinator can see: who writes to
// whom, when, and a length rounded up to 256 bytes. Other members see nothing.
//
// Keys: one ECDH P-256 pair per member per room (private half non-extractable), exchanged with a 'hello' between the two. In internet
// rooms the hello is signed with the member's room identity (p2p-identity.mjs), whose key is in the owner-signed member list, so a
// coordinator cannot substitute a key. Everywhere the first valid key seen for a name is pinned; a later different key is not used
// until the member accepts it after comparing safety numbers. Message key: HKDF-SHA-256 over the ECDH secret, salted with the room
// ID, bound to both public keys; AES-GCM with a random IV and sender, recipient and both keys as associated data.
// shortcut: static keys, no forward secrecy (a stolen private key opens copied old messages); conversations live in memory only
// (closing the tab forgets them). A ratchet and an encrypted local store would remove those limits without changing the wire format.
import { b64u, unb64u } from './p2p-identity.mjs';
const subtle = globalThis.crypto.subtle, enc = new TextEncoder(), dec = new TextDecoder('utf-8', { fatal: true });
const ECDH = { name: 'ECDH', namedCurve: 'P-256' }, VERSION = 'latex-dm-v1', PAD = 256;
export const PUB = /^[A-Za-z0-9_-]{87}$/, MSG_ID = /^[0-9a-f]{32}$/, MAX_TEXT = 8000, MAX_ENVELOPE = 16 * 1024, MAX_OUTBOX = 500, MAX_KEPT = 2000;

/** A new chat key pair; the private half cannot be exported. */
export async function chatPair() {
  const pair = await subtle.generateKey(ECDH, false, ['deriveBits']);
  return { pair, pub: b64u(new Uint8Array(await subtle.exportKey('raw', pair.publicKey))) };
}
export const keyBytes = (roomId, name, pub) => enc.encode(`${VERSION}-key\n${roomId}\n${name}\n${pub}`);
/** Six groups of five digits, the same on both sides: compare them in person or by phone to rule out a substituted key. */
export async function safetyNumber(a, b) {
  const bytes = new Uint8Array(await subtle.digest('SHA-256', enc.encode([a, b].sort().join('\n')))), view = new DataView(bytes.buffer);
  return Array.from({ length: 6 }, (_, i) => String(view.getUint32(i * 4) % 100000).padStart(5, '0')).join(' ');
}
/** The coordinator's check of a forwarded envelope: bounded, known kind; it never looks inside the ciphertext. */
export function validEnvelope(env) {
  if (!env || typeof env !== 'object' || JSON.stringify(env).length > MAX_ENVELOPE) return false;
  if (env.k === 'hello') return PUB.test(env.pub) && typeof env.sig === 'string' && env.sig.length <= 200 && typeof env.reply === 'boolean';
  if (env.k === 'msg') return MSG_ID.test(env.id) && PUB.test(env.from) && PUB.test(env.to) && /^[A-Za-z0-9_-]{16}$/.test(env.iv) && typeof env.ct === 'string' && env.ct.length <= MAX_ENVELOPE - 400;
  if (env.k === 'ack') return MSG_ID.test(env.id);
  return false;
}

const imported = new Map();
const publicKey = async pub => { let k = imported.get(pub); if (!k) { k = await subtle.importKey('raw', unb64u(pub), ECDH, false, []); if (imported.size > 256) imported.clear(); imported.set(pub, k); } return k; };
const aad = (from, to, fromPub, toPub) => enc.encode(`${VERSION}\n${from}\n${to}\n${fromPub}\n${toPub}`);
const randomId = () => Array.from(globalThis.crypto.getRandomValues(new Uint8Array(16)), b => b.toString(16).padStart(2, '0')).join('');

/**
 * One member's private chats. send(to, env): the room's direct forward (host or session `dm.send`); me: this member's name; roomId;
 * pair/pub: chatPair(); identity: signs hellos in internet rooms (null in LAN rooms); verify(name, pub, sig) -> Promise<boolean>
 * (internet rooms: against the member's signed identity key; LAN rooms: () => true, pinning on first use is the protection).
 * onChange() after every change of conversations, peers or delivery state.
 */
export class PrivateChat {
  #pins = new Map(); #changed = new Map(); #keys = new Map(); #outbox = new Map(); #seen = new Set(); #chats = new Map(); #helloSent = new Set();
  constructor({ send, me, roomId, pair, pub, identity = null, verify = async () => true, onChange = () => {} }) { Object.assign(this, { send, me, roomId, pair, pub, identity, verify, onChange }); }
  async #hello(to, reply) { this.#helloSent.add(to); this.send(to, { k: 'hello', pub: this.pub, sig: this.identity ? await this.identity.sign(keyBytes(this.roomId, this.me, this.pub)) : '', reply }); }
  async #key(other) { let k = this.#keys.get(other); if (!k) { const secret = await subtle.deriveBits({ name: 'ECDH', public: await publicKey(other) }, this.pair.privateKey, 256);
    const hkdf = await subtle.importKey('raw', secret, 'HKDF', false, ['deriveKey']);
    k = await subtle.deriveKey({ name: 'HKDF', hash: 'SHA-256', salt: enc.encode(this.roomId), info: enc.encode(`${VERSION}\n${[this.pub, other].sort().join('\n')}`) }, hkdf, { name: 'AES-GCM', length: 256 }, false, ['encrypt', 'decrypt']);
    this.#keys.set(other, k); } return k; }
  #row(peer, row) { const list = this.#chats.get(peer) ?? []; list.push(row); if (list.length > MAX_KEPT) list.shift(); this.#chats.set(peer, list); }
  /** Encrypts one message for `to` and queues it; it is sent now, or once `to`'s key arrives. Returns its id. */
  async write(to, text) {
    if (typeof text !== 'string' || !text.length || text.length > MAX_TEXT) throw Error(`Write a message of at most ${MAX_TEXT} characters`);
    if (to === this.me) throw Error('Choose another member');
    if (this.#changed.has(to)) throw Error(`${to}'s private chat key changed. Compare your safety number with ${to}, then accept the new key`);
    if (this.#outbox.size >= MAX_OUTBOX) throw Error('Too many messages wait for delivery');
    const id = randomId(), row = { id, from: this.me, to, at: Date.now(), text, state: 'waiting' };
    this.#outbox.set(id, { to, text, at: row.at, env: null }); this.#row(to, row); this.onChange();
    await this.flush();
    return id;
  }
  /** Sends what waits: a hello to members whose key is unknown, sealed messages to the others. Call after a (re)join or presence change. */
  async flush() {
    for (const [id, o] of this.#outbox) {
      const theirs = this.#pins.get(o.to);
      if (!theirs) { if (!this.#helloSent.has(o.to)) await this.#hello(o.to, false); continue; }
      if (this.#changed.has(o.to)) continue;
      if (!o.env) {
        const body = JSON.stringify({ text: o.text, at: o.at }), padded = body + ' '.repeat((PAD - (enc.encode(body).length % PAD)) % PAD), iv = globalThis.crypto.getRandomValues(new Uint8Array(12));
        const ct = new Uint8Array(await subtle.encrypt({ name: 'AES-GCM', iv, additionalData: aad(this.me, o.to, this.pub, theirs) }, await this.#key(theirs), enc.encode(padded)));
        o.env = { k: 'msg', id, from: this.pub, to: theirs, iv: b64u(iv), ct: b64u(ct) };
      }
      this.send(o.to, o.env);
    }
  }
  /** A connection was (re)established: hellos may need resending, then everything unacknowledged goes again. */
  reconnected() { this.#helloSent.clear(); return this.flush(); }
  /** One forwarded envelope; `from` is the sender's name as the coordinator authenticated it. Malformed or forged input is ignored. */
  async receive(from, env) {
    if (typeof from !== 'string' || from === this.me || !validEnvelope(env)) return;
    if (env.k === 'hello') {
      if (!await this.verify(from, env.pub, env.sig).catch(() => false)) return;
      const pinned = this.#pins.get(from);
      if (pinned === undefined) this.#pins.set(from, env.pub); else if (pinned !== env.pub) this.#changed.set(from, env.pub);
      if (!env.reply) await this.#hello(from, true);
      this.onChange(); return this.flush();
    }
    if (env.k === 'ack') { const o = this.#outbox.get(env.id); if (o?.to === from) { this.#outbox.delete(env.id); const r = this.#chats.get(from)?.find(x => x.id === env.id); if (r) r.state = 'delivered'; this.onChange(); } return; }
    // k === 'msg': always acknowledged (a resend after a lost ack must not stay pending), shown once
    if (env.to !== this.pub) return; // sealed for an older key of ours: the sender resends after our hello
    let row = { id: env.id, from, to: this.me, at: Date.now() };
    try {
      if (this.#pins.get(from) !== env.from) throw Error('sent with a key you have not accepted');
      const plain = await subtle.decrypt({ name: 'AES-GCM', iv: unb64u(env.iv), additionalData: aad(from, this.me, env.from, this.pub) }, await this.#key(env.from), unb64u(env.ct));
      const { text, at } = JSON.parse(dec.decode(plain)); if (typeof text !== 'string' || text.length > MAX_TEXT) throw Error('malformed');
      row = { ...row, text, sentAt: Number.isFinite(at) ? at : undefined };
    } catch (error) { if (!/accepted/.test(error.message)) return; row.error = `This message cannot be read (${error.message})`; } // a damaged message is not acknowledged: the sender keeps it
    this.send(from, { k: 'ack', id: env.id });
    if (this.#seen.has(env.id)) return; this.#seen.add(env.id); if (this.#seen.size > MAX_KEPT * 4) this.#seen.clear();
    this.#row(from, row); this.onChange();
  }
  /** Accept `name`'s newer key after comparing the new safety number; waiting messages to `name` are sealed again for it. */
  accept(name) {
    const pub = this.#changed.get(name); if (!pub) return false;
    this.#pins.set(name, pub); this.#changed.delete(name);
    for (const o of this.#outbox.values()) if (o.to === name) o.env = null;
    this.onChange(); this.flush(); return true;
  }
  /** Members this one can write to, with safety numbers; `changed`: a newer key waits for accept(). */
  async peers() { return Promise.all([...this.#pins].map(async ([name, pub]) => ({ name, safety: await safetyNumber(this.pub, this.#changed.get(name) ?? pub), changed: this.#changed.has(name) }))); }
  /** {peer: [{id, from, to, at, text, state?} | {..., error}]}, oldest first; state 'waiting' or 'delivered' on this member's own messages. */
  conversations() { return Object.fromEntries([...this.#chats].map(([peer, rows]) => [peer, rows.map(r => ({ ...r }))])); }
}
