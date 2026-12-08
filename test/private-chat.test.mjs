// SPDX-License-Identifier: AGPL-3.0-only
// Private chat (private-chat.mjs): end-to-end encrypted, kept only by the two members, forwarded but never stored by the coordinator.
import test from 'node:test';
import assert from 'node:assert/strict';
import { PrivateChat, chatPair, keyBytes, safetyNumber, validEnvelope } from '../runtime/chrome-extension/private-chat.mjs';
import { newIdentity, verify } from '../runtime/chrome-extension/p2p-identity.mjs';
import { startHost } from '../runtime/chrome-extension/lan-host.mjs';
import { joinSession } from '../runtime/chrome-extension/lan-guest.mjs';

const ROOM = 'AAAAAAAAAAAAAAAAAAAAAA', tick = () => new Promise(r => setImmediate(r));
const until = async (check, what = 'condition', ms = 10000) => { const end = Date.now() + ms; while (!(await check())) { if (Date.now() > end) throw Error('Timed out: ' + what); await tick(); } };

/** A coordinator stand-in: forwards to the named member only, records every envelope, keeps nothing else; `down` drops members. */
function router() {
  const members = new Map(), wire = [], down = new Set();
  const forward = (from, to, env) => { assert.ok(validEnvelope(env), 'only valid envelopes are sent'); wire.push({ from, to, env: structuredClone(env) }); if (!down.has(to)) setImmediate(() => members.get(to)?.receive(from, structuredClone(env))); };
  return { wire, down, forward, async member(name, extra = {}) { const { pair, pub } = await chatPair(); const chat = new PrivateChat({ send: (to, env) => forward(name, to, env), me: name, roomId: ROOM, pair, pub, ...extra }); members.set(name, chat); return chat; } };
}
const texts = (chat, peer) => (chat.conversations()[peer] ?? []).map(r => r.text ?? r.error);

test('two members chat privately: keys are exchanged on first use, messages are delivered once and acknowledged, a third member gets nothing', async () => {
  const r = router(), ada = await r.member('Ada'), bob = await r.member('Bob'), cy = await r.member('Cy');
  await ada.write('Bob', 'meet at 5? 🙂'); // Bob's key is unknown yet: a hello goes first, the message follows his reply
  await until(() => texts(bob, 'Ada').length === 1 && ada.conversations().Bob[0].state === 'delivered', 'delivered');
  await bob.write('Ada', 'yes');
  await until(() => texts(ada, 'Bob').length === 2);
  assert.deepEqual(texts(ada, 'Bob'), ['meet at 5? 🙂', 'yes']); assert.deepEqual(texts(bob, 'Ada'), ['meet at 5? 🙂', 'yes']);
  assert.deepEqual(cy.conversations(), {}); assert.ok(r.wire.every(w => w.to !== 'Cy' && w.from !== 'Cy'), 'nothing reaches a third member');
  // the coordinator only ever handled sealed envelopes: no text, lengths rounded to 256 bytes of plaintext
  const seen = JSON.stringify(r.wire); assert.ok(!seen.includes('meet') && !seen.includes('yes"') && !seen.includes('🙂'));
  const sizes = r.wire.filter(w => w.env.k === 'msg').map(w => Buffer.from(w.env.ct, 'base64url').length - 16);
  assert.ok(sizes.length === 2 && sizes.every(n => n % 256 === 0), String(sizes));
  const [pa] = await ada.peers(), [pb] = await bob.peers(); assert.equal(pa.safety, pb.safety); assert.match(pa.safety, /^\d{5}( \d{5}){5}$/);
});

test('a message waits while the recipient is offline and is delivered after reconnecting; a replayed message shows once', async () => {
  const r = router(), ada = await r.member('Ada'), bob = await r.member('Bob');
  await ada.write('Bob', 'one'); await until(() => texts(bob, 'Ada').length === 1);
  r.down.add('Bob'); await ada.write('Bob', 'two'); await tick(); await tick();
  assert.equal(ada.conversations().Bob[1].state, 'waiting'); assert.equal(texts(bob, 'Ada').length, 1);
  r.down.delete('Bob'); await ada.reconnected();
  await until(() => texts(bob, 'Ada').length === 2 && ada.conversations().Bob[1].state === 'delivered');
  const msg = r.wire.filter(w => w.env.k === 'msg').at(-1); r.forward('Ada', 'Bob', msg.env); r.forward('Ada', 'Bob', msg.env); // replays
  await tick(); await tick(); await tick();
  assert.deepEqual(texts(bob, 'Ada'), ['one', 'two']);
});

test('a coordinator cannot read, alter or redirect: a substituted key is refused when hellos are signed, a damaged message is never accepted', async () => {
  const ids = { Ada: await newIdentity(), Bob: await newIdentity() }, keys = { Ada: ids.Ada.identity.key, Bob: ids.Bob.identity.key }; // as in the owner-signed member list
  const check = async (name, pub, sig) => verify(keys[name], sig, keyBytes(ROOM, name, pub));
  const r = router(), ada = await r.member('Ada', { identity: ids.Ada.identity, verify: check }), bob = await r.member('Bob', { identity: ids.Bob.identity, verify: check });
  const mallory = await chatPair(); // the coordinator's own key, announced as Bob's before Bob speaks
  await ada.receive('Bob', { k: 'hello', pub: mallory.pub, sig: '', reply: true });
  await ada.write('Bob', 'secret'); await until(() => texts(bob, 'Ada').length === 1);
  assert.ok(r.wire.filter(w => w.env.k === 'msg').every(w => w.env.to !== mallory.pub), 'never sealed for the substituted key');
  // tampering: a flipped ciphertext byte is neither shown nor acknowledged, so the sender keeps it
  const before = r.wire.length; const msg = r.wire.find(w => w.env.k === 'msg'), bad = structuredClone(msg.env); bad.id = 'f'.repeat(32);
  const ct = Buffer.from(bad.ct, 'base64url'); ct[0] ^= 1; bad.ct = ct.toString('base64url');
  await bob.receive('Ada', bad); assert.deepEqual(texts(bob, 'Ada'), ['secret']); assert.equal(r.wire.length, before, 'no acknowledgement');
  // a message relabelled as coming from someone else does not decrypt as that person
  await bob.receive('Cy', msg.env); assert.equal(bob.conversations().Cy, undefined);
});

test('a changed key is held until accepted; messages written meanwhile are refused, waiting ones are sealed again for the new key', async () => {
  const r = router(), ada = await r.member('Ada'); let bob = await r.member('Bob');
  await ada.write('Bob', 'one'); await until(() => texts(bob, 'Ada').length === 1);
  bob = await r.member('Bob'); await bob.reconnected(); r.down.add('Bob'); // Bob on a new computer: a new key
  await bob.write('Ada', 'new laptop'); r.down.delete('Bob');
  await until(async () => (await ada.peers())[0].changed, 'change noticed');
  await assert.rejects(ada.write('Bob', 'x'), /key changed/);
  const [{ safety }] = await ada.peers(); assert.equal(safety, (await bob.peers())[0].safety, 'the new safety number matches on both sides');
  assert.equal(ada.accept('Bob'), true); await ada.write('Bob', 'two');
  await until(() => texts(bob, 'Ada').includes('two'));
  await until(() => texts(ada, 'Bob').includes('new laptop'), 'his message was not lost'); // it was sealed for Ada's unchanged key and is accepted after the pin moved
});

test('the envelope check bounds everything the coordinator forwards', () => {
  assert.equal(validEnvelope({ k: 'hello', pub: 'x', sig: '', reply: false }), false);
  assert.equal(validEnvelope({ k: 'ack', id: 'nothex' }), false);
  assert.equal(validEnvelope({ k: 'msg', id: 'a'.repeat(32), from: 'A'.repeat(87), to: 'A'.repeat(87), iv: 'A'.repeat(16), ct: 'A'.repeat(20000) }), false);
  assert.equal(validEnvelope({ k: 'other' }), false); assert.equal(validEnvelope(null), false);
});

// ---- over a real LAN room: owner as coordinator, three participants ----------------------------------------------------------
const b64 = bytes => Buffer.from(bytes).toString('base64'), enc = s => new TextEncoder().encode(s);
function relay() {
  const listeners = new Set(), sockets = new Map(); let next = 1;
  const emit = event => setImmediate(() => { for (const listener of listeners) listener(event); });
  const helper = { call: async op => (op === 'open' ? { port: 4242 } : {}), send: m => { if (m.op === 'send') { const s = sockets.get(m.peer); if (s && !s.dead) setImmediate(() => s.onmessage?.({ data: Uint8Array.from(Buffer.from(m.data, 'base64')).buffer })); } },
    subscribe: l => { listeners.add(l); return () => listeners.delete(l); }, close: () => {} };
  class Socket {
    constructor(url) { this.url = url; this.peer = next++; sockets.set(this.peer, this); this.dead = false; setImmediate(() => { emit({ ev: 'peer', peer: this.peer }); this.onopen?.(); }); }
    send(bytes) { if (!this.dead) emit({ ev: 'data', peer: this.peer, data: b64(bytes) }); }
    close() { if (!this.dead) { this.dead = true; emit({ ev: 'gone', peer: this.peer }); } }
    cut() { if (!this.dead) { this.dead = true; emit({ ev: 'gone', peer: this.peer }); setImmediate(() => this.onclose?.()); } }
  }
  return { helper, Socket, sockets };
}

test('LAN room: participants and the owner chat privately through the owner, who forwards sealed envelopes and keeps none; it survives a reconnect', async () => {
  const r = relay(), store = new Map([['main.tex', 'hello\n']]), chats = {}, handled = [];
  const source = { tree: () => ({ main: 'main.tex', docs: [...store.keys()], files: [...store].map(([path, c]) => ({ path, bytes: enc(c) })) }), text: path => store.has(path) ? { text: store.get(path), version: 0 } : null, persist: () => {} };
  const make = async (name, transport) => { const { pair, pub } = await chatPair(); return (chats[name] = new PrivateChat({ send: (to, env) => transport().send(to, env), me: name, roomId: ROOM, pair, pub })); };
  const host = await startHost({ helper: r.helper, source, onDm: (from, env) => { handled.push(env.k); chats.Owner.receive(from, env); } });
  await make('Owner', () => host.dm);
  const sockets = {}, ctls = {};
  for (const name of ['Ada', 'Bob', 'Cy']) {
    const before = new Set(r.sockets.keys());
    await make(name, () => ctls[name].dm);
    ctls[name] = await joinSession({ link: host.link, passcode: host.passcode, username: name, WebSocketImpl: r.Socket, retries: [5, 5, 5, 5, 5], onDm: (from, env) => chats[name].receive(from, env), onResumed: () => chats[name].reconnected() });
    sockets[name] = r.sockets.get([...r.sockets.keys()].find(k => !before.has(k)));
  }
  await chats.Ada.write('Bob', 'private to Bob');
  await chats.Bob.write('Owner', 'private to the owner');
  await until(() => texts(chats.Bob, 'Ada').length === 1 && texts(chats.Owner, 'Bob').length === 1, 'delivered');
  assert.deepEqual(chats.Cy.conversations(), {}, 'Cy received nothing');
  assert.deepEqual(chats.Owner.conversations().Ada, undefined, 'the owner forwarded Ada→Bob without receiving it');
  assert.deepEqual(host.review.view().chat, [], 'nothing entered the shared log');
  // Bob loses his connection; Ada's next message waits and arrives after his session resumes
  sockets.Bob.cut(); await until(() => ctls.Bob.state === 'lost', 'lost');
  await chats.Ada.write('Bob', 'while you were away');
  await until(() => ctls.Bob.state === 'live', 'resumed'); await chats.Ada.reconnected();
  await until(() => texts(chats.Bob, 'Ada').length === 2 && chats.Ada.conversations().Bob[1].state === 'delivered', 'delivered after the reconnect');
  for (const c of Object.values(ctls)) c.leave?.(); await host.stop();
});
