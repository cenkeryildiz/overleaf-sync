// SPDX-License-Identifier: AGPL-3.0-only
// Stage 4 P2P-OWNER-01 / P2P-HANDOVER-01 in memory: signed member list rules, explicit merge plans, and whole rooms
// (p2p-room.mjs) over fake WebRTC and the in-process room finder: join, coordinator crash and takeover without lost or repeated
// edits, removal with passcode rotation, and reopening from a saved copy with nobody online. Loopback only; no network.
// Run: node --test test/p2p-stage4.test.mjs
import test from 'node:test';
import assert from 'node:assert/strict';
import { Membership } from '../runtime/chrome-extension/p2p-membership.mjs';
import { newIdentity, identityStore } from '../runtime/chrome-extension/p2p-identity.mjs';
import { planMerge, keepName } from '../runtime/chrome-extension/p2p-reconcile.mjs';
import { createInternetRoom, joinInternetRoom, reopenInternetRoom, STEP, LOSS, FILL_WINDOW } from '../runtime/chrome-extension/p2p-room.mjs';
import { memorySignaling, mqttSignaling } from '../runtime/chrome-extension/p2p-signal.mjs';
import { apply, transformX } from '../runtime/chrome-extension/lan-ot.mjs';
import { RTC } from './p2p-fake-rtc.mjs';

const ROOM = 'R'.repeat(22), enc = s => new TextEncoder().encode(s);
const tick = () => new Promise(resolve => setTimeout(resolve, 5));
const until = async (check, what = 'condition', ms = 20000) => { const end = Date.now() + ms; while (!(await check())) { if (Date.now() > end) throw Error('Timed out: ' + what); await tick(); } };

test('member list: owner changes verify everywhere; forged, superseded, replayed and competing documents are refused or freeze', async () => {
  const [{ identity: owner }, { identity: bo }, { identity: cy }] = await Promise.all([newIdentity(), newIdentity(), newIdentity()]);
  const m = await Membership.create(ROOM, owner, 'Ada');
  const peer = await Membership.load(ROOM, m.chain());
  const step = async doc => { assert.equal(await m.accept(doc), 'applied'); assert.equal(await peer.accept(doc), 'applied'); return doc; };
  await step(await m.setMember(owner, bo.key, 'Bo', 'online'));
  await step(await m.setMember(owner, cy.key, 'Cy', 'online'));
  await assert.rejects(m.setMember(owner, owner.key, 'Ada', 'online'), /owner keeps/);
  await assert.rejects(m.setMember(bo, bo.key, 'Bo', 'copy'), /Only the owner/);           // a coordinator cannot promote itself
  // A document signed by a member instead of the owner is forged, even with a correct chain position.
  const forged = await m.setMember(owner, bo.key, 'Bo', 'copy'); forged.s = await bo.sign(enc('x'));
  await assert.rejects(peer.accept(forged), /Forged/);
  const promoted = await step(await m.setMember(owner, bo.key, 'Bo', 'copy'));
  assert.equal(await peer.accept(promoted), 'known');                                         // replay of a held document
  await step(await m.setBackup(owner, bo.key));
  // Transfer needs the recipient's acceptance; the offer alone is not valid.
  const offer = await m.offerTransfer(owner, cy.key);
  await assert.rejects(peer.accept(offer), /Forged/);
  await step(await m.acceptTransfer(cy, offer));
  assert.equal(m.owner, cy.key); assert.equal(m.member(cy.key).role, 'copy');
  await assert.rejects(m.setMember(owner, bo.key, 'Bo', 'online'), /Only the owner/);         // the superseded owner
  // Backup claim (bo is still backup): only the backup may claim.
  await assert.rejects(m.claim(owner), /Only the backup/);
  const claim = await m.claim(bo);
  // Competing: the current owner (cy) signs a different document for the same number; whichever arrives second freezes.
  const rival = await m.setMember(cy, owner.key, 'Ada', 'online');
  await step(claim);
  assert.equal(m.owner, bo.key);
  assert.equal(await peer.accept(rival), 'conflict'); assert.equal(peer.frozen, true);
  await assert.rejects(peer.setMember(bo, cy.key, 'Cy', 'online'), /frozen/);
  // Removal: the removed member is no longer listed on any verifier.
  const fresh = await Membership.load(ROOM, m.chain()); await fresh.accept(await m.remove(bo, cy.key).then(async d => { await m.accept(d); return d; }));
  assert.equal(fresh.member(cy.key), null);
  await assert.rejects(Membership.load('S'.repeat(22), m.chain()), /another room/);
});

test('merge plan keeps both versions when both sides changed, takes one-sided changes and never drops a changed file', async () => {
  const hash = async s => [...new Uint8Array(await crypto.subtle.digest('SHA-256', enc(s)))].map(b => b.toString(16).padStart(2, '0')).join('');
  const base = { 'main.tex': await hash('m0'), 'a.tex': await hash('a0'), 'b.tex': await hash('b0'), 'c.tex': await hash('c0'), 'gone.tex': await hash('g0') };
  const mine = new Map([['main.tex', enc('m-mine')], ['a.tex', enc('a0')], ['b.tex', enc('b-mine')], ['new.tex', enc('n')], ['gone.tex', enc('g-mine')]]);
  const theirs = new Map([['main.tex', enc('m-room')], ['a.tex', enc('a-room')], ['b.tex', enc('b0')], ['c.tex', enc('c0')]]);
  const plan = await planMerge(base, mine, theirs);
  assert.deepEqual(plan.conflicts.map(c => [c.path, c.kind]), [['gone.tex', 'changed-deleted'], ['main.tex', 'both-changed']]);
  assert.equal(plan.conflicts[1].mine, 'main (my version).tex');
  assert.deepEqual(plan.take, [{ path: 'a.tex', from: 'theirs' }, { path: 'b.tex', from: 'mine' }, { path: 'new.tex', from: 'mine' }]);
  assert.deepEqual(plan.remove, ['c.tex']); // deleted here, unchanged in the room
  assert.deepEqual(plan.ops.map(o => [o.kind, o.path ?? o.from]), [['remove', 'b.tex'], ['put', 'b.tex'], ['remove', 'c.tex'], ['put', 'gone.tex'], ['put', 'main (my version).tex'], ['put', 'new.tex']]);
  assert.equal(keepName('fig/plot', new Set(['fig/plot (my version)'])), 'fig/plot (my version 2)');
});

// ---- whole rooms ------------------------------------------------------------------------------------------------------------
/** The native editor's client: one op in flight, local ops transform against remote ones (as test/lan-native.test.mjs). */
class Editor {
  constructor(room, path, state) { Object.assign(this, { room, path, text: state.text, version: state.v, inflight: null, pending: [] }); }
  submit(op) { this.text = apply(this.text, op); this.pending.push(op); this.#pump(); }
  remote(op, v) {
    assert.equal(v, this.version, 'remote update out of order');
    if (this.inflight) [this.inflight, op] = transformX(this.inflight, op);
    this.pending = this.pending.map(p => { let q; [q, op] = transformX(p, op); return q; });
    this.text = apply(this.text, op); this.version++;
  }
  #pump() {
    if (this.inflight || !this.pending.length) return;
    this.inflight = this.pending.shift();
    this.room.edit(this.path, { op: this.inflight, v: this.version }).then(applied => {
      assert.equal(applied, this.version); this.version++; this.inflight = null;
      if (this.room.epoch > 1) this.resumedAt ??= Date.now(); // first acknowledgement from a successor coordinator
      this.#pump();
    }, error => { this.error = error; });
  }
  get idle() { return !this.inflight && !this.pending.length; }
}
/** One computer: its own RTC connections and room-finder endpoints, so a crash can cut exactly this computer. */
function computer(hub) {
  const pcs = new Set(), endpoints = new Set();
  const Rtc = class extends RTC { constructor(c) { super(c); pcs.add(this); } };
  const signaling = { async open(o) { const e = await hub.open(o); endpoints.add(e); return e; } };
  return { RTC: Rtc, signaling, identities: identityStore({ memory: true }), crash() { for (const e of endpoints) e.close(); for (const p of pcs) p.close(); },
    /** A silent crash: nothing more leaves or reaches this computer's connections, which stay open (no close event anywhere). */
    freeze({ finder = true } = {}) { if (finder) for (const e of endpoints) e.close(); for (const p of pcs) if (p.channel) { p.channel.stall = true; p.channel.onmessage = null; } } };
}
function project(text) {
  const files = new Map([['main.tex', enc(text)], ['fig.bin', Uint8Array.of(0, 255, 7)]]);
  return { tree: () => ({ main: 'main.tex', docs: ['main.tex'], folders: [], files: [...files].map(([path, bytes]) => ({ path, bytes })) }), text: path => path === 'main.tex' ? { text, version: 0 } : null, persist: () => {}, apply: () => {} };
}
async function member(link, passcode, name, pc, events = {}) {
  const editors = {}, room = await joinInternetRoom({ link, passcode, username: name, ...pc, events: { onRemote: (path, e) => editors[path]?.remote(e.op, e.v), ...events } });
  room.open = async path => (editors[path] = new Editor(room, path, await room.join(path)));
  room.editors = editors; return room;
}

test('coordinator crash: the next member takes over and every acknowledged and pending edit lands exactly once', async () => {
  const hub = memorySignaling(), A = computer(hub), B = computer(hub), C = computer(hub);
  const ownerEditors = {};
  const owner = await createInternetRoom({ source: project('start\n'), username: 'Ada', ...A, events: { onRemote: (path, e) => ownerEditors[path]?.remote(e.op, e.v) } });
  ownerEditors['main.tex'] = new Editor(owner, 'main.tex', await owner.join('main.tex'));
  const bo = await member(owner.link, owner.passcode, 'Bo', B), cy = await member(owner.link, owner.passcode, 'Cy', C);
  await until(() => owner.members.length === 3, 'members added');
  await owner.setRole(owner.members.find(m => m.name === 'Bo').key, 'copy'); // Bo ranks first in the succession list
  const [eb, ec, ea] = [await bo.open('main.tex'), await cy.open('main.tex'), ownerEditors['main.tex']];
  eb.submit([{ p: 0, i: 'B1 ' }]); ec.submit([{ p: 0, i: 'C1 ' }]); ea.submit([{ p: 0, i: 'A1 ' }]);
  await until(() => eb.idle && ec.idle && ea.idle && eb.text === ec.text && ec.text === ea.text, 'first round converges');
  await until(() => bo.role === 'participant' && cy.role === 'participant');
  // Crash the coordinator; Cy keeps typing while nobody coordinates (held, then resent under its original id).
  A.crash();
  ec.submit([{ p: 0, i: 'C2 ' }]);
  await until(() => bo.role === 'coordinator', 'Bo takes over', STEP * 4 + 15000);
  await until(() => ec.idle && cy.session?.state === 'live', 'Cy resumes on Bo', 40000);
  eb.submit([{ p: eb.text.length, i: ' B2' }]);
  await until(() => eb.idle && ec.idle && eb.text === ec.text && eb.text.includes('B2'), 'second round converges');
  for (const piece of ['A1 ', 'B1 ', 'C1 ', 'C2 ', ' B2']) assert.equal(eb.text.split(piece).length - 1, 1, `${piece} exactly once`);
  assert.ok(bo.epoch > 1 && cy.epoch === bo.epoch);
  await cy.leave(); await bo.leave();
});

// SU-10 / S4-08: an internet room compiles on each peer's own computer; the coordinator never brokers a compile between peers.
test('internet room: a copy-grant peer cannot register as a compile worker and a compile request is denied; no job leaves any peer', async () => {
  const hub = memorySignaling(), A = computer(hub), B = computer(hub), C = computer(hub);
  const owner = await createInternetRoom({ source: project('start\n'), username: 'Ada', ...A });
  const bo = await member(owner.link, owner.passcode, 'Bo', B), cy = await member(owner.link, owner.passcode, 'Cy', C);
  await until(() => owner.members.length === 3, 'members added');
  await owner.setRole(owner.members.find(m => m.name === 'Bo').key, 'copy'); await until(() => bo.session.grant === 'copy', 'Bo holds the copy grant');
  const group = owner.session.group;
  await bo.session.session.send({ t: 'work', k: 'ready', engines: ['pdflatex'] });
  await cy.session.session.send({ t: 'compile', k: 'req', req: 'a'.repeat(24), main: 'main.tex', compiler: 'pdflatex', digest: '0'.repeat(64) });
  await tick(); await tick(); await until(async () => (await owner.session.participants()).length === 2, 'both peers still connected');
  assert.deepEqual(group.workers, [], 'Bo is not a worker'); assert.equal(group.queued, 0);
  await cy.leave(); await bo.leave();
});

test('removing a member rotates the passcode; the removed identity cannot rejoin even with the new passcode', async () => {
  const hub = memorySignaling(), A = computer(hub), B = computer(hub);
  const ended = [], owner = await createInternetRoom({ source: project('x'), username: 'Ada', ...A });
  const first = owner.passcode, bo = await member(owner.link, first, 'Bo', B, { onEnd: reason => ended.push(reason) });
  await until(() => owner.members.length === 2);
  await owner.remove(owner.members.find(m => m.name === 'Bo').key);
  await until(() => ended.length === 1, 'removed member is disconnected');
  assert.notEqual(owner.passcode, first);
  await assert.rejects(member(owner.link, owner.passcode, 'Bo', B), /removed you/);
  await assert.rejects(member(owner.link, first, 'Bo2', computer(hub)), /passcode|refused|answer/i); // the old passcode no longer admits anyone new
  assert.equal(owner.members.length, 1);
  void bo; await owner.leave();
});

test('nobody online: a copy member reopens the room from a saved copy; offline edits are not replayed onto the room history', async () => {
  const hub = memorySignaling(), A = computer(hub), B = computer(hub);
  const owner = await createInternetRoom({ source: project('shared\n'), username: 'Ada', ...A });
  const bo = await member(owner.link, owner.passcode, 'Bo', B);
  await until(() => owner.members.length === 2);
  await owner.setRole(owner.members.find(m => m.name === 'Bo').key, 'copy');
  await until(() => bo.members.find(m => m.name === 'Bo')?.role === 'copy');
  const saved = await owner.saveForReopen(async (project, room) => ({ project, room }));
  await bo.leave(); await owner.leave();
  await assert.rejects(joinInternetRoom({ link: owner.link, passcode: owner.passcode, username: 'Bo', ...B }), e => e.code === 'nobody');
  const reopened = await reopenInternetRoom({ saved, passcode: owner.passcode, username: 'Ada', ...A });
  assert.equal(reopened.role, 'coordinator'); assert.equal(reopened.epoch, saved.room.epoch + 1);
  assert.deepEqual(await reopened.join('main.tex'), { text: 'shared\n', v: saved.room.heads['main.tex'].v, at: saved.room.heads['main.tex'].at, spans: [[7, 'b']] });
  // An offline edit since the save: the room starts a new version, so members holding the old history reconcile explicitly.
  await reopened.leave();
  const edited = { ...saved, project: { ...saved.project, files: saved.project.files.map(f => f.path === 'main.tex' ? { ...f, bytes: enc('shared + offline\n') } : f) } };
  const again = await reopenInternetRoom({ saved: edited, passcode: owner.passcode, username: 'Ada', ...A });
  assert.equal((await again.join('main.tex')).v, saved.room.heads['main.tex'].v + 1);
  await again.leave();
  await assert.rejects(reopenInternetRoom({ saved, passcode: owner.passcode, username: 'Bo', ...computer(hub) }), /copy permission/);
});

test('concurrent identity requests share one key and forget waits for an in-flight creation', async () => {
  const store = identityStore({ memory: true });
  const requests = Array.from({ length: 12 }, () => store.forRoom(ROOM));
  const ids = await Promise.all(requests);
  assert(ids.every(id => id === ids[0]), 'One room must get the same in-flight identity');
  const message = enc('synthetic identity proof');
  assert(await (await import('../runtime/chrome-extension/p2p-identity.mjs')).verify(ids[0].key, await ids[1].sign(message), message));
  const pending = store.forRoom('T'.repeat(22));
  await store.forget('T'.repeat(22));
  assert((await pending).key !== (await store.forRoom('T'.repeat(22))).key, 'Forgotten pending identity must not reappear');
});

// ---- SU-04 / P2P-T05: faster handover -------------------------------------------------------------------------------------
const sleep = ms => new Promise(resolve => setTimeout(resolve, ms));
/** A room with Ada (owner, coordinator), Bo (copy: pre-elected successor) and `others` online members, each with an editor. */
async function handoverRoom(others = ['Cy'], { hub = memorySignaling(), make = () => computer(hub) } = {}) {
  const A = make(), B = make(), pcs = { Ada: A, Bo: B }, editors = {};
  const owner = await createInternetRoom({ source: project('start\n'), username: 'Ada', ...A, events: { onRemote: (path, e) => editors.Ada?.remote(e.op, e.v) } });
  editors.Ada = new Editor(owner, 'main.tex', await owner.join('main.tex'));
  const rooms = { Ada: owner };
  for (const name of ['Bo', ...others]) { pcs[name] ??= make(); rooms[name] = await member(owner.link, owner.passcode, name, pcs[name]); }
  await until(() => owner.members.length === 2 + others.length, 'members added');
  await owner.setRole(owner.members.find(m => m.name === 'Bo').key, 'copy');
  await until(() => Object.values(rooms).every(r => r.members.find(m => m.name === 'Bo')?.role === 'copy'), 'roles seen');
  for (const name of ['Bo', ...others]) editors[name] = await rooms[name].open('main.tex');
  await sleep(20); // the succession list announced after the role change
  return { hub, pcs, rooms, editors, owner };
}
/** Oracle: every token in `must` exactly once, `may` at most once, identical text everywhere, each entry attributed to its author. */
function oracle(texts, coordinator, must, may = []) {
  const text = texts[0];
  for (const t of texts) assert.equal(t, text, 'all editors converge');
  for (const token of must) assert.equal(text.split(token).length - 1, 1, `${token} exactly once`);
  for (const token of may) assert.ok(text.split(token).length - 1 <= 1, `${token} at most once`);
  assert.equal(coordinator.host.text('main.tex'), text, 'editors match the coordinator');
  for (const e of coordinator.host.docs()['main.tex'].log) for (const o of e.ops) if (typeof o.i === 'string') { const by = /^<(\w+?)\d+>$/.exec(o.i)?.[1]; if (by) assert.equal(e.by, by, `${o.i} attributed to ${by}`); }
}
const close = async rooms => { for (const r of Object.values(rooms)) await r.leave().catch(() => {}); };

/** Silent coordinator crashes under concurrent typing (Bo and Cy keep typing); returns sorted pauses until both edit again. */
async function crashRuns(runs, options, label) {
  const pauses = [];
  for (let run = 0; run < runs; run++) {
    const { pcs, rooms, editors } = await handoverRoom(['Cy'], options);
    const typed = { Ada: [], Bo: [], Cy: [] }; let n = 0, typing = true, crashed = false;
    const type = name => { const e = editors[name], token = `<${name}${++n}>`; typed[name].push(token); e.submit([{ p: Math.random() < 0.5 ? 0 : e.text.length, i: token }]); };
    const loop = (async () => { while (typing) { for (const name of ['Bo', 'Cy']) type(name); if (!crashed) type('Ada'); await sleep(15); } })();
    await sleep(150 + Math.random() * 2000); // crash at any point of the beacon cycle
    const t0 = Date.now(); crashed = true; pcs.Ada.freeze();
    await until(() => editors.Bo.resumedAt && editors.Cy.resumedAt, 'both survivors edit again', 30000);
    pauses.push(Math.max(editors.Bo.resumedAt, editors.Cy.resumedAt) - t0);
    await sleep(100); typing = false; await loop;
    await until(() => editors.Bo.idle && editors.Cy.idle && editors.Bo.text === editors.Cy.text && rooms.Bo.host.text('main.tex') === editors.Bo.text, 'converged');
    assert.ok(!editors.Bo.error && !editors.Cy.error, 'no edit refused');
    assert.equal(rooms.Bo.role, 'coordinator'); assert.equal(rooms.Bo.epoch, 2); assert.equal(rooms.Cy.epoch, 2);
    oracle([editors.Bo.text, editors.Cy.text], rooms.Bo, [...typed.Bo, ...typed.Cy], typed.Ada); // the crashed author's last edits may die with it
    await close({ Bo: rooms.Bo, Cy: rooms.Cy }); await rooms.Ada.leave();
  }
  const sorted = [...pauses].sort((a, b) => a - b), p95 = sorted[Math.min(sorted.length - 1, Math.ceil(sorted.length * 0.95) - 1)];
  console.log(`${label} handover pause over ${runs} silent crashes: p50 ${sorted[Math.floor(sorted.length / 2)]} ms, p95 ${p95} ms, max ${sorted.at(-1)} ms (loss detection ${LOSS} ms) [${sorted}]`);
  return p95;
}

test('SU-04: silent coordinator crash under concurrent typing; pause p95 within 5 s, every edit exactly once', async () => {
  const p95 = await crashRuns(Number(process.env.P2P_HANDOVER_RUNS ?? 3), {}, 'SU-04 loopback');
  assert.ok(p95 <= 5000, `pause p95 ${p95} ms`);
});

/**
 * Real-network room finder: the production MQTT adapter (mqttSignaling) against three in-process brokers that delay every
 * message by RTT/2 (RTT 300-800 ms per finder round trip, order kept per connection). Opening a broker WebSocket costs three
 * round trips (TCP, TLS, upgrade). `freeze` silences a computer: its broker connections and data channels deliver nothing more.
 * `wire` keeps every published payload for the planted-marker scan.
 */
function latencyFinder({ min = 150, max = 400 } = {}) {
  const subs = new Map(), wire = [], delay = () => min + Math.random() * (max - min);
  const len = b => { let n = 0, m = 1, i = 1; for (; ; i++) { n += (b[i] & 127) * m; m *= 128; if (!(b[i] & 128)) break; } return [n, i + 1]; };
  const make = () => {
    const sockets = new Set(), pcs = new Set();
    class Socket {
      #up = 0; #down = 0; // FIFO per direction
      constructor(url) { this.url = url; this.bufferedAmount = 0; this.sent = []; sockets.add(this); this.#later('down', 5, () => this.onopen?.()); }
      #later(way, hops, fn) {
        const at = Math.max(way === 'up' ? this.#up : this.#down, Date.now() + hops * delay());
        if (way === 'up') this.#up = at; else this.#down = at;
        setTimeout(() => { if (!this.dead && !this.closed) fn(); }, at - Date.now());
      }
      reply(bytes) { const b = Uint8Array.from(bytes); this.#later('down', 1, () => this.onmessage?.({ data: b.buffer })); }
      send(bytes) {
        if (this.dead) return; const copy = Uint8Array.from(bytes); this.sent.push(copy);
        this.#later('up', 1, () => {
          const [, at] = len(copy), type = copy[0] >> 4, topics = subs.get(this.url) ?? subs.set(this.url, new Map()).get(this.url);
          if (type === 1) this.reply([0x20, 2, 0, 0]);
          else if (type === 8) { const n = (copy[at + 2] << 8) | copy[at + 3]; this.topic = Buffer.from(copy.subarray(at + 4, at + 4 + n)).toString(); (topics.get(this.topic) ?? topics.set(this.topic, new Set()).get(this.topic)).add(this); this.reply([0x90, 3, 0, 1, 0]); }
          else if (type === 3) { const n = (copy[at] << 8) | copy[at + 1]; wire.push(copy.subarray(at + 2 + n)); for (const s of topics.get(this.topic) ?? []) if (!s.dead && !s.closed) s.reply(copy); }
        });
      }
      close() { if (this.closed) return; this.closed = true; subs.get(this.url)?.get(this.topic)?.delete(this); setImmediate(() => this.onclose?.()); }
    }
    const Rtc = class extends RTC { constructor(c) { super(c); pcs.add(this); } };
    return { RTC: Rtc, signaling: mqttSignaling({ brokers: ['wss://b1', 'wss://b2', 'wss://b3'], Socket }), identities: identityStore({ memory: true }), sockets,
      freeze({ finder = true } = {}) { if (finder) for (const s of sockets) s.dead = true; for (const p of pcs) if (p.channel) { p.channel.stall = true; p.channel.onmessage = null; } } };
  };
  return { make, wire };
}

test('SU-04 with real-network finder latency (300-800 ms per broker round trip): pause p95, every edit exactly once', { timeout: 3_600_000 }, async () => {
  const runs = Number(process.env.P2P_FINDER_RUNS ?? 1), { make } = latencyFinder();
  const p95 = await crashRuns(runs, { make }, 'SU-04 finder latency');
  if (runs >= 30) assert.ok(p95 <= 5000, `pause p95 ${p95} ms`);
});

/**
 * Crash at the acknowledgement of Cy's edit. before: the entry reached every member but the ack never left. after: the ack
 * reached Cy and the entry reached nobody else. partial: neither the ack nor the entry reached the successor; only Dee (online)
 * saw it. behind: everyone but Dee saw it and Cy was acknowledged (Dee missed ops and is filled from the log).
 */
for (const kind of ['before', 'after', 'partial', 'behind']) test(`SU-04: coordinator crash ${kind} acknowledging an edit; it lands exactly once`, async () => {
  const { pcs, rooms, editors } = await handoverRoom(['Cy', 'Dee']), room = rooms.Ada.host.room;
  const peerOf = name => rooms.Ada.host.participants().find(p => p.id === rooms[name].me).peer;
  const { sendTo, broadcast } = room; let armed = true, dead = false; // dead: the computer stopped right here; nothing more leaves it
  room.broadcast = (m, except) => {
    if (dead) return Promise.resolve();
    if (!armed || m.t !== 'remote' || m.by !== 'Cy' || kind === 'before') return broadcast.call(room, m, except);
    if (kind === 'after') return Promise.resolve();
    if (kind === 'partial') return sendTo.call(room, peerOf('Dee'), m);
    return sendTo.call(room, peerOf('Bo'), m);
  };
  room.sendTo = async (peer, m) => {
    if (dead) return;
    if (!armed || m.t !== 'ack' || peer !== peerOf('Cy')) return sendTo.call(room, peer, m);
    armed = false; dead = true;
    if (kind === 'after' || kind === 'behind') await sendTo.call(room, peer, m);
    setTimeout(() => pcs.Ada.crash(), 30); // what was sent arrives, then the computer is gone
  };
  if (kind === 'partial' || kind === 'after') { const { open } = pcs.Cy.signaling; pcs.Cy.signaling.open = async o => { await sleep(1500); return open(o); }; } // Dee reaches Bo before Cy can restore or resend the edit
  editors.Cy.submit([{ p: 0, i: '<Cy1>' }]); editors.Dee.submit([{ p: 0, i: '<Dee1>' }]);
  await until(() => rooms.Bo.role === 'coordinator' && rooms.Cy.epoch === 2 && rooms.Dee.epoch === 2, 'Bo takes over', 20000);
  for (const name of ['Bo', 'Cy', 'Dee']) editors[name].submit([{ p: editors[name].text.length, i: `<${name}9>` }]);
  await until(() => ['Bo', 'Cy', 'Dee'].every(n => editors[n].idle) && editors.Bo.text === editors.Cy.text && editors.Cy.text === editors.Dee.text, 'converged', 20000);
  for (const name of ['Bo', 'Cy', 'Dee']) assert.ok(!editors[name].error, `${name}: no edit refused`);
  oracle(['Bo', 'Cy', 'Dee'].map(n => editors[n].text), rooms.Bo, ['<Cy1>', '<Dee1>', '<Bo9>', '<Cy9>', '<Dee9>']);
  await close({ Bo: rooms.Bo, Cy: rooms.Cy, Dee: rooms.Dee });
});

test('SU-04: a previously present member who stays offline cannot keep the others from resuming', async () => {
  const { pcs, rooms, editors } = await handoverRoom(['Cy', 'Dee']);
  try {
    pcs.Dee.signaling.open = async () => { throw Error('Offline'); };
    const started = Date.now(); pcs.Ada.crash(); pcs.Dee.crash();
    editors.Cy.submit([{ p: 0, i: '<Cy1>' }]);
    await until(() => rooms.Bo.role === 'coordinator' && editors.Cy.idle && editors.Bo.text === editors.Cy.text, 'resumed without Dee', FILL_WINDOW + 10000);
    assert.ok(Date.now() - started >= FILL_WINDOW, 'the absent peer was expected until the fill window ended');
    oracle([editors.Bo.text, editors.Cy.text], rooms.Bo, ['<Cy1>']);
  } finally { await close(rooms); }
});

test('SU-04: graceful departure hands over at once, twice in a row; the departed coordinator is never ranked as its own successor', async () => {
  const { rooms, editors } = await handoverRoom(['Cy']), typed = [];
  const type = name => { const token = `<${name}${typed.length}>`; typed.push(token); editors[name].submit([{ p: editors[name].text.length, i: token }]); };
  type('Ada'); type('Bo'); type('Cy');
  await until(() => ['Ada', 'Bo', 'Cy'].every(n => editors[n].idle), 'first round');
  let t0 = Date.now(); await rooms.Ada.leave(); type('Cy');
  await until(() => rooms.Bo.role === 'coordinator' && editors.Cy.idle && editors.Cy.resumedAt, 'Bo coordinates', 10000);
  const first = Date.now() - t0;
  type('Bo'); await until(() => editors.Bo.idle && editors.Cy.idle && editors.Bo.text === editors.Cy.text);
  t0 = Date.now(); await rooms.Bo.leave(); type('Cy');
  await until(() => rooms.Cy.role === 'coordinator' && rooms.Cy.epoch === 3 && editors.Cy.idle, 'Cy coordinates', 10000);
  const second = Date.now() - t0;
  console.log(`SU-04 graceful departure pause: ${first} ms, then ${second} ms`);
  assert.ok(second < STEP, 'the next member takes over without waiting for the departed one\'s turn');
  oracle([editors.Cy.text], rooms.Cy, typed);
  await rooms.Cy.leave();
});

test('SU-04 split-brain guard: a stalled coordinator that still holds the room is rejoined, not replaced; a successor holds the room alone', async () => {
  const { hub, pcs, rooms, editors } = await handoverRoom(['Cy']);
  pcs.Ada.freeze({ finder: false }); // its connections go silent, but it still holds the room at the finder (it is alive)
  editors.Cy.submit([{ p: 0, i: '<Cy1>' }]);
  await until(() => editors.Cy.idle && rooms.Cy.session?.state === 'live', 'Cy back on Ada', 20000);
  assert.equal(rooms.Bo.role, 'participant'); assert.equal(rooms.Bo.epoch, 1); assert.equal(rooms.Cy.epoch, 1); // never a second coordinator
  editors.Bo.submit([{ p: 0, i: '<Bo1>' }]); editors.Ada.submit([{ p: 0, i: '<Ada1>' }]);
  await until(() => ['Ada', 'Bo', 'Cy'].every(n => editors[n].idle) && editors.Bo.text === editors.Cy.text && editors.Cy.text === editors.Ada.text, 'converged');
  oracle([editors.Ada.text, editors.Bo.text, editors.Cy.text], rooms.Ada, ['<Ada1>', '<Bo1>', '<Cy1>']);
  // Now a real crash: Bo takes over epoch 2 and holds the room; the old coordinator cannot hold it again.
  pcs.Ada.crash();
  await until(() => rooms.Bo.role === 'coordinator' && rooms.Cy.epoch === 2, 'Bo takes over', 20000);
  await assert.rejects(hub.open({ roomId: rooms.Bo.link.split('#room=')[1], role: 'owner', onSignal: () => {} }), /already open/);
  await close({ Bo: rooms.Bo, Cy: rooms.Cy }); await rooms.Ada.leave();
});

test('SU-04 standby under finder latency: a stalled coordinator is rejoined, not replaced; the standby sends no secret, name or source', { timeout: 300_000 }, async () => {
  const { make, wire } = latencyFinder(), { pcs, rooms, editors, owner } = await handoverRoom(['Cy'], { make });
  const open = name => [...pcs[name].sockets].filter(s => !s.closed);
  await until(() => open('Bo').length === 3 && open('Cy').length === 3, 'every member keeps one standby connection', 20000);
  // Stalled: data channels silent, but Ada still beacons. Bo's standby hears it, so Bo rejoins Ada instead of taking over.
  pcs.Ada.freeze({ finder: false });
  editors.Cy.submit([{ p: 0, i: '<Cy1>' }]);
  await until(() => editors.Cy.idle && rooms.Cy.session?.state === 'live' && rooms.Bo.session?.state === 'live', 'Cy and Bo back on Ada', 30000);
  assert.equal(rooms.Bo.role, 'participant'); assert.equal(rooms.Bo.epoch, 1); assert.equal(rooms.Cy.epoch, 1);
  editors.Bo.submit([{ p: 0, i: '<Bo1>' }]); editors.Ada.submit([{ p: 0, i: '<Ada1>' }]);
  await until(() => ['Ada', 'Bo', 'Cy'].every(n => editors[n].idle) && editors.Bo.text === editors.Cy.text && editors.Cy.text === editors.Ada.text, 'converged', 20000);
  oracle([editors.Ada.text, editors.Bo.text, editors.Cy.text], rooms.Ada, ['<Ada1>', '<Bo1>', '<Cy1>']);
  // Crash: Bo takes the room over its standby connection (no new broker connection) and holds it alone.
  await until(() => open('Bo').length === 3, 'Bo listens again', 20000);
  const before = pcs.Bo.sockets.size;
  pcs.Ada.freeze();
  editors.Cy.submit([{ p: 0, i: '<Cy2>' }]);
  await until(() => rooms.Bo.role === 'coordinator' && rooms.Cy.epoch === 2 && editors.Cy.idle, 'Bo takes over', 30000);
  assert.equal(pcs.Bo.sockets.size, before, 'the takeover reused the standby connection');
  await assert.rejects(make().signaling.open({ roomId: owner.link.split('#room=')[1], role: 'owner', passcodes: [owner.passcode], onSignal: () => {} }), /already open/);
  editors.Bo.submit([{ p: 0, i: '<Bo2>' }]);
  await until(() => editors.Bo.idle && editors.Cy.idle && editors.Bo.text === editors.Cy.text, 'converged on Bo', 20000);
  oracle([editors.Bo.text, editors.Cy.text], rooms.Bo, ['<Ada1>', '<Bo1>', '<Cy1>', '<Cy2>', '<Bo2>']);
  // Planted markers: nothing any computer sent to a broker (connect, subscribe, publish) carries the passcode, room ID, names or source.
  const sent = Buffer.concat(Object.values(pcs).flatMap(pc => [...pc.sockets].flatMap(s => s.sent.map(b => Buffer.from(b))))).toString('latin1');
  assert.ok(wire.length > 10 && sent.length > 1000);
  for (const marker of [owner.passcode, owner.passcode.replaceAll('-', ''), owner.link.split('#room=')[1], '"Ada"', '"Bo"', '"Cy"', '<Ada', '<Bo', '<Cy', 'start\n', 'main.tex']) assert.ok(!sent.includes(marker), marker);
  await close({ Bo: rooms.Bo, Cy: rooms.Cy }); await rooms.Ada.leave();
});

test('private chat in an internet room: Bo and Cy write through the coordinator, which cannot read it; a message survives the coordinator crash', async () => {
  const { pcs, rooms } = await handoverRoom(['Cy']), texts = (c, peer) => (c.conversations()[peer] ?? []).map(r => r.text ?? r.error);
  const bo = await rooms.Bo.privateChat(), cy = await rooms.Cy.privateChat(), ada = await rooms.Ada.privateChat();
  await bo.write('Cy', 'just between us');
  await until(() => texts(cy, 'Bo').length === 1, 'delivered through Ada', 20000);
  assert.deepEqual(texts(cy, 'Bo'), ['just between us']); assert.deepEqual(ada.conversations(), {}, 'the coordinator received nothing for itself');
  assert.equal((await bo.peers()).find(p => p.name === 'Cy').safety, (await cy.peers()).find(p => p.name === 'Bo').safety);
  // Ada crashes; Cy writes during the outage; it reaches Bo once Bo coordinates and Cy has rejoined
  pcs.Ada.freeze();
  await cy.write('Bo', 'still there?');
  await until(() => rooms.Bo.role === 'coordinator' && texts(bo, 'Cy').length === 2 && cy.conversations().Bo.at(-1).state === 'delivered', 'delivered after the handover', 30000);
  assert.deepEqual(texts(bo, 'Cy'), ['just between us', 'still there?']);
  await close({ Bo: rooms.Bo, Cy: rooms.Cy }); await rooms.Ada.leave();
});
