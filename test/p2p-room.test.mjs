// SPDX-License-Identifier: AGPL-3.0-only
// P2P-ROOM-01 in memory: lan-host.mjs startHost over p2pHelper and lan-guest.mjs joinSession over p2pSocket, with the in-process
// room finder (p2p-signal.mjs memorySignaling) and a fake RTCPeerConnection pair that, like real stacks, rejects data-channel
// messages over 64 KiB. Checks join + verified snapshot (text, binary, a file over one room frame), live edits, the finder seeing
// no secret or source, refusals and outages. Real WebRTC runs in test/browser/p2p-room.browser.mjs.
// Run: node --test test/p2p-room.test.mjs
import test from 'node:test';
import assert from 'node:assert/strict';
import { startHost } from '../runtime/chrome-extension/lan-host.mjs';
import { joinSession } from '../runtime/chrome-extension/lan-guest.mjs';
import { memorySignaling, mqttSignaling, CONNECT, FIND } from '../runtime/chrome-extension/p2p-signal.mjs';
import { p2pHelper, p2pSocket, QUEUE_LIMIT, OPEN_TIMEOUT, DISCONNECT_GRACE, RELAY_QUEUE_LIMIT, WHY, pathText } from '../runtime/chrome-extension/p2p-transport.mjs';
import { parseJoinLink, roomLink, joinLink, newRoomSecrets } from '../runtime/chrome-extension/lan-room.mjs';
import { RTC, FakePC } from './p2p-fake-rtc.mjs';

const tick = () => new Promise(resolve => setImmediate(resolve));
const until = async (check, ms = 5000) => { const end = Date.now() + ms; while (!check()) { if (Date.now() > end) throw Error('Timed out'); await tick(); } };
const enc = value => new TextEncoder().encode(value);
const SOURCE = 'MARKER-SOURCE Hello Türkçe 😀\n';
const BIG = (() => { let x = 2463534242; return Uint8Array.from({ length: 900_000 }, () => (x ^= x << 13, x ^= x >>> 17, x ^= x << 5) & 255); })(); // non-repeating, so SU-08 dedup cannot shrink it: ~40 relayed pieces

test('internet discovery and connection get their full budget, with internet-specific failure text', async t => {
  t.mock.timers.enable({ apis: ['setTimeout'] });
  let closed = 0, ended = false;
  class SilentSocket { close() { closed++; } }
  const pending = joinSession({ link: roomLink('R'.repeat(22)), passcode: 'AAAA-AAAA-AAAA-AAAA', username: 'Ada', P2PSocketImpl: SilentSocket, retries: [] });
  pending.catch(() => { ended = true; });
  const rejected = assert.rejects(pending, error => /internet room/.test(error.message) && /owner’s shared project/.test(error.message) && !/same network/.test(error.message));
  t.mock.timers.tick(15000); await Promise.resolve(); await Promise.resolve();
  assert.equal(ended, false); assert.equal(closed, 0);
  t.mock.timers.tick(CONNECT + FIND + OPEN_TIMEOUT + 1000 - 15000);
  await rejected; assert.equal(closed, 1);
});

test('LAN connections retain their 15-second bound and same-network instructions', async t => {
  t.mock.timers.enable({ apis: ['setTimeout'] });
  let closed = 0;
  class SilentSocket { close() { closed++; } }
  const pending = joinSession({ link: joinLink('127.0.0.1', 12345, 'R'.repeat(22)), passcode: 'AAAA-AAAA-AAAA-AAAA', username: 'Ada', WebSocketImpl: SilentSocket, retries: [] });
  const rejected = assert.rejects(pending, /same-network link.*isolate devices; then ask the owner for an internet link/);
  t.mock.timers.tick(14999); assert.equal(closed, 0);
  t.mock.timers.tick(1); await rejected; assert.equal(closed, 1);
});

async function room({ finder } = {}) {
  const taps = [], signaling = finder ?? memorySignaling({ tap: (...a) => taps.push(a) });
  const files = new Map([['main.tex', enc(SOURCE)], ['fig/plot.bin', BIG]]);
  const source = {
    tree: () => ({ main: 'main.tex', docs: ['main.tex'], files: [...files].map(([path, bytes]) => ({ path, bytes })) }),
    text: path => path === 'main.tex' ? { text: SOURCE, version: 1 } : null,
    persist: () => {},
  };
  const helper = p2pHelper({ signaling, RTC });
  const host = await startHost({ helper, source, onPeers: () => {} });
  const join = (username = 'Ada', passcode = host.passcode, extra = {}) => joinSession({ link: host.link, passcode, username, P2PSocketImpl: p2pSocket({ signaling, RTC }), retries: [], ...extra });
  return { host, helper, signaling, taps, join };
}

test('internet room link carries the room id only and routes to the P2P transport', async () => {
  const { host } = await room();
  assert.match(host.link, /^chrome-extension:\/\/[a-p]{32}\/extension\/index\.html#room=[A-Za-z0-9_-]{22}$/);
  assert.ok(!host.link.includes(host.passcode.replaceAll('-', '')) && !host.link.includes(host.passcode));
  assert.deepEqual(parseJoinLink(host.link), { roomId: host.room.roomId, url: `p2p:${host.room.roomId}`, p2p: true });
  assert.throws(() => parseJoinLink(host.link.replace('#room=', '#room=x')), /not a valid join link/);
  await host.stop();
});

test('join by snapshot over data channels: exact Unicode and binary bytes, live edits both ways, finder sees no secret or source', async () => {
  const { host, taps, join } = await room();
  const ctl = await join('Ada 😀');
  assert.equal(new TextDecoder().decode(ctl.store.read('main.tex')), SOURCE);
  assert.deepEqual(ctl.store.read('fig/plot.bin'), BIG);
  const doc = await ctl.join('main.tex');
  assert.equal(doc.text, SOURCE);
  const hostDoc = host.join('main.tex');
  assert.equal(await ctl.edit('main.tex', { op: [{ p: 0, i: 'é' }], v: doc.v }), doc.v);
  await until(() => host.text('main.tex')?.startsWith('é'));
  await host.edit('main.tex', { op: [{ p: host.text('main.tex').length, i: '∑' }], v: hostDoc.v + 1 });
  assert.equal(host.text('main.tex'), 'é' + SOURCE + '∑');
  assert.deepEqual(host.participants().map(p => p.name), ['Ada 😀']);
  // The finder carried only offers, answers and ICE: no passcode, name, room key material or project content.
  const seen = JSON.stringify(taps);
  assert.ok(taps.length >= 3 && taps.every(([, , , m]) => ['offer', 'answer', 'ice', 'bye'].includes(m.t)));
  for (const secret of [host.passcode, host.passcode.replaceAll('-', ''), 'MARKER-SOURCE', 'Ada', 'Türkçe']) assert.ok(!seen.includes(secret), secret);
  ctl.leave(); await host.stop();
});

test('wrong passcode is refused and nothing is adopted; unknown room and missing finder fail with a clear reason', async () => {
  const { host, join, signaling } = await room();
  await assert.rejects(join('Eve', 'AAAA-AAAA-AAAA-AAAA'), /passcode|failed|answer/i);
  assert.equal(host.participants().length, 0);
  await assert.rejects(joinSession({ link: host.link.replace(/#room=.*/, '#room=' + 'B'.repeat(22)), passcode: host.passcode, username: 'Bo', P2PSocketImpl: p2pSocket({ signaling, RTC }), retries: [] }), /Nobody is sharing this room/);
  await assert.rejects(joinSession({ link: host.link, passcode: host.passcode, username: 'Bo', P2PSocketImpl: p2pSocket({ signaling: null, RTC }), retries: [] }), /no room finder/);
  await assert.rejects(startHost({ helper: p2pHelper({ signaling: null, RTC }), source: { tree: () => ({ files: [], docs: [], main: null }), text: () => null } }), /no room finder/);
  await host.stop();
});

test('a finder outage after joining leaves the session working; new joins wait until it is back', async () => {
  const { host, join, signaling, helper } = await room();
  const ctl = await join('Ada');
  signaling.outage(true);
  assert.equal(helper.state, 'down');
  const doc = await ctl.join('main.tex');
  assert.equal(await ctl.edit('main.tex', { op: [{ p: 0, i: 'x' }], v: doc.v }), doc.v);
  await assert.rejects(join('Bo'), /unreachable/);
  signaling.outage(false);
  assert.equal(helper.state, 'up');
  ctl.leave(); await host.stop();
});

test('hostile peers: malformed frames and oversized reassembly drop only that peer; a stalled peer is dropped at the queue limit', async () => {
  const { host, join, helper } = await room();
  const ctl = await join('Ada');
  const peers = () => helper.peers;
  const before = peers();
  // Ada's end of the channel sends a frame with an invalid piece header: the owner closes that connection only.
  const adaEnd = [...FakePC.all].find(p => !p.offerer && p.channel?.readyState === 'open')?.channel;
  adaEnd.send(Uint8Array.of(9, 9, 9).buffer);
  await until(() => peers() === before - 1 && host.participants().length === 0);
  // A frame that never ends: MORE pieces past MAX_MESSAGE (512 KiB) are refused before they are buffered further.
  const cy = await join('Cy');
  const cyEnd = [...FakePC.all].find(p => !p.offerer && p.channel?.readyState === 'open')?.channel, more = new Uint8Array(65535);
  for (let i = 0; i < 9; i++) cyEnd.send(more.buffer.slice(0));
  await until(() => host.participants().length === 0);
  void cy;
  // A peer that never drains: every send queues behind its buffer until QUEUE_LIMIT, then the owner drops it.
  const bo = await join('Bo');
  const boOwnerEnd = [...FakePC.all].find(p => p.channel && !p.offerer && p.channel.readyState === 'open')?.channel.other;
  boOwnerEnd.stall = true; boOwnerEnd.bufferedAmount = 2 * 1024 * 1024;
  const peer = host.participants()[0].peer;
  for (let sent = 0; sent <= QUEUE_LIMIT; sent += 400_000) helper.send({ op: 'send', peer, data: Buffer.alloc(400_000).toString('base64') });
  await until(() => host.participants().length === 0);
  bo.leave(); await host.stop();
});


for (const side of ['owner', 'participant']) {
  test(`${side}: transient disconnect recovers; a repeated persistent disconnect is bounded and teardown removes its watcher`, async t => {
    const { host, join, helper } = await room();
    const ctl = await join('Recovery');
    t.after(async () => { ctl.leave(); await host.stop(); });
    const pc = [...FakePC.all].find(p => p.channel?.readyState === 'open' && !!p.offerer === (side === 'owner'));
    assert(pc);
    t.mock.timers.enable({ apis: ['setTimeout'] });
    const state = value => { pc.connectionState = value; pc.onconnectionstatechange?.(); };
    state('disconnected');
    t.mock.timers.tick(DISCONNECT_GRACE - 1); await tick();
    assert.equal(helper.peers, 1); assert.equal(ctl.state, 'live');
    state('connected');
    t.mock.timers.tick(DISCONNECT_GRACE + 1); await tick();
    assert.equal(helper.peers, 1); assert.equal(ctl.state, 'live');
    state('disconnected');
    t.mock.timers.tick(DISCONNECT_GRACE - 1); await tick();
    state('disconnected'); // a duplicate event cannot restart the deadline
    state('connecting'); // ICE restart that has not recovered is still bounded
    assert.equal(helper.peers, 1);
    t.mock.timers.tick(1); await until(() => helper.peers === 0);
    assert.equal(pc.onconnectionstatechange, null);
    t.mock.timers.tick(DISCONNECT_GRACE * 2); await tick();
    assert.equal(helper.peers, 0);
  });
  test(`${side}: explicit shutdown cancels pending disconnect cleanup`, async t => {
    const { host, join, helper } = await room();
    const ctl = await join('Shutdown');
    t.after(async () => { ctl.leave(); await host.stop(); });
    const pc = [...FakePC.all].find(p => p.channel?.readyState === 'open' && !!p.offerer === (side === 'owner'));
    assert(pc);
    t.mock.timers.enable({ apis: ['setTimeout'] });
    pc.connectionState = 'disconnected'; pc.onconnectionstatechange();
    if (side === 'owner') helper.close(); else ctl.leave();
    await until(() => helper.peers === 0);
    assert.equal(pc.onconnectionstatechange, null);
    t.mock.timers.tick(DISCONNECT_GRACE * 2); await tick();
    assert.equal(helper.peers, 0);
  });
  test(`${side}: failed/closed bypass the disconnect grace`, async t => {
    const { host, join, helper } = await room();
    const ctl = await join('Immediate');
    t.after(async () => { ctl.leave(); await host.stop(); });
    const pc = [...FakePC.all].find(p => p.channel?.readyState === 'open' && !!p.offerer === (side === 'owner'));
    assert(pc);
    t.mock.timers.enable({ apis: ['setTimeout'] });
    pc.connectionState = 'disconnected'; pc.onconnectionstatechange();
    pc.connectionState = side === 'owner' ? 'failed' : 'closed'; pc.onconnectionstatechange();
    await until(() => helper.peers === 0);
    assert.equal(pc.onconnectionstatechange, null);
    t.mock.timers.tick(DISCONNECT_GRACE * 2); await tick();
    assert.equal(helper.peers, 0);
  });
}


// ---- SU-01 layered fallback and SU-02 diagnosis ----------------------------------------------------------------------------------
// Each side's fake connection can gather a STUN ('srflx') candidate or not, and the participant's ICE can fail (UDP blocked / strict
// NAT): the participant then reaches the owner through the room finder (rung 3), with the cause taken from its own attempt.
const rtcWith = ({ stun = false, fail = false } = {}) => class extends RTC {
  async setLocalDescription(d) {
    await super.setLocalDescription(d);
    if (stun) setImmediate(() => this.onicecandidate?.({ candidate: { candidate: `candidate:2 1 udp 1 203.0.113.${this.id % 200} 9 typ srflx raddr 0.0.0.0 rport 0`, sdpMid: '0', sdpMLineIndex: 0 } }));
  }
  async setRemoteDescription(d) {
    if (!fail || d.type !== 'answer') return super.setRemoteDescription(d);
    // ICE found no pair: no channel opens. Real ICE needs seconds, so the owner's srflx candidate (a finder message, ~1 ms) always lands first; setImmediate raced it under load.
    setTimeout(() => { this.connectionState = 'failed'; this.onconnectionstatechange?.(); }, 25);
  }
};
const decodedData = taps => taps.filter(([, , , m]) => m.t === 'data').map(([, , , m]) => Buffer.from(m.d, 'base64').toString('latin1')).join('\n');

async function relayRoom({ owner = {}, peer = {}, wrap = s => s } = {}) {
  const taps = [], hub = memorySignaling({ tap: (...a) => taps.push(a) }), signaling = wrap(hub);
  const files = new Map([['main.tex', enc(SOURCE)], ['fig/plot.bin', BIG]]);
  const source = { tree: () => ({ main: 'main.tex', docs: ['main.tex'], files: [...files].map(([path, bytes]) => ({ path, bytes })) }), text: path => path === 'main.tex' ? { text: SOURCE, version: 1 } : null, persist: () => {} };
  const helper = p2pHelper({ signaling, RTC: rtcWith(owner) });
  const host = await startHost({ helper, source, onPeers: () => {} });
  const paths = [];
  const join = (username = 'Ada') => joinSession({ link: host.link, passcode: host.passcode, username, retries: [], P2PSocketImpl: p2pSocket({ signaling, RTC: rtcWith(peer), onPath: (...a) => paths.push(a) }) });
  return { host, helper, hub, taps, paths, join };
}

for (const [label, owner, peer, why] of [
  ['UDP blocked here (STUN silent, ICE fails)', { stun: true }, { fail: true }, 'udp'],
  ['UDP blocked at the owner', {}, { stun: true, fail: true }, 'owner-udp'],
  ['strict NAT on both sides (STUN answers, ICE fails)', { stun: true }, { stun: true, fail: true }, 'nat'],
]) test(`SU-01/02 ${label}: own message, broker relay rung, byte-exact snapshot, live edits, no secret in relayed payloads`, async () => {
  const { host, helper, taps, paths, join } = await relayRoom({ owner, peer });
  const ctl = await join('Adaline Planted 😀');
  assert.deepEqual(paths, [['trying-relay', why], ['relay', why]]);
  assert.match(pathText('relay', why), new RegExp(WHY[why].replace(/[()]/g, '\\$&')));
  assert.deepEqual(helper.paths().map(p => [p.path, p.why]), [['relay', why]]); // the indicator matches the real path on both ends
  assert.equal(new TextDecoder().decode(ctl.store.read('main.tex')), SOURCE);
  assert.deepEqual(ctl.store.read('fig/plot.bin'), BIG);
  const doc = await ctl.join('main.tex'), hostDoc = host.join('main.tex');
  assert.equal(await ctl.edit('main.tex', { op: [{ p: 0, i: 'é' }], v: doc.v }), doc.v);
  await host.edit('main.tex', { op: [{ p: host.text('main.tex').length, i: '∑' }], v: hostDoc.v + 1 });
  assert.equal(host.text('main.tex'), 'é' + SOURCE + '∑');
  // Planted markers: neither the finder messages nor the decoded relay pieces carry passcode, names or source.
  const relayed = taps.filter(([, , , m]) => m.t === 'data');
  assert.ok(relayed.length > 30, `${relayed.length} relayed pieces`);
  const seen = JSON.stringify(taps) + decodedData(taps);
  for (const secret of [host.passcode, host.passcode.replaceAll('-', ''), 'MARKER-SOURCE', 'Adaline Planted', 'Türkçe', Buffer.from('😀').toString('latin1')]) assert.ok(!seen.includes(secret), secret);
  assert.ok(taps.filter(([, , , m]) => m.t === 'relay').every(([, , , m]) => Object.keys(m).every(k => k === 't' || k === 'why')));
  ctl.leave(); await until(() => helper.peers === 0); await host.stop();
});

test('SU-01 direct path stays first and is what the indicator shows', async () => {
  const { host, helper, taps, paths, join } = await relayRoom({ owner: { stun: true }, peer: { stun: true } });
  const ctl = await join();
  assert.deepEqual(paths, [['direct', null]]);
  assert.deepEqual(helper.paths().map(p => p.path), ['direct']);
  assert.ok(!taps.some(([, , , m]) => m.t === 'data' || m.t === 'relay'));
  ctl.leave(); await host.stop();
});

test('SU-02 each cause has its own plain message: broker down, owner absent, wrong link type, relay unanswered', async t => {
  const messages = new Set();
  const { host, hub, join } = await relayRoom({ peer: { fail: true } });
  hub.outage(true);
  await assert.rejects(join(), e => messages.add(e.message) && /room finder is unreachable/.test(e.message)); hub.outage(false);
  await assert.rejects(joinSession({ link: roomLink('C'.repeat(22)), passcode: host.passcode, username: 'Bo', retries: [], P2PSocketImpl: p2pSocket({ signaling: hub, RTC }) }),
    e => messages.add(e.message) && /Nobody is sharing/.test(e.message));
  t.mock.timers.enable({ apis: ['setTimeout'] });
  const lan = joinSession({ link: joinLink('192.168.1.2', 12345, 'R'.repeat(22)), passcode: host.passcode, username: 'Bo', retries: [], WebSocketImpl: class { close() {} } });
  const lanDone = assert.rejects(lan, e => messages.add(e.message) && /ask the owner for an internet link/.test(e.message));
  t.mock.timers.tick(15_000); await lanDone;
  t.mock.timers.reset();
  await host.stop();
  // An owner whose extension predates the relay ignores the request: the join ends with the cause, not a generic error.
  const old = await relayRoom({ peer: { fail: true }, wrap: s => ({ open: async o => { const e = await s.open(o); return { ...e, send: (to, m) => m.t === 'relay' ? undefined : e.send(to, m) }; } }) });
  t.mock.timers.enable({ apis: ['setTimeout'] });
  let error = null; old.join().catch(e => { error = e; });
  for (let i = 0; i < 400 && !error; i++) { t.mock.timers.tick(100); for (let j = 0; j < 4; j++) await tick(); }
  t.mock.timers.reset();
  assert.match(error?.message ?? '', /UDP is blocked on this network.*did not answer through the message broker relay/);
  messages.add(error.message);
  assert.equal(messages.size, 4);
  await old.host.stop();
});

test('SU-01 the broker path has a bounded queue: a relayed peer that stops draining is dropped', async () => {
  let stalled = false;
  const stall = s => ({ open: async o => { const e = await s.open(o); return { ...e, send: (to, m) => (stalled && m.t === 'data' ? new Promise(() => {}) : e.send(to, m)) }; } });
  const { host, helper, join } = await relayRoom({ peer: { fail: true }, wrap: stall });
  const ctl = await join();
  stalled = true;
  const peer = host.participants()[0].peer;
  for (let sent = 0; sent <= RELAY_QUEUE_LIMIT + 2 * 1024 * 1024; sent += 400_000) helper.send({ op: 'send', peer, data: Buffer.alloc(400_000).toString('base64') });
  await until(() => host.participants().length === 0 && helper.peers === 0);
  ctl.leave(); await host.stop();
});

test('SU-01 through the production MQTT adapter (in-process broker): relay payloads stay under the broker bound and carry no secret', async () => {
  const wire = [], subs = new Map();
  const len = b => { let n = 0, m = 1, i = 1; for (; ; i++) { n += (b[i] & 127) * m; m *= 128; if (!(b[i] & 128)) break; } return [n, i + 1]; };
  class Broker { // the few MQTT 3.1.1 packets mqttSignaling uses; publishes fan out to every subscriber of the topic
    constructor() { this.bufferedAmount = 0; setImmediate(() => this.onopen?.()); }
    reply(bytes) { const b = Uint8Array.from(bytes); setImmediate(() => this.onmessage?.({ data: b.buffer })); }
    send(bytes) {
      const [, at] = len(bytes), type = bytes[0] >> 4;
      if (type === 1) this.reply([0x20, 2, 0, 0]);
      else if (type === 8) { const n = (bytes[at + 2] << 8) | bytes[at + 3]; this.topic = Buffer.from(bytes.subarray(at + 4, at + 4 + n)).toString(); (subs.get(this.topic) ?? subs.set(this.topic, new Set()).get(this.topic)).add(this); this.reply([0x90, 3, 0, 1, 0]); }
      else if (type === 3) { const n = (bytes[at] << 8) | bytes[at + 1]; wire.push(bytes.subarray(at + 2 + n)); for (const s of subs.get(this.topic) ?? []) s.reply(bytes); }
    }
    close() { subs.get(this.topic)?.delete(this); setImmediate(() => this.onclose?.()); }
  }
  const signaling = mqttSignaling({ brokers: ['wss://in-process'], Socket: Broker });
  const source = { tree: () => ({ main: 'main.tex', docs: ['main.tex'], files: [{ path: 'main.tex', bytes: enc(SOURCE) }, { path: 'fig/plot.bin', bytes: BIG }] }), text: p => p === 'main.tex' ? { text: SOURCE, version: 1 } : null, persist: () => {} };
  const secrets = newRoomSecrets(), helper = p2pHelper({ signaling, RTC: rtcWith(), passcodes: () => [secrets.passcode] });
  const host = await startHost({ helper, source, secrets, onPeers: () => {} });
  const paths = [], ctl = await joinSession({ link: host.link, passcode: host.passcode, username: 'Adaline Planted', retries: [], P2PSocketImpl: p2pSocket({ signaling, RTC: rtcWith({ fail: true }), passcode: () => host.passcode, onPath: (...a) => paths.push(a) }) });
  assert.deepEqual(paths.at(-1), ['relay', 'udp']);
  assert.deepEqual(ctl.store.read('fig/plot.bin'), BIG);
  assert.ok(wire.length > 30 && wire.every(p => p.length <= 64 * 1024), `largest ${Math.max(...wire.map(p => p.length))} bytes`);
  const all = Buffer.concat(wire.map(p => Buffer.from(p))).toString('latin1');
  for (const secret of [host.passcode, host.passcode.replaceAll('-', ''), 'MARKER-SOURCE', 'Adaline Planted', 'Türkçe', '"t":"data"', 'relay']) assert.ok(!all.includes(secret), secret);
  ctl.leave(); await until(() => helper.peers === 0); await host.stop();
});

test('SU-01 room facade: the status reads the real path on both ends (participant: own path; owner: who is relayed)', async () => {
  const { createInternetRoom, joinInternetRoom } = await import('../runtime/chrome-extension/p2p-room.mjs');
  const { identityStore } = await import('../runtime/chrome-extension/p2p-identity.mjs');
  const signaling = memorySignaling(), files = [{ path: 'main.tex', bytes: enc(SOURCE) }];
  const source = { tree: () => ({ main: 'main.tex', docs: ['main.tex'], folders: [], files }), text: p => p === 'main.tex' ? { text: SOURCE, version: 0 } : null, persist: () => {}, apply: () => {} };
  const statuses = [];
  const owner = await createInternetRoom({ source, username: 'Owner', signaling, RTC: rtcWith({ stun: true }), identities: identityStore({ memory: true }) });
  const bo = await joinInternetRoom({ link: owner.link, passcode: owner.passcode, username: 'Bo', signaling, RTC: rtcWith({ stun: true, fail: true }), identities: identityStore({ memory: true }), events: { onPath: (p, w) => statuses.push(pathText(p, w)) } });
  assert.deepEqual(bo.path, { path: 'relay', why: 'nat' });
  assert.deepEqual(statuses, [pathText('trying-relay', 'nat'), pathText('relay', 'nat')]);
  assert.match(statuses[1], /message broker relay, end to end encrypted, because the two networks do not allow a direct connection/);
  await until(() => owner.paths.some(p => p.path === 'relay'));
  assert.equal(owner.host.participants().find(p => p.peer === owner.paths[0].peer)?.name, 'Bo');
  await bo.leave(); await owner.leave();
});
