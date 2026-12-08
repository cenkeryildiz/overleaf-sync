// SPDX-License-Identifier: AGPL-3.0-only
// SU-09 in memory: chat, comments and tracked changes (review.mjs) converge in LAN rooms (lan-host/lan-guest over the sealed room)
// and internet rooms (p2p-room.mjs over fake WebRTC), across reconnects and a coordinator handover; presence does not flicker;
// edit-to-peer latency is recorded in both harnesses. Loopback only; no network, no storage.
// Run: node --test test/review.test.mjs
import test from 'node:test';
import assert from 'node:assert/strict';
import { isDeepStrictEqual } from 'node:util';
import { startHost } from '../runtime/chrome-extension/lan-host.mjs';
import { joinSession } from '../runtime/chrome-extension/lan-guest.mjs';
import { createInternetRoom, joinInternetRoom } from '../runtime/chrome-extension/p2p-room.mjs';
import { memorySignaling, mqttSignaling } from '../runtime/chrome-extension/p2p-signal.mjs';
import { identityStore } from '../runtime/chrome-extension/p2p-identity.mjs';
import { clean, fold, anchorNow, ReviewLog, ReviewReplica, LIMITS } from '../runtime/chrome-extension/review.mjs';
import { RTC } from './p2p-fake-rtc.mjs';

const tick = () => new Promise(resolve => setImmediate(resolve));
const until = async (check, what = 'condition', ms = 20000) => { const end = Date.now() + ms; while (!(await check())) { if (Date.now() > end) throw Error('Timed out: ' + what); await tick(); } };
const sleep = ms => new Promise(resolve => setTimeout(resolve, ms));
const enc = s => new TextEncoder().encode(s), b64 = bytes => Buffer.from(bytes).toString('base64');
const same = views => { const [first, ...rest] = views.map(v => v()); return rest.every(other => isDeepStrictEqual(other, first)); };
const CID = (n = 1) => String(n).padStart(32, '0'), id = (n, c = 1) => `${CID(c)}.r${n}`;
const anchor = { path: 'main.tex', v: 0, from: 0, to: 5 };

// ---- the pure pieces -------------------------------------------------------------------------------------------------------
test('review items: unknown kinds, oversize text, broken anchors and ill-formed strings are refused; unknown fields are dropped', () => {
  assert.deepEqual(clean({ k: 'chat', text: 'hi', extra: 1 }), { k: 'chat', text: 'hi' });
  for (const bad of [null, {}, { k: 'nope' }, { k: 'chat', text: '' }, { k: 'chat', text: 'x'.repeat(LIMITS.text + 1) }, { k: 'chat', text: '\ud800' },
    { k: 'comment', ...anchor, to: -1, text: 'a' }, { k: 'comment', ...anchor, from: 6, text: 'a' }, { k: 'comment', ...anchor, v: 1.5, text: 'a' }, { k: 'comment', ...anchor, path: '', text: 'a' },
    { k: 'reply', to: 'x', text: 'a' }, { k: 'resolve', to: id(1), on: 'yes' }, { k: 'track', ...anchor, old: '', text: '' }, { k: 'decide', to: id(1) }]) assert.throws(() => clean(bad), /Malformed/, JSON.stringify(bad));
});

test('fold: replies attach wherever they sit, resolve takes the last word, a decision the first, only authors withdraw', () => {
  const e = (seq, by, item, n = seq) => ({ seq, id: id(n, by === 'Bo' ? 2 : 1), by, at: 1000 + seq, ...clean(item) });
  const log = [
    e(1, 'Ada', { k: 'reply', to: id(2), text: 'early reply' }),            // its comment comes later in the log
    e(2, 'Ada', { k: 'comment', ...anchor, text: 'why?' }),
    e(3, 'Bo', { k: 'resolve', to: id(2), on: true }), e(4, 'Ada', { k: 'resolve', to: id(2), on: false }),
    e(5, 'Ada', { k: 'track', ...anchor, old: 'hello', text: 'hi' }),
    e(6, 'Bo', { k: 'decide', to: id(5), accept: true }), e(7, 'Ada', { k: 'decide', to: id(5), accept: false }),
    e(8, 'Bo', { k: 'remove', to: id(2) }),                                  // not the author: ignored
    e(9, 'Ada', { k: 'chat', text: 'hello' }), e(10, 'Ada', { k: 'reply', to: id(99), text: 'dangling' }),
  ];
  const v = fold(log);
  assert.equal(v.comments.length, 1); assert.deepEqual(v.comments[0].replies.map(r => r.text), ['early reply']); assert.equal(v.comments[0].resolved, false);
  assert.equal(v.changes[0].state, 'accepted'); assert.equal(v.changes[0].decidedBy, 'Bo'); assert.deepEqual(v.chat.map(c => c.text), ['hello']);
  const gone = fold([...log, e(11, 'Ada', { k: 'remove', to: id(2) })]); assert.equal(gone.comments.length, 0);
});

test('anchors follow the shared document log: inserts and deletes before, inside and after the range', () => {
  const log = [{ v: 1, ops: [{ p: 0, i: 'abc' }] }, { v: 2, ops: [{ p: 6, i: 'XY' }] }, { v: 3, ops: [{ p: 1, d: 'bc' }] }, { v: 0, ops: [{ p: 0, i: 'old' }] }];
  assert.deepEqual(anchorNow({ v: 0, from: 2, to: 6 }, log), { from: 3, to: 9 }); // only entries after the anchor's version apply; the v 0 entry is ignored
});

test('review log: duplicates are ignored, a client id belongs to one author, the limit refuses, a seed stops at its first bad entry', () => {
  const log = new ReviewLog(), a = log.add('Ada', id(1), { k: 'chat', text: 'one' });
  assert.equal(a.seq, 1); assert.equal(log.add('Ada', id(1), { k: 'chat', text: 'again' }), null); assert.equal(log.entries.length, 1);
  assert.throws(() => log.add('Bo', id(2), { k: 'chat', text: 'x' }), /another participant/);
  assert.throws(() => log.add('Ada', 'bad', { k: 'chat', text: 'x' }), /Malformed/);
  const seeded = new ReviewLog([...log.entries, { ...log.entries[0], seq: 2, id: id(2), k: 'nope' }, { ...log.entries[0], seq: 3, id: id(3) }]);
  assert.equal(seeded.entries.length, 1); assert.equal(seeded.add('Ada', id(2), { k: 'chat', text: 'two' }).seq, 2);
  const small = new ReviewLog(); for (let i = 1; i <= LIMITS.entries; i++) small.entries.push({ seq: i }); // shortcut for the limit check only
  assert.throws(() => small.add('Ada', id(1, 9), { k: 'chat', text: 'x' }), e => e.code === 'full');
  const pages = new ReviewLog(); for (let i = 1; i <= 30; i++) pages.add('Ada', id(i), { k: 'chat', text: 'x'.repeat(7000) });
  const all = pages.pages(0, null), tail = pages.pages(20, pages.entries[19].id), reset = pages.pages(20, 'other');
  assert.ok(all.length > 1 && all.every((p, i) => p.first === (i === 0) && p.done === (i === all.length - 1))); assert.equal(all.flatMap(p => p.entries).length, 30);
  assert.deepEqual(tail.flatMap(p => p.entries).map(e => e.seq), [21, 22, 23, 24, 25, 26, 27, 28, 29, 30]); assert.equal(tail[0].reset, false); assert.equal(reset[0].reset, true);
});

test('replica: a gap triggers a sync, a reset page replaces the log, own items missing from the new log are resent once', async () => {
  const sent = [], r = new ReviewReplica({ cid: CID(1) }), log = new ReviewLog();
  r.attach(m => sent.push(m)); await tick();
  assert.deepEqual(sent.shift(), { t: 'review', k: 'sync', have: 0, at: null });
  const mine = r.submit({ k: 'chat', text: 'mine' }); await tick(); assert.equal(sent.shift().id, mine); assert.deepEqual(r.pending, [mine]);
  const theirs = log.add('Ada', id(1, 2), { k: 'chat', text: 'theirs' }), later = log.add('Ada', id(2, 2), { k: 'chat', text: 'later' });
  r.receive({ k: 'entry', entry: later }); await tick(); assert.equal(sent.shift().k, 'sync'); // seq 2 before seq 1
  for (const page of log.pages(0, null)) r.receive(page); await tick();
  assert.deepEqual(r.entries.map(e => e.id), [theirs.id, later.id]); assert.equal(sent.length, 1); assert.equal(sent[0].id, mine); sent.length = 0; // the new coordinator never saw it
  for (const page of log.pages(0, 'unrelated history')) r.receive(page); await tick();
  assert.equal(r.entries.length, 2); assert.equal(sent.length, 1);
  r.receive({ k: 'refused', id: mine, reason: 'full' }); assert.deepEqual(r.pending, []);
});

// ---- LAN rooms --------------------------------------------------------------------------------------------------------------
function relay() { // as test/lan-native.test.mjs: frames forwarded in memory; cut() drops a connection on both ends
  const listeners = new Set(), sockets = new Map(); let next = 1;
  const emit = event => setImmediate(() => { for (const listener of listeners) listener(event); });
  const helper = {
    call: async (op, args) => { if (op === 'open') return { port: 4242 }; if (op === 'drop') sockets.get(args.peer)?.deliverClose(); return {}; },
    send: m => { if (m.op === 'send') { const s = sockets.get(m.peer); if (s && !s.dead && !s.mute) setImmediate(() => s.onmessage?.({ data: Uint8Array.from(Buffer.from(m.data, 'base64')).buffer })); } },
    subscribe: l => { listeners.add(l); return () => listeners.delete(l); }, close: () => {},
  };
  class Socket {
    constructor(url) { this.url = url; this.peer = next++; sockets.set(this.peer, this); this.dead = false; setImmediate(() => { emit({ ev: 'peer', peer: this.peer }); this.onopen?.(); }); }
    send(bytes) { if (!this.dead) emit({ ev: 'data', peer: this.peer, data: b64(bytes) }); }
    close() { if (!this.dead) { this.dead = true; emit({ ev: 'gone', peer: this.peer }); } }
    deliverClose() { if (!this.dead) { this.dead = true; setImmediate(() => this.onclose?.()); } }
    cut() { if (!this.dead) { this.dead = true; emit({ ev: 'gone', peer: this.peer }); setImmediate(() => this.onclose?.()); } }
  }
  return { helper, Socket, sockets };
}
async function lan(options = {}) {
  const r = relay(), store = new Map([['main.tex', 'hello\n']]), lists = [];
  const source = { tree: () => ({ main: 'main.tex', docs: [...store.keys()], files: [...store].map(([path, c]) => ({ path, bytes: enc(c) })) }), text: path => store.has(path) ? { text: store.get(path), version: 0 } : null, persist: () => {} };
  const host = await startHost({ helper: r.helper, source, onPeers: names => lists.push(names), ...options });
  const guests = {}, sockets = {};
  const join = async (username, extra = {}) => {
    const before = new Set(r.sockets.keys());
    const ctl = await joinSession({ link: host.link, passcode: host.passcode, username, WebSocketImpl: r.Socket, retries: [5, 5, 5, 5, 5], ...extra });
    sockets[username] = r.sockets.get([...r.sockets.keys()].find(k => !before.has(k))); return (guests[username] = ctl);
  };
  return { r, host, join, guests, sockets, lists };
}
const texts = view => ({ chat: view.chat.map(c => c.text), comments: view.comments.map(c => [c.text, c.resolved, c.replies.map(x => x.text)]), changes: view.changes.map(c => [c.old, c.text, c.state]) });

test('SU-09 LAN: chat, comments, replies, resolve and tracked changes converge for the owner and two participants; permissions are enforced by the owner', async () => {
  const { host, join } = await lan({ permission: ({ name, action }) => !(name === 'Bob' && action === 'edit') });
  const ada = await join('Ada'), bob = await join('Bob'), views = [() => host.review.view(), () => ada.review.view(), () => bob.review.view()];
  bob.review.submit({ k: 'chat', text: 'hi all' });
  const comment = ada.review.submit({ k: 'comment', ...anchor, text: 'is this right?' });
  await until(() => same(views) && host.review.view().comments.length === 1);
  host.review.submit({ k: 'reply', to: comment, text: 'yes' });
  bob.review.submit({ k: 'resolve', to: comment, on: true });
  const change = ada.review.submit({ k: 'track', ...anchor, old: 'hello', text: 'hi' });
  await until(() => same(views) && host.review.view().changes.length === 1 && host.review.view().comments[0].replies.length === 1);
  const denied = bob.review.submit({ k: 'decide', to: change, accept: true }); // Bob may chat and comment, not decide
  host.review.submit({ k: 'decide', to: change, accept: true });
  await until(() => same(views) && host.review.view().changes[0].state === 'accepted' && bob.review.pending.length === 0);
  assert.deepEqual(texts(host.review.view()), { chat: ['hi all'], comments: [['is this right?', true, ['yes']]], changes: [['hello', 'hi', 'accepted']] });
  assert.equal(host.review.view().changes[0].decidedBy, 'Owner'); assert.ok(!host.review.entries().some(e => e.id === denied));
  assert.deepEqual(host.review.view().chat[0], ada.review.view().chat[0]); assert.equal(host.review.view().chat[0].by, 'Bob'); // attributed by the coordinator, not claimed
  assert.throws(() => bob.review.submit({ k: 'chat', text: '' }), /Malformed/);
});

test('SU-09 LAN: a participant that lost its connection keeps writing; on resume nothing is lost or doubled, in either direction', async () => {
  const { host, join, sockets } = await lan(), lost = [];
  const ada = await join('Ada', { onLost: () => lost.push(1) }), bob = await join('Bob'), views = [() => host.review.view(), () => ada.review.view(), () => bob.review.view()];
  ada.review.submit({ k: 'chat', text: 'before' }); await until(() => same(views) && bob.review.view().chat.length === 1);
  sockets.Ada.mute = true; ada.review.submit({ k: 'chat', text: 'sent, acknowledgement lost' }); // the owner commits it; the entry never reaches Ada
  await until(() => host.review.view().chat.length === 2); sockets.Ada.cut();
  await until(() => ada.state === 'lost'); ada.review.submit({ k: 'chat', text: 'typed while away' }); bob.review.submit({ k: 'chat', text: 'meanwhile' }); host.review.submit({ k: 'chat', text: 'owner meanwhile' });
  await until(() => ada.state === 'live' && same(views) && host.review.view().chat.length === 5 && ada.review.pending.length === 0, 'resumed and converged');
  const chat = host.review.view().chat.map(c => c.text).sort();
  assert.deepEqual(chat, ['before', 'meanwhile', 'owner meanwhile', 'sent, acknowledgement lost', 'typed while away']); assert.equal(lost.length, 1);
});

test('SU-09 LAN presence: a reconnect does not remove and re-add the participant; leaving does; a participant that never returns is removed after the grace', async () => {
  const { host, join, sockets, lists } = await lan({ presenceGrace: 150 }), seen = [];
  const bob = await join('Bob'), cy = await join('Cy', { onPresence: names => seen.push(names), retries: [5, 5, 5, 5, 5] });
  await until(() => seen.some(n => n.includes('Bob')));
  const mark = seen.length, hostMark = lists.length; sockets.Bob.cut();
  await until(() => bob.state === 'live' && seen.length > mark, 'Bob back');
  await sleep(250); // past the grace: a re-added Bob must not be removed again
  assert.ok(seen.slice(mark).length > 0 && seen.slice(mark).every(n => n.includes('Bob')), `Cy never sees Bob missing: ${JSON.stringify(seen.slice(mark))}`);
  assert.ok(lists.slice(hostMark).every(n => n.includes('Bob')), 'the owner never sees Bob missing');
  const cut = seen.length; bob.leave(); await until(() => seen.length > cut && !seen.at(-1).includes('Bob')); // an explicit leave is not a loss
  const dee = await join('Dee', { retries: [] }), away = seen.length; sockets.Dee.cut(); await until(() => dee.state === 'lost');
  await until(() => seen.length > away && seen.at(-1).includes('Dee'), 'Dee still listed during the grace');
  await until(() => !seen.at(-1).includes('Dee'), 'Dee removed after the grace', 2000); assert.equal(host.away().length, 1);
  void cy;
});

// ---- internet rooms ---------------------------------------------------------------------------------------------------------
function computer(hub) {
  const pcs = new Set(), endpoints = new Set();
  const Rtc = class extends RTC { constructor(c) { super(c); pcs.add(this); } };
  return { RTC: Rtc, signaling: { async open(o) { const e = await hub.open(o); endpoints.add(e); return e; } }, identities: identityStore({ memory: true }), crash() { for (const e of endpoints) e.close(); for (const p of pcs) p.close(); } };
}
const project = text => { const files = new Map([['main.tex', enc(text)]]); return { tree: () => ({ main: 'main.tex', docs: ['main.tex'], folders: [], files: [...files].map(([path, bytes]) => ({ path, bytes })) }), text: path => path === 'main.tex' ? { text, version: 0 } : null, persist: () => {}, apply: () => {} }; };
/** Ada owns and coordinates; Bo (copy) is the pre-elected successor; `others` are online members. lists[name]: the presence lists that member received. */
async function room(others, { hub = memorySignaling(), make = () => computer(hub), events = {} } = {}) {
  const pcs = { Ada: make() }, rooms = {}, lists = { Ada: [] };
  rooms.Ada = await createInternetRoom({ source: project('start\n'), username: 'Ada', ...pcs.Ada, events: { onPeers: n => lists.Ada.push([...n]), ...events.Ada } });
  for (const name of ['Bo', ...others]) { pcs[name] = make(); lists[name] = []; rooms[name] = await joinInternetRoom({ link: rooms.Ada.link, passcode: rooms.Ada.passcode, username: name, ...pcs[name], events: { onPeers: n => lists[name].push([...n]), ...events[name] } }); }
  await until(() => rooms.Ada.members.length === 2 + others.length, 'members added');
  await rooms.Ada.setRole(rooms.Ada.members.find(m => m.name === 'Bo').key, 'copy');
  await until(() => Object.values(rooms).every(r => r.members.find(m => m.name === 'Bo')?.role === 'copy'), 'roles seen');
  await sleep(20); // the succession list announced after the role change
  return { pcs, rooms, lists };
}
const close = async rooms => { for (const r of Object.values(rooms)) await r.leave().catch(() => {}); };

test('SU-09 internet: review items survive a coordinator crash; an entry only one member saw and an item typed during the outage land exactly once; presence does not flicker', async () => {
  const { pcs, rooms, lists } = await room(['Cy', 'Dee']), { Ada, Bo, Cy, Dee } = rooms, views = [Bo, Cy, Dee].map(r => () => r.review.view());
  Ada.review.submit({ k: 'chat', text: 'from Ada' });
  const comment = Bo.review.submit({ k: 'comment', ...anchor, text: 'check this' });
  await until(() => Dee.review.view().comments.length === 1 && Cy.review.view().chat.length === 1);
  Dee.review.submit({ k: 'reply', to: comment, text: 'checked' });
  const change = Cy.review.submit({ k: 'track', ...anchor, old: 'start', text: 'begin' });
  await until(() => [Ada, Bo, Cy, Dee].every(r => r.review.view().changes.length === 1 && r.review.view().comments[0].replies.length === 1), 'first round');
  // Ada's coordinator sends Cy's next item to Dee only, then the computer is gone: Cy never gets its own entry back, Bo never sees it.
  const coordRoom = Ada.host.room, { broadcast } = coordRoom, dee = Ada.host.participants().find(p => p.id === Dee.me).peer; let armed = true;
  coordRoom.broadcast = (m, except) => { if (armed && m.t === 'review' && m.k === 'entry' && m.entry.by === 'Cy') { armed = false; setTimeout(() => pcs.Ada.crash(), 30); return coordRoom.sendTo(dee, m); } return broadcast.call(coordRoom, m, except); };
  const { open } = pcs.Dee.signaling; pcs.Dee.signaling.open = async o => { await sleep(1500); return open(o); }; // Dee reaches the successor after Cy: Cy's first list must still show Dee
  const crashMark = Object.fromEntries(Object.keys(lists).map(n => [n, lists[n].length]));
  Cy.review.submit({ k: 'chat', text: 'seen by Dee only' });
  await until(() => !armed && Dee.review.view().chat.length === 2, 'Dee saw it');
  Cy.review.submit({ k: 'chat', text: 'typed in the outage' });
  await until(() => Bo.role === 'coordinator' && Cy.epoch === 2 && Dee.epoch === 2, 'Bo takes over', 30000);
  Dee.review.submit({ k: 'decide', to: change, accept: true });
  await until(() => same(views) && Bo.review.view().changes[0].state === 'accepted' && Bo.review.view().chat.length === 3 && Cy.review.pending.length === 0 && Dee.review.pending.length === 0, 'converged on Bo', 30000);
  assert.deepEqual(Bo.review.view().chat.map(c => c.text).sort(), ['from Ada', 'seen by Dee only', 'typed in the outage']);
  assert.deepEqual(texts(Bo.review.view()).comments, [['check this', false, ['checked']]]); assert.equal(Bo.review.view().changes[0].decidedBy, 'Dee');
  assert.equal(Bo.review.view().comments[0].replies[0].by, 'Dee'); assert.equal(Bo.review.view().chat.find(c => c.text === 'typed in the outage').by, 'Cy');
  // Presence: after the crash Cy never saw Bo or Dee missing, and the new coordinator never listed Dee as absent either.
  for (const name of ['Cy', 'Dee']) { const after = lists[name].slice(crashMark[name]); assert.ok(after.length > 0, `${name} heard a presence list`); for (const n of after) assert.ok(n.includes(name === 'Cy' ? 'Dee' : 'Cy') && n.includes('Bo'), `${name} saw ${JSON.stringify(n)}`); }
  await close({ Bo, Cy, Dee }); await Ada.leave();
});

// ---- edit-to-peer latency (recorded; not a network claim) -----------------------------------------------------------------
const pct = (xs, q) => { const s = [...xs].sort((a, b) => a - b); return s[Math.min(s.length - 1, Math.ceil(s.length * q) - 1)]; };
const row = (label, xs) => `${label}: n=${xs.length} p50 ${pct(xs, 0.5).toFixed(2)} ms, p95 ${pct(xs, 0.95).toFixed(2)} ms, max ${Math.max(...xs).toFixed(2)} ms`;
/** `count` sequential edits; each one's time from submission to its arrival at the other peer (the callback's own clock). */
async function latency(count, { send, arrived }, version = 0) {
  const out = [];
  for (let i = 0; i < count; i++) {
    const token = `<${i}>`, t0 = performance.now(); version = (await send(token, version)) + 1;
    await until(() => arrived.has(token), `edit ${i} arrives`); out.push(arrived.get(token) - t0);
  }
  return out;
}
const COUNT = Number(process.env.REVIEW_LATENCY_EDITS ?? 200);
test('SU-09 latency, LAN harness (in-memory relay, sealed room): edit to peer', async () => {
  let arrived = new Map();
  const { host, join } = await lan(), bob = await join('Bob', { onRemote: (_, e) => { for (const c of e.op) if (c.i) arrived.set(c.i, performance.now()); } }), ada = await join('Ada');
  await bob.join('main.tex'); await ada.join('main.tex');
  const viaHost = await latency(COUNT, { arrived, send: (tok, v) => ada.edit('main.tex', { op: [{ p: 0, i: tok }], v }) });
  arrived = new Map(); // the owner's own document stands at the version the participants left it
  const fromHost = await latency(COUNT, { arrived, send: (tok, v) => host.edit('main.tex', { op: [{ p: 0, i: tok }], v }) }, host.join('main.tex').v);
  console.log(`SU-09 LAN in-memory ${row('participant -> participant (2 hops)', viaHost)}`); console.log(`SU-09 LAN in-memory ${row('owner -> participant (1 hop)', fromHost)}`);
  assert.equal(viaHost.length, COUNT); assert.equal(host.text('main.tex').split('<').length - 1, 2 * COUNT);
});

const latencyFinder = () => { // as test/p2p-stage4.test.mjs: three in-process MQTT brokers delaying every finder message by RTT/2 (the data channels stay in memory)
  const subs = new Map(), delay = () => 150 + Math.random() * 250;
  const len = b => { let n = 0, m = 1, i = 1; for (; ; i++) { n += (b[i] & 127) * m; m *= 128; if (!(b[i] & 128)) break; } return [n, i + 1]; };
  return () => {
    const pcs = new Set();
    class Socket {
      #up = 0; #down = 0;
      constructor(url) { this.url = url; this.bufferedAmount = 0; this.#later('down', 5, () => this.onopen?.()); }
      #later(way, hops, fn) { const at = Math.max(way === 'up' ? this.#up : this.#down, Date.now() + hops * delay()); if (way === 'up') this.#up = at; else this.#down = at; setTimeout(() => { if (!this.closed) fn(); }, at - Date.now()); }
      reply(bytes) { const b = Uint8Array.from(bytes); this.#later('down', 1, () => this.onmessage?.({ data: b.buffer })); }
      send(bytes) {
        const copy = Uint8Array.from(bytes);
        this.#later('up', 1, () => {
          const [, at] = len(copy), type = copy[0] >> 4, topics = subs.get(this.url) ?? subs.set(this.url, new Map()).get(this.url);
          if (type === 1) this.reply([0x20, 2, 0, 0]);
          else if (type === 8) { const n = (copy[at + 2] << 8) | copy[at + 3]; this.topic = Buffer.from(copy.subarray(at + 4, at + 4 + n)).toString(); (topics.get(this.topic) ?? topics.set(this.topic, new Set()).get(this.topic)).add(this); this.reply([0x90, 3, 0, 1, 0]); }
          else if (type === 3) for (const s of topics.get(this.topic) ?? []) if (!s.closed) s.reply(copy);
        });
      }
      close() { if (this.closed) return; this.closed = true; subs.get(this.url)?.get(this.topic)?.delete(this); setImmediate(() => this.onclose?.()); }
    }
    return { RTC: class extends RTC { constructor(c) { super(c); pcs.add(this); } }, signaling: mqttSignaling({ brokers: ['wss://b1', 'wss://b2', 'wss://b3'], Socket }), identities: identityStore({ memory: true }), crash() { for (const p of pcs) p.close(); } };
  };
};
for (const [label, options] of [['in-memory finder', {}], ['finder with 300-800 ms round trips', { make: latencyFinder() }]]) test(`SU-09 latency, internet harness (${label}, fake WebRTC): edit to peer`, { timeout: 600_000 }, async () => {
  const arrived = new Map(), mark = (_, e) => { for (const c of e.op) if (c.i) arrived.set(c.i, performance.now()); };
  const { rooms } = await room(['Cy'], { ...options, events: { Cy: { onRemote: mark } } });
  await rooms.Bo.join('main.tex'); await rooms.Cy.join('main.tex'); await rooms.Ada.join('main.tex');
  const viaCoordinator = await latency(COUNT, { arrived, send: (tok, v) => rooms.Bo.edit('main.tex', { op: [{ p: 0, i: tok }], v }) });
  console.log(`SU-09 internet ${label} ${row('member -> member (2 hops, data path in memory)', viaCoordinator)}`);
  assert.equal(viaCoordinator.length, COUNT);
  await close(rooms);
});
