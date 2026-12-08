// SPDX-License-Identifier: AGPL-3.0-only
// SU-07 hostile-peer hardening (ONLINE-SEC-01): forged, replayed and stale frames, a wrong sender id, resource exhaustion (floods of
// valid messages, many joins, slow-loris handshakes, oversized manifests, repeated snapshot parts and requests) and planted-marker
// scans of finder traffic, relay pieces and console output. In memory and loopback only; no network.
// Stale coordinator epochs are covered by p2p-stage4.test.mjs ('SU-04 split-brain guard').
// Run: node --test test/hostile-peer.test.mjs
import test from 'node:test';
import assert from 'node:assert/strict';
import { OwnerRoom, joinRoom, FLOOD, HANDSHAKE, MAX_UNJOINED, MAX_PEERS, MAX_MESSAGE } from '../runtime/chrome-extension/lan-room.mjs';
import { OwnerSync } from '../runtime/chrome-extension/lan-sync.mjs';
import { offerSnapshot, servePart, checkManifest, checkParts, WINDOW, PART, MAX_FILES, MAX_TOTAL, CHUNK } from '../runtime/chrome-extension/lan-transfer.mjs';
import { startHost } from '../runtime/chrome-extension/lan-host.mjs';
import { joinSession } from '../runtime/chrome-extension/lan-guest.mjs';
import { memorySignaling } from '../runtime/chrome-extension/p2p-signal.mjs';
import { p2pHelper, p2pSocket } from '../runtime/chrome-extension/p2p-transport.mjs';
import { apply, transformX } from '../runtime/chrome-extension/lan-ot.mjs';
import { RTC } from './p2p-fake-rtc.mjs';

const tick = () => new Promise(resolve => setImmediate(resolve));
const until = async (check, ms = 5000) => { const end = Date.now() + ms; while (!check()) { if (Date.now() > end) throw Error('Timed out'); await tick(); } };
const enc = value => new TextEncoder().encode(value);
const SOURCE = 'MARKER-SOURCE-7f3a hostile check\n';

/** In-memory helper stand-in (as in lan-room.test.mjs) recording every frame. */
function harness() {
  const links = new Map(), dropped = new Set(), log = { joins: [], messages: [], leaves: [] };
  let next = 1;
  const room = new OwnerRoom({
    send: (peer, bytes) => { const link = links.get(peer); if (link && !dropped.has(peer)) setImmediate(() => link.session?.receive(bytes)); },
    admit: () => {}, drop: peer => { dropped.add(peer); const link = links.get(peer); if (link?.session) setImmediate(() => link.session.closed()); },
    onJoin: (peer, name) => log.joins.push([peer, name]), onMessage: (peer, message) => log.messages.push([peer, message]), onLeave: (peer, name) => log.leaves.push([peer, name]),
  });
  const raw = () => { const peer = next++; links.set(peer, { peer }); room.connected(peer); return peer; }; // a connection that never speaks
  const connect = (username = 'Ada') => {
    const peer = raw(), link = links.get(peer); link.toOwner = [];
    link.session = joinRoom({ roomId: room.roomId, passcode: room.passcode, username,
      send: bytes => { link.toOwner.push(bytes); if (!dropped.has(peer)) setImmediate(() => room.receive(peer, bytes)); },
      close: () => { if (!dropped.has(peer)) { dropped.add(peer); room.disconnected(peer); } } });
    return link;
  };
  return { room, raw, connect, dropped, log };
}

test('forged frame: right counter, wrong key (another participant\'s channel) ends that connection and is never delivered', async () => {
  const { room, connect, dropped, log } = harness();
  const ada = connect('Ada'), bo = connect('Bo');
  await ada.session.joined; await bo.session.joined;
  await bo.session.send({ t: 'cursor', path: 'main.tex', row: 0, column: 0 }); await tick(); await tick();
  const forged = bo.toOwner.at(-1); // counter 1 under Bo's key, the counter Ada's channel expects next
  await room.receive(ada.peer, forged);
  await until(() => dropped.has(ada.peer));
  assert.deepEqual(log.messages.map(([peer]) => peer), [bo.peer]);
  assert.equal(room.authorize(ada.peer, 'edit'), false);
});

test('replayed frame: a reused counter ends the connection; the message is applied once', async () => {
  const { room, connect, dropped, log } = harness();
  const ada = connect();
  await ada.session.joined;
  await ada.session.send({ t: 'cursor', path: 'main.tex', row: 1, column: 2 }); await until(() => log.messages.length === 1);
  await room.receive(ada.peer, ada.toOwner.at(-1));
  await until(() => dropped.has(ada.peer));
  assert.equal(log.messages.length, 1);
});

test('wrong sender id: an op under another participant\'s client id is refused and leaves the document untouched', () => {
  const sent = [], sync = new OwnerSync({ room: { sendTo: async (...a) => sent.push(a), broadcast: async () => {} }, ot: { apply, transformX }, text: 'abc' });
  const cid = 'a'.repeat(32);
  sync.handle(1, { t: 'update', k: 'op', cid, n: 1, base: 0, src: 'd', ops: [{ p: 0, i: 'A' }] }, 'Ada');
  assert.throws(() => sync.handle(2, { t: 'update', k: 'op', cid, n: 2, base: 1, src: 'd', ops: [{ p: 0, i: 'X' }] }, 'Bo'), /another participant/);
  assert.throws(() => sync.handle(2, { t: 'update', k: 'sync', cid, base: 0 }, 'Bo'), /another participant/);
  assert.equal(sync.text, 'Aabc');
});

test('flood of valid messages: more than FLOOD.messages in one window drops the sender; the owner handles at most the budget', async () => {
  const { room, connect, dropped, log } = harness();
  const ada = connect(), bo = connect('Bo');
  await ada.session.joined; await bo.session.joined;
  for (let i = 0; i <= FLOOD.messages + 10 && !dropped.has(ada.peer); i++) await ada.session.send({ t: 'cursor', path: 'main.tex', row: i, column: 0 }).catch(() => {});
  await until(() => dropped.has(ada.peer));
  assert.ok(log.messages.filter(([peer]) => peer === ada.peer).length <= FLOOD.messages);
  assert.equal(room.authorize(bo.peer, 'edit'), true, 'other participants are unaffected');
});

test('unprocessed backlog: frames arriving faster than they are opened are cut at FLOOD.queued on both sides', async () => {
  const { room, connect, dropped } = harness();
  const ada = connect(); await ada.session.joined;
  const junk = new Uint8Array(MAX_MESSAGE).fill(3);
  for (let n = 0; n * MAX_MESSAGE <= FLOOD.queued; n++) room.receive(ada.peer, junk); // synchronous: nothing has been opened yet
  assert.ok(dropped.has(ada.peer), 'dropped before the backlog grows past the bound');
  // A hostile owner flooding a participant the same way.
  const { connect: c2 } = harness(); const bo = c2('Bo'); await bo.session.joined;
  for (let n = 0; n * MAX_MESSAGE <= FLOOD.queued; n++) bo.session.receive(junk);
  assert.equal(bo.session.state, 'ended');
});

test('many joins: at most MAX_UNJOINED handshakes and MAX_PEERS connections at once; the rest are dropped at once', async () => {
  const { raw, dropped, connect } = harness();
  const silent = Array.from({ length: MAX_UNJOINED }, raw);
  assert.equal(silent.filter(p => dropped.has(p)).length, 0);
  assert.ok(dropped.has(raw()), 'one handshake too many');
  for (const p of silent) dropped.add(p); // free the slots the way the helper reports a closed connection
  const second = harness(), joined = [];
  for (let i = 0; i < MAX_PEERS; i++) { const link = second.connect(`P${i}`); await link.session.joined; joined.push(link); }
  assert.ok(second.dropped.has(second.raw()), 'one connection past MAX_PEERS');
  void connect;
});

test('slow-loris: a connection that never says hello, or stops after it, is dropped at HANDSHAKE', async t => {
  t.mock.timers.enable({ apis: ['setTimeout'] });
  const { room, raw, dropped, log } = harness();
  const quiet = raw(), half = raw();
  await room.receive(half, Uint8Array.from([1, ...new Uint8Array(65).fill(4)])).catch(() => {}); // a malformed point: dropped at once
  const stalled = raw();
  const pair = await crypto.subtle.generateKey({ name: 'ECDH', namedCurve: 'P-256' }, false, ['deriveBits']);
  await room.receive(stalled, Uint8Array.from([1, ...new Uint8Array(await crypto.subtle.exportKey('raw', pair.publicKey))])); // valid hello, then silence
  assert.ok(!dropped.has(quiet) && !dropped.has(stalled));
  t.mock.timers.tick(HANDSHAKE - 1); assert.ok(!dropped.has(quiet) && !dropped.has(stalled));
  t.mock.timers.tick(1); assert.ok(dropped.has(quiet) && dropped.has(stalled));
  assert.equal(log.joins.length, 0);
});

test('slow-loris over the broker relay: a relay peer that never handshakes gives its slot back after HANDSHAKE', async t => {
  const hub = memorySignaling(), helper = p2pHelper({ signaling: hub, RTC });
  const source = { tree: () => ({ main: 'main.tex', docs: ['main.tex'], files: [{ path: 'main.tex', bytes: enc(SOURCE) }] }), text: () => ({ text: SOURCE, version: 1 }), persist: () => {} };
  const host = await startHost({ helper, source, onPeers: () => {} });
  t.mock.timers.enable({ apis: ['setTimeout'] });
  const fake = await hub.open({ roomId: host.room.roomId, role: 'peer', onSignal: () => {} });
  fake.send('owner', { t: 'relay', why: 'nat' });
  t.mock.timers.tick(1); await tick(); await tick();
  assert.equal(helper.peers, 1, 'the relay slot is taken');
  t.mock.timers.tick(HANDSHAKE); await tick();
  assert.equal(helper.peers, 0, 'and given back');
  t.mock.timers.reset(); fake.close(); await host.stop();
});

test('oversized manifests are refused before anything is staged', () => {
  const file = (path, size) => ({ path, size, sha256: '0'.repeat(64), chunks: Math.ceil(size / CHUNK) });
  const many = Array.from({ length: MAX_FILES + 1 }, (_, i) => file(`f${i}`, 0));
  assert.throws(() => checkManifest({ xfer: 'a'.repeat(32), files: many, total: 0 }), /Invalid snapshot manifest/);
  const big = [file('a', 32 * 1024 * 1024), file('b', 32 * 1024 * 1024), file('c', 1)];
  assert.throws(() => checkManifest({ xfer: 'a'.repeat(32), files: big, total: MAX_TOTAL + 1 }), /size outside limits/);
  assert.throws(() => checkParts({ t: 'chunks', xfer: 'a'.repeat(32), total: PART, files: [{ path: 'a', size: PART, sha256: '0'.repeat(64), parts: Array(2).fill('0'.repeat(64)) }] }), /Invalid file entry/);
});

test('repeated wants: re-requesting the same valid parts is cut off by the per-offer budget', async () => {
  const sent = [], room = { sendTo: async (peer, m) => { sent.push(m); } };
  const bytes = Uint8Array.from({ length: 3 * PART }, (_, i) => (i * 7) & 255);
  const manifest = await offerSnapshot(room, 1, { files: [{ path: 'a.bin', bytes }], main: null });
  const h = manifest.files[0].parts.slice(0, 1);
  let served = 0;
  assert.throws(() => { for (let i = 0; i < 10_000; i++) { servePart(room, 1, { t: 'want', xfer: manifest.xfer, h }); served++; } }, /too often/);
  assert.ok(served <= 2 * manifest.files[0].parts.length + WINDOW, `${served} parts served`);
  assert.throws(() => servePart(room, 1, { t: 'want', xfer: manifest.xfer, h }), /Unexpected/); // the offer is gone
});

async function p2pRoom(taps = []) {
  const signaling = memorySignaling({ tap: (...a) => taps.push(a) });
  const source = { tree: () => ({ main: 'main.tex', docs: ['main.tex'], files: [{ path: 'main.tex', bytes: enc(SOURCE) }, { path: 'fig.bin', bytes: Uint8Array.from({ length: 3 * PART }, (_, i) => i & 255) }] }),
    text: path => path === 'main.tex' ? { text: SOURCE, version: 1 } : null, persist: () => {} };
  const helper = p2pHelper({ signaling, RTC }), host = await startHost({ helper, source, onPeers: () => {} });
  const join = (username = 'Ada') => joinSession({ link: host.link, passcode: host.passcode, username, P2PSocketImpl: p2pSocket({ signaling, RTC }), retries: [] });
  return { host, helper, join };
}

test('repeated snapshot requests: each hashes the whole project, so a connection gets a few, then it is removed', async () => {
  const { host, join } = await p2pRoom();
  const manifests = []; const sendTo = host.room.sendTo.bind(host.room);
  host.room.sendTo = (peer, m) => { if (m?.t === 'chunks') manifests.push(peer); return sendTo(peer, m); };
  const ctl = await join();
  for (let i = 0; i < 50 && host.participants().length; i++) { await ctl.session.send({ t: 'snapshot', req: true, parts: true }).catch(() => {}); await tick(); }
  await until(() => host.participants().length === 0);
  assert.ok(manifests.length <= 3, `${manifests.length} manifests`);
  ctl.leave(); await host.stop();
});

test('cursor amplification: a cursor with an oversized path is refused, not rebroadcast to every member', async () => {
  const { host, join } = await p2pRoom();
  const ada = await join('Ada'), bo = await join('Bo');
  const big = []; const broadcast = host.room.broadcast.bind(host.room);
  host.room.broadcast = (m, except) => { if (m?.t === 'cursor' && m.path.length > 1024) big.push(m); return broadcast(m, except); };
  await ada.session.send({ t: 'cursor', path: 'x'.repeat(300_000), row: 0, column: 0 });
  await until(() => host.participants().length === 1);
  assert.equal(big.length, 0);
  ada.leave(); bo.leave(); await host.stop();
});

test('passcode, names and source never appear in finder messages, relay pieces or console output', async () => {
  const taps = [], logged = [], methods = ['log', 'info', 'warn', 'error', 'debug'], saved = methods.map(m => console[m]);
  methods.forEach(m => { console[m] = (...a) => logged.push(a.map(String).join(' ')); });
  try {
    // Relay path: the participant's ICE fails, so every room frame crosses the finder as 'data' pieces.
    const signaling = memorySignaling({ tap: (...a) => taps.push(a) });
    const failing = class extends RTC { async setRemoteDescription(d) { if (d.type !== 'answer') return super.setRemoteDescription(d); setImmediate(() => { this.connectionState = 'failed'; this.onconnectionstatechange?.(); }); } };
    const source = { tree: () => ({ main: 'main.tex', docs: ['main.tex'], files: [{ path: 'main.tex', bytes: enc(SOURCE) }] }), text: p => p === 'main.tex' ? { text: SOURCE, version: 1 } : null, persist: () => {} };
    const helper = p2pHelper({ signaling, RTC }), host = await startHost({ helper, source, onPeers: () => {} });
    const ctl = await joinSession({ link: host.link, passcode: host.passcode, username: 'Planted Name 9q', retries: [], P2PSocketImpl: p2pSocket({ signaling, RTC: failing }) });
    const first = host.passcode, doc = await ctl.join('main.tex');
    await ctl.edit('main.tex', { op: [{ p: 0, i: 'MARKER-EDIT-4k ' }], v: doc.v });
    await host.remove(host.participants()[0].peer); // rotation: the new passcode must not leak either
    const seen = JSON.stringify(taps) + taps.filter(([, , , m]) => m.t === 'data').map(([, , , m]) => Buffer.from(m.d, 'base64').toString('latin1')).join('') + logged.join('\n');
    assert.ok(taps.some(([, , , m]) => m.t === 'data'), 'relay pieces were captured');
    for (const secret of [first, first.replaceAll('-', ''), host.passcode, host.passcode.replaceAll('-', ''), 'MARKER-SOURCE-7f3a', 'MARKER-EDIT-4k', 'Planted Name 9q'])
      assert.ok(!seen.includes(secret), 'a planted marker leaked');
    ctl.leave(); await host.stop();
  } finally { methods.forEach((m, i) => { console[m] = saved[i]; }); }
});
