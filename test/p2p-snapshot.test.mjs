// SPDX-License-Identifier: AGPL-3.0-only
// SU-08 in memory: the join snapshot as content-addressed parts pulled by the participant, over fake WebRTC (p2p-fake-rtc.mjs)
// and the in-process room finder. Dedup, interrupted join + resume, tampered parts, no partial project, slow-peer bound,
// authorship kept, and edit latency while a 20 MB figure joins over a modelled shared owner uplink. Loopback only; no network.
// Run: node --test test/p2p-snapshot.test.mjs
import test from 'node:test';
import assert from 'node:assert/strict';
import { startHost } from '../runtime/chrome-extension/lan-host.mjs';
import { joinSession } from '../runtime/chrome-extension/lan-guest.mjs';
import { memorySignaling } from '../runtime/chrome-extension/p2p-signal.mjs';
import { p2pHelper, p2pSocket } from '../runtime/chrome-extension/p2p-transport.mjs';
import { ChunkReceiver, checkParts, servePart, offerSnapshot, PART, WINDOW } from '../runtime/chrome-extension/lan-transfer.mjs';
import { RTC, FakePC, FakeChannel } from './p2p-fake-rtc.mjs';

const tick = () => new Promise(resolve => setImmediate(resolve));
const until = async (check, ms = 20000) => { const end = Date.now() + ms; while (!check()) { if (Date.now() > end) throw Error('Timed out'); await new Promise(r => setTimeout(r, 2)); } };
const enc = value => new TextEncoder().encode(value);
const noise = (n, seed) => { const out = new Uint8Array(n); let x = seed >>> 0 || 1; for (let i = 0; i < n; i++) { x ^= x << 13; x ^= x >>> 17; x ^= x << 5; out[i] = x & 255; } return out; };
const SOURCE = 'MARKER Hello Türkçe 😀\n';

// Shared owner uplink model: every owner end of a data channel drains through one link at `rate` bytes/ms, so a joining peer's
// snapshot and everyone's edits compete for it as on a real network. Unset: the fake delivers immediately, as before.
const link = { rate: 0, busy: 0 };
const send = FakeChannel.prototype.send;
FakeChannel.prototype.send = function (data) {
  if (!link.rate || this.readyState !== 'open' || ![...FakePC.all].some(p => p.offerer && p.channel === this)) return send.call(this, data);
  if (data.byteLength > 65536) throw Error('message too big');
  const now = performance.now(), at = Math.max(now, link.busy) + data.byteLength / link.rate;
  link.busy = at; this.bufferedAmount += data.byteLength;
  (this.q ??= []).push({ at, copy: data.slice().buffer, n: data.byteLength });
  if (this.q.length === 1) pump(this);
};
const pump = channel => setTimeout(() => { // one FIFO per channel: delivery order is send order
  while (channel.q.length && channel.q[0].at <= performance.now()) {
    const { copy, n } = channel.q.shift(), before = channel.bufferedAmount; channel.bufferedAmount -= n;
    if (channel.other?.readyState === 'open') channel.other.onmessage?.({ data: copy });
    if (before > channel.bufferedAmountLowThreshold && channel.bufferedAmount <= channel.bufferedAmountLowThreshold) channel.onbufferedamountlow?.();
  }
  if (channel.q.length) pump(channel);
}, Math.max(0, channel.q[0].at - performance.now()));

async function room(files) {
  const signaling = memorySignaling(), project = new Map(files);
  const source = {
    tree: () => ({ main: 'main.tex', docs: ['main.tex'], files: [...project].map(([path, bytes]) => ({ path, bytes })) }),
    text: path => path === 'main.tex' ? { text: SOURCE, version: 1 } : null,
    persist: () => {},
  };
  const helper = p2pHelper({ signaling, RTC });
  const host = await startHost({ helper, source, onPeers: () => {} });
  // Count every part the owner serves (raw bytes by hash) without touching the sealed wire.
  const served = []; const sendTo = host.room.sendTo.bind(host.room);
  host.room.sendTo = (peer, m) => { if (m?.t === 'part') served.push({ peer, h: m.h, n: Buffer.from(m.data, 'base64').length }); return sendTo(peer, m); };
  const join = (username, extra = {}) => joinSession({ link: host.link, passcode: host.passcode, username, P2PSocketImpl: p2pSocket({ signaling, RTC }), retries: [], ...extra });
  return { host, helper, join, served };
}
const bytesOf = list => list.reduce((n, s) => n + s.n, 0);

test('dedup: identical parts (within and across files) travel once; a rejoin with the kept copy asks only for changed parts', async () => {
  const fig = noise(5 * PART + 123, 7), copy = fig.slice(), repeated = new Uint8Array(4 * PART).fill(42); // 4 identical parts
  const { host, join, served, helper } = await room([['main.tex', enc(SOURCE)], ['a.bin', fig], ['b.bin', copy], ['c.bin', repeated]]);
  const ctl = await join('Ada', { keepOnLoss: true });
  assert.deepEqual(ctl.store.read('b.bin'), fig); assert.deepEqual(ctl.store.read('c.bin'), repeated);
  const distinct = new Set(served.map(s => s.h));
  assert.equal(served.length, distinct.size, 'no part sent twice');
  assert.equal(distinct.size, 1 + 6 + 1); // main.tex, a.bin's six parts (b.bin is the same), one part for all of c.bin
  const first = bytesOf(served), total = SOURCE.length + 2 * fig.length + repeated.length;
  assert.ok(first < total / 2, `${first} of ${total} bytes`);
  // The connection drops; the kept copy (internet rooms) supplies every part, so the rejoin transfers nothing.
  served.length = 0;
  await helper.call('drop', { peer: host.participants()[0].peer });
  await until(() => ctl.state === 'lost');
  await ctl.rejoin();
  assert.equal(ctl.state, 'live');
  assert.equal(bytesOf(served), 0, 'rejoin resent nothing');
  assert.deepEqual(ctl.store.read('a.bin'), fig);
  ctl.leave(); await host.stop();
});

test('interrupted join: no partial project is exposed; the next join resumes and the owner never resends verified parts', async () => {
  const fig = noise(40 * PART, 11);
  const { host, join, served, helper } = await room([['main.tex', enc(SOURCE)], ['fig.bin', fig]]);
  let exposed = 0;
  const cut = (async () => { await until(() => served.length >= 12); await helper.call('drop', { peer: host.participants()[0].peer }); })();
  await assert.rejects(join('Ada', { keepOnLoss: true, onFs: () => { exposed++; } }));
  await cut;
  assert.equal(exposed, 0);
  const firstRun = new Set(served.map(s => s.h)); served.length = 0;
  assert.ok(firstRun.size >= 12 && firstRun.size < 41);
  const ctl = await join('Ada', { keepOnLoss: true });
  assert.deepEqual(ctl.store.read('fig.bin'), fig);
  const second = served.map(s => s.h), again = second.filter(h => firstRun.has(h));
  // Only parts still in flight at the cut (at most one window) may travel again; everything verified stays.
  assert.ok(again.length <= WINDOW, `resent ${again.length}`);
  assert.equal(new Set([...firstRun, ...second]).size, 41);
  assert.ok(second.length <= 41 - firstRun.size + WINDOW);
  console.log(`# SU-08 resume: first attempt ${firstRun.size} parts, resumed ${second.length} parts (${again.length} in flight at the cut), of 41`);
  ctl.leave(); await host.stop();
});

test('tampered, unrequested or wrong-hash parts are refused and nothing is returned; the owner refuses unknown wants', async () => {
  const a = noise(2 * PART + 5, 3), sent = [], room = { sendTo: async (peer, m) => { sent.push(m); } };
  const manifest = await offerSnapshot(room, 1, { files: [{ path: 'a.bin', bytes: a }], main: null });
  checkParts(manifest);
  const wants = [], receiver = () => new ChunkReceiver({ send: async m => wants.push(m) });
  const parts = () => { const out = new Map(); sent.length = 0; servePart(room, 1, { t: 'want', xfer: manifest.xfer, h: manifest.files[0].parts }); for (const m of sent) out.set(m.h, m); return out; };
  const good = parts();
  // A part whose bytes do not match its hash.
  let r = receiver(); assert.equal(await r.accept(manifest), null); await tick();
  const h0 = manifest.files[0].parts[0], bad = { ...good.get(h0), data: Buffer.from(noise(PART, 99)).toString('base64') };
  await assert.rejects(r.accept(bad), /does not match/);
  await assert.rejects(r.accept(good.get(manifest.files[0].parts[1])), /unexpected/); // the transfer was discarded
  // A part nobody asked for, and a different transfer id.
  r = receiver(); await r.accept(manifest);
  await assert.rejects(r.accept({ ...good.get(h0), xfer: '0'.repeat(32) }), /unexpected/);
  // Every part right but the assembled file's digest wrong: refused at assembly.
  r = receiver(); const lying = { ...manifest, files: [{ ...manifest.files[0], sha256: 'f'.repeat(64) }] };
  await r.accept(lying); await tick();
  for (const m of good.values()) await r.accept(m).catch(() => {});
  assert.equal(r.received, a.length);
  await assert.rejects(r.accept(good.get(h0)), /unexpected/);
  // Honest run returns the exact bytes.
  r = receiver(); await r.accept(manifest); await tick();
  let project = null; for (const m of good.values()) project = await r.accept(m) ?? project;
  assert.deepEqual(project.files.get('a.bin'), a);
  // Malformed manifests are refused before anything is allocated.
  assert.throws(() => checkParts({ ...manifest, files: [{ ...manifest.files[0], parts: manifest.files[0].parts.slice(1) }] }), /Invalid file entry/);
  // Owner side: an unknown hash, too many hashes or a stale transfer id is a protocol error (the host revokes that peer).
  assert.throws(() => servePart(room, 1, { t: 'want', xfer: manifest.xfer, h: ['0'.repeat(64)] }), /Unexpected/);
  assert.throws(() => servePart(room, 1, { t: 'want', xfer: manifest.xfer, h: Array(WINDOW + 1).fill(h0) }), /Unexpected/);
  assert.throws(() => servePart(room, 2, { t: 'want', xfer: manifest.xfer, h: [h0] }), /Unexpected/);
});

test('a slow peer stays bounded: the owner holds at most one window of parts for it, and other members keep editing', async () => {
  const fig = noise(320 * PART, 5); // 20 MiB
  const { host, join, served } = await room([['main.tex', enc(SOURCE)], ['fig.bin', fig]]);
  const ada = await join('Ada'), doc = await ada.join('main.tex');
  // Bo's channel stops draining when the owner serves its first part (a peer that stops reading mid-snapshot).
  const before = new Set(FakePC.all), adaPeer = host.participants()[0].peer, sendTo = host.room.sendTo;
  host.room.sendTo = (peer, m) => { if (m?.t === 'part' && peer !== adaPeer) [...FakePC.all].find(p => !before.has(p) && p.offerer).channel.stall = true; return sendTo(peer, m); };
  const bo = join('Bo'); bo.catch(() => {});
  await until(() => served.some(s => s.peer !== adaPeer));
  await new Promise(r => setTimeout(r, 500));
  const toBo = served.filter(s => s.peer !== adaPeer);
  assert.ok(bytesOf(toBo) <= WINDOW * PART, `owner queued ${bytesOf(toBo)} bytes for the slow peer`);
  assert.equal(await ada.edit('main.tex', { op: [{ p: 0, i: 'x' }], v: doc.v }), doc.v);
  console.log(`# SU-08 slow peer: ${bytesOf(toBo)} part bytes queued for it (bound ${WINDOW * PART}); a 20 MiB push would queue all of it`);
  ada.leave(); await host.stop();
});

test('authorship spans reach a peer that joined by parts unchanged', async () => {
  const { host, join } = await room([['main.tex', enc(SOURCE)]]);
  const ada = await join('Ada'), doc = await ada.join('main.tex');
  await ada.edit('main.tex', { op: [{ p: 0, i: 'AI ' }], v: doc.v, src: 'a:Claude' });
  const first = await ada.join('main.tex');
  const bo = await join('Bo'), seen = await bo.join('main.tex');
  assert.equal(new TextDecoder().decode(bo.store.read('main.tex')), SOURCE); // the snapshot holds the saved file; the log holds the text
  assert.deepEqual(seen.spans, first.spans); assert.equal(seen.text, first.text);
  assert.ok(seen.spans.some(([, k]) => k === 'a:Claude'));
  ada.leave(); bo.leave(); await host.stop();
});

test('edit latency p95 while a 20 MB figure joins over a shared 4 MB/s owner uplink stays within 300 ms', async () => {
  const fig = noise(20 * 1024 * 1024, 9);
  const { host, join } = await room([['main.tex', enc(SOURCE)], ['fig.bin', fig]]);
  const ada = await join('Ada'); let { v } = await ada.join('main.tex');
  link.rate = 4 * 1024; link.busy = 0; // bytes per ms
  const p95 = list => { const s = [...list].sort((x, y) => x - y); return s[Math.min(s.length - 1, Math.ceil(s.length * 0.95) - 1)]; };
  const measure = async (count, while_ = () => true) => {
    const out = [];
    for (let i = 0; i < count && while_(); i++) { const t = performance.now(); v = await ada.edit('main.tex', { op: [{ p: 0, i: 'e' }], v }) + 1; out.push(performance.now() - t); await new Promise(r => setTimeout(r, 20)); }
    return out;
  };
  try {
    const idle = await measure(30);
    let done = false; const started = performance.now();
    const bo = join('Bo').finally(() => { done = true; });
    const busy = await measure(10_000, () => !done);
    const ctl = await bo, seconds = (performance.now() - started) / 1000;
    assert.deepEqual(ctl.store.read('fig.bin'), fig);
    console.log(`# SU-08 edit round trip p95: idle ${p95(idle).toFixed(1)} ms (n=${idle.length}); during 20 MiB join ${p95(busy).toFixed(1)} ms (n=${busy.length}, max ${Math.max(...busy).toFixed(1)}); join ${seconds.toFixed(1)} s`);
    assert.ok(busy.length >= 20);
    assert.ok(p95(busy) <= 300, `p95 ${p95(busy)} ms`);
    ctl.leave();
  } finally { link.rate = 0; ada.leave(); await host.stop(); }
});
