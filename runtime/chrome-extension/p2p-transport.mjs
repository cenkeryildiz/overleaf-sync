// SPDX-License-Identifier: AGPL-3.0-only
// Stage 4 P2P-ROOM-01 transport: browser WebRTC data channels in place of the LAN relay helper and its WebSocket.
// p2pHelper() has the helper shape lan-host.mjs startHost uses (call/send/subscribe/close with peer/data/gone events) and
// p2pSocket() returns a WebSocket-shaped class for lan-guest.mjs joinSession, so the sealed room protocol (lan-room.mjs),
// snapshot transfer, OT and grants run unchanged and end to end inside the channel. The room finder (p2p-signal.mjs) sees only
// WebRTC session descriptions and ICE candidates. Everything from the finder or a peer is untrusted.
//
// SU-01 layered fallback: (1) a direct WebRTC data channel; (2) TURN/TLS 443 is not configured (it needs a provider the user
// approves, with a hard spending cap: ICE_SERVERS in p2p-providers.mjs is the seam); (3) when no direct channel opens within
// DIRECT_TIMEOUT or ICE fails, the same framed room bytes travel through the room finder itself (the approved MQTT brokers) as
// numbered 'data' messages. They are sealed by the room protocol (lan-room.mjs AES-GCM, end to end) and again by the finder's
// passcode-derived key, so a broker sees neither source, passcode nor names. There is no cleartext path.
// SU-02 diagnosis: the participant's own attempt is the probe. Its local ICE candidates show whether STUN answered (a 'srflx'
// candidate), the owner's candidates whether the owner's network did; nothing extra is sent. Each cause has its own message.
import { MAX_MESSAGE, roomLink } from './lan-room.mjs';
import { selectSignaling } from './p2p-signal.mjs';

export const PIECE = 64 * 1024 - 1;           // payload per data-channel message: 64 KiB is the size every WebRTC stack accepts
export const QUEUE_LIMIT = 96 * 1024 * 1024;  // bytes waiting per peer; a full 64 MB snapshot in base64 frames fits, more drops the peer
export const OPEN_TIMEOUT = 20_000;           // a connection attempt that never opens its channel is closed (strangers cannot pile up)
export const MAX_PEERS = 32, CLOSE_GRACE = 2000, DISCONNECT_GRACE = 3000;
export const DIRECT_TIMEOUT = 12_000;           // a direct channel not open by then: try the broker relay within OPEN_TIMEOUT
export const RELAY_PIECE = 24 * 1024;           // keeps each encrypted broker message under the finder's 64 KiB payload bound
export const RELAY_QUEUE_LIMIT = 24 * 1024 * 1024; // bytes waiting per relayed peer; a larger backlog drops the peer (bounded queue)
/** SU-02: one plain sentence per cause; `why` codes come from p2p-signal.mjs RELAY_WHY. No claim that diagnosis fixes anything. */
export const WHY = Object.freeze({
  udp: 'UDP is blocked on this network (the STUN server did not answer)',
  'owner-udp': 'UDP is blocked on the owner’s network',
  nat: 'the two networks do not allow a direct connection (strict NAT or firewall)',
});
/** Room status text for a path: 'direct', 'relay' (connected through the broker) or 'trying-relay' (direct failed, relay pending). */
export function pathText(path, why) {
  if (path === 'direct') return 'Connected directly (peer to peer).';
  const cause = WHY[why] ?? 'no direct connection opened';
  if (path === 'trying-relay') return `No direct connection: ${cause}. Trying the message broker relay…`;
  if (path === 'relay') return `Connected through the message broker relay, end to end encrypted, because ${cause}.`;
  return '';
}
const srflx = c => / typ srflx( |$)/.test(String(c?.candidate ?? ''));
const HIGH = 1024 * 1024, MORE = 0, LAST = 1;
const b64 = bytes => { let text = ''; for (let i = 0; i < bytes.length; i += 0x8000) text += String.fromCharCode(...bytes.subarray(i, i + 0x8000)); return btoa(text); };
const unb64 = text => Uint8Array.from(atob(text), c => c.charCodeAt(0));

/**
 * One reliable ordered channel, framed: every room frame is split into pieces with a 1-byte more/last header and joined again,
 * bounded by MAX_MESSAGE. Sending queues behind the channel's buffer and flushes on `bufferedamountlow`; past QUEUE_LIMIT it fails.
 */
function framed(channel, { onFrame, onFail, piece: PIECE_SIZE = PIECE, limit = QUEUE_LIMIT }) {
  let parts = [], size = 0, queue = [], queued = 0;
  channel.binaryType = 'arraybuffer';
  channel.bufferedAmountLowThreshold = HIGH / 2;
  const flush = () => {
    while (queue.length && channel.readyState === 'open' && channel.bufferedAmount < HIGH) { const piece = queue.shift(); queued -= piece.length; channel.send(piece); }
  };
  channel.onbufferedamountlow = flush;
  channel.onmessage = event => {
    const piece = new Uint8Array(event.data instanceof ArrayBuffer ? event.data : new ArrayBuffer(0));
    if (!piece.length || piece[0] > LAST || (size += piece.length - 1) > MAX_MESSAGE) { onFail(Error('Malformed message')); return; }
    parts.push(piece.subarray(1));
    if (piece[0] === MORE) return;
    const frame = new Uint8Array(size); let at = 0; for (const p of parts) { frame.set(p, at); at += p.length; }
    parts = []; size = 0; onFrame(frame);
  };
  return bytes => {
    if (bytes.length > MAX_MESSAGE) throw Error('Message too large');
    for (let at = 0; at < bytes.length || at === 0; at += PIECE_SIZE) {
      const body = bytes.subarray(at, at + PIECE_SIZE), piece = new Uint8Array(body.length + 1);
      piece[0] = at + PIECE_SIZE >= bytes.length ? LAST : MORE; piece.set(body, 1);
      queue.push(piece); queued += piece.length;
      if (at + PIECE_SIZE >= bytes.length) break;
    }
    if (queued > limit) { queue = []; queued = 0; onFail(Error('The peer is not keeping up')); return; }
    flush();
  };
}

/**
 * Rung 3: a channel-shaped object over the room finder for framed(). Pieces are numbered and sent one after another (each waits
 * for the finder to accept the previous one: bufferedAmount is what is still unsent). Duplicates (several brokers) are dropped;
 * a gap closes the channel, so a lost piece ends the session instead of corrupting it. close() sends 'bye' after queued pieces.
 */
function relayChannel(finder, to, first) {
  let out = 0, expect = 1, tail = Promise.resolve(first).catch(() => {});
  const ch = { readyState: 'open', bufferedAmount: 0, binaryType: 'arraybuffer', bufferedAmountLowThreshold: 0,
    send(piece) {
      if (ch.readyState !== 'open') throw Error('not open');
      const n = ++out, size = piece.length; ch.bufferedAmount += size;
      tail = tail.then(() => finder.send(to, { t: 'data', n, d: b64(piece) })).catch(() => {})
        .then(() => { ch.bufferedAmount -= size; if (ch.bufferedAmount <= ch.bufferedAmountLowThreshold) ch.onbufferedamountlow?.(); });
    },
    receive(m) {
      if (ch.readyState !== 'open' || m.n < expect) return;
      if (m.n > expect) { ch.close(); return; }
      expect++; ch.onmessage?.({ data: unb64(m.d).buffer });
    },
    close() {
      if (ch.readyState !== 'open') return tail;
      ch.readyState = 'closed'; queueMicrotask(() => ch.onclose?.());
      return (tail = tail.then(() => finder.send(to, { t: 'bye' })).catch(() => {}));
    },
  };
  return ch;
}

// A transient network change may recover; repeated state events must not postpone a persistent loss.
function watchConnection(pc, onLost) {
  let timer = null;
  const clear = () => { clearTimeout(timer); timer = null; };
  pc.onconnectionstatechange = () => {
    if (pc.connectionState === 'connected') clear();
    else if (pc.connectionState === 'failed' || pc.connectionState === 'closed') { clear(); onLost(); }
    else if (pc.connectionState === 'disconnected' && timer === null) timer = setTimeout(() => {
      timer = null; if (pc.connectionState !== 'connected') onLost();
    }, DISCONNECT_GRACE);
  };
  return () => { clear(); pc.onconnectionstatechange = null; };
}

const noFinder = () => Error('Internet rooms are not available: no room finder is configured');
const candidate = c => c && { candidate: c.candidate, sdpMid: c.sdpMid, sdpMLineIndex: c.sdpMLineIndex };

/**
 * Owner side: stands in for the LAN helper in startHost({ helper }). 'open' registers the room with the finder and answers
 * offers; each opened channel is one peer. 'addresses' reports none (internet rooms bind nothing), 'admit' is a no-op and 'drop'
 * closes that peer's connection. `state` is 'up' or 'down' (finder outage: open rooms keep working, new joins wait).
 */
export function p2pHelper({ signaling = selectSignaling(), RTC = globalThis.RTCPeerConnection, iceServers = [], passcodes = () => [] } = {}) {
  const listeners = new Set(), peers = new Map(), byFrom = new Map(); let next = 1, finder = null, closed = false;
  const helper = { state: 'down', get peers() { return peers.size; },
    /** Path per connected remote peer: what the room status shows (SU-01). */
    paths: () => [...peers].filter(([, p]) => p.open && !p.local).map(([peer, p]) => ({ peer, path: p.relay ? 'relay' : 'direct', why: p.relay || null })) };
  const emit = event => { for (const listener of listeners) listener(event); };
  const end = (peer, notify = true) => {
    const p = peers.get(peer); if (!p) return;
    peers.delete(peer); byFrom.delete(p.from); clearTimeout(p.timer); p.stopWatching?.();
    // The channel closes first so messages already queued (e.g. 'revoked') still arrive; closing the connection at once discards them.
    if (p.local) { p.local.closedByHelper(); if (p.open && notify) emit({ ev: 'gone', peer }); return; }
    const pc = p.pc, later = setTimeout(() => { try { pc.close(); } catch {} }, CLOSE_GRACE);
    if (p.channel) p.channel.onclose = () => { clearTimeout(later); try { pc.close(); } catch {} };
    try { p.channel?.close(); } catch {} if (!p.channel) { clearTimeout(later); try { pc.close(); } catch {} }
    if (!p.relay) try { finder?.send(p.from, { t: 'bye' }); } catch {} // a relay channel sends its own 'bye' after its queued pieces
    if (p.open && notify) emit({ ev: 'gone', peer });
  };
  const onSignal = (from, message) => {
    if (closed || typeof from !== 'string' || from.length > 64) return;
    const known = byFrom.get(from), p = known && peers.get(known);
    if (message.t === 'offer' && !p) {
      if (peers.size >= MAX_PEERS) { try { finder.send(from, { t: 'bye' }); } catch {} return; }
      const peer = next++, pc = new RTC({ iceServers }), entry = { from, pc, open: false, chain: Promise.resolve(), channel: null, send: null };
      entry.timer = setTimeout(() => end(peer), OPEN_TIMEOUT);
      peers.set(peer, entry); byFrom.set(from, peer);
      pc.onicecandidate = event => { if (event.candidate) try { finder.send(from, { t: 'ice', c: candidate(event.candidate) }); } catch {} };
      entry.stopWatching = watchConnection(pc, () => end(peer));
      pc.ondatachannel = ({ channel }) => {
        if (entry.channel) { channel.close(); return; } // one channel per peer
        entry.channel = channel;
        entry.send = framed(channel, { onFrame: bytes => emit({ ev: 'data', peer, data: b64(bytes) }), onFail: () => end(peer) });
        channel.onopen = () => { clearTimeout(entry.timer); entry.open = true; emit({ ev: 'peer', peer }); };
        channel.onclose = () => end(peer);
      };
      entry.chain = entry.chain.then(async () => {
        await pc.setRemoteDescription({ type: 'offer', sdp: message.sdp });
        await pc.setLocalDescription(await pc.createAnswer());
        finder.send(from, { t: 'answer', sdp: pc.localDescription.sdp });
      }).catch(() => end(peer));
      return;
    }
    if (message.t === 'relay' && !p?.open) { // rung 3: no direct channel opened; carry the same framed bytes through the finder
      let peer = known;
      if (!p) {
        if (peers.size >= MAX_PEERS) { try { finder.send(from, { t: 'bye' }); } catch {} return; }
        peer = next++; peers.set(peer, { from, open: false }); byFrom.set(from, peer);
      }
      const entry = peers.get(peer); clearTimeout(entry.timer); entry.stopWatching?.(); entry.stopWatching = null;
      if (entry.channel) { entry.channel.onclose = null; try { entry.channel.close(); } catch {} }
      try { entry.pc?.close(); } catch {} entry.pc = null;
      entry.relay = message.why ?? 'nat';
      let ack; try { ack = finder.send(from, { t: 'relay' }); } catch { end(peer); return; }
      entry.channel = relayChannel(finder, from, ack);
      entry.send = framed(entry.channel, { onFrame: bytes => emit({ ev: 'data', peer, data: b64(bytes) }), onFail: () => end(peer), piece: RELAY_PIECE, limit: RELAY_QUEUE_LIMIT });
      entry.channel.onclose = () => end(peer);
      entry.open = true; emit({ ev: 'peer', peer });
      return;
    }
    if (!p) return;
    if (message.t === 'data') { if (p.relay) p.channel.receive(message); return; }
    if (message.t === 'ice') p.chain = p.chain.then(() => p.pc.addIceCandidate(message.c)).catch(() => {}); // a bad candidate is skipped, not fatal
    else if (message.t === 'bye' && (!p.open || p.relay)) end(known); // an open direct channel ends only on its own close: the finder cannot cut it
  };
  Object.assign(helper, {
    async call(op, args = {}) {
      if (op === 'addresses') return { addresses: [] };
      if (op === 'admit') return {};
      if (op === 'drop') { end(args.peer); return {}; }
      if (op === 'open') {
        if (!signaling) throw noFinder();
        if (finder) throw Error('This room is already open');
        finder = await signaling.open({ roomId: args.room, role: 'owner', passcodes: passcodes(), onSignal, onState: up => { helper.state = up ? 'up' : 'down'; if (!up) for (const [peer, p] of [...peers]) if (p.relay) end(peer); } });
        helper.state = 'up';
        return { port: 0, link: roomLink(args.room) };
      }
      if (op === 'close') { helper.close(); return {}; }
      throw Error('Unknown request');
    },
    send(message) { if (message?.op === 'send') { const p = peers.get(message.peer); if (p?.open) p.send(unb64(message.data)); } },
    subscribe(listener) { listeners.add(listener); return () => listeners.delete(listener); },
    /** The passcodes changed (removal): the finder re-keys; open connections are unaffected. */
    rekey: () => finder?.rekey?.(passcodes()),
    /**
     * In-memory participant connection to this coordinator, WebSocket-shaped like p2pSocket's class: the member whose computer
     * coordinates keeps its own participant session (and editor) and reaches its own room without any network.
     */
    connectLocal(url) {
      const peer = next++, socket = { url, binaryType: 'arraybuffer', readyState: 0 }, entry = { from: `local${peer}`, open: false, local: socket };
      entry.send = bytes => { const copy = bytes.slice(); queueMicrotask(() => { if (socket.readyState === 1) socket.onmessage?.({ data: copy.buffer }); }); };
      socket.send = bytes => { if (socket.readyState !== 1) throw Error('Not connected'); const copy = new Uint8Array(bytes).slice(); queueMicrotask(() => { if (peers.get(peer) === entry) emit({ ev: 'data', peer, data: b64(copy) }); }); };
      socket.close = () => { if (socket.readyState === 3) return; const was = socket.readyState; socket.readyState = 3; if (peers.get(peer) === entry) { peers.delete(peer); if (entry.open) emit({ ev: 'gone', peer }); } if (was === 1) queueMicrotask(() => socket.onclose?.()); };
      socket.closedByHelper = () => { if (socket.readyState === 3) return; socket.readyState = 3; queueMicrotask(() => socket.onclose?.()); };
      if (closed) { queueMicrotask(() => socket.onerror?.(Error('The room is closed'))); socket.readyState = 3; return socket; }
      peers.set(peer, entry);
      queueMicrotask(() => { if (socket.readyState !== 0) return; entry.open = true; socket.readyState = 1; emit({ ev: 'peer', peer }); socket.onopen?.(); });
      return socket;
    },
    close() { if (closed) return; closed = true; for (const peer of [...peers.keys()]) end(peer); finder?.close(); finder = null; helper.state = 'down'; },
  });
  return helper;
}

/**
 * Participant side: a WebSocket-shaped class (`new Socket('p2p:<roomId>')`) for joinSession. It offers one data channel to the
 * room's owner through the finder; once open, the finder is left and the session no longer depends on it.
 */
export function p2pSocket({ signaling = selectSignaling(), RTC = globalThis.RTCPeerConnection, iceServers = [], passcode = () => null, onPath = () => {} } = {}) {
  return class P2PSocket {
    #pc = null; #channel = null; #finder = null; #send = null; #state = 0; #timer; #deadline; #stopWatching; #srflx = false; #ownerSrflx = false; #why = null;
    constructor(url) {
      this.url = url; this.binaryType = 'arraybuffer';
      const roomId = /^p2p:([A-Za-z0-9_-]{22})$/.exec(String(url))?.[1];
      queueMicrotask(() => this.#start(roomId).catch(error => this.#fail(error)));
    }
    get readyState() { return this.#state; }
    /** 'direct' or 'relay' once open; `why` is the cause code when the direct path failed. */
    get path() { return this.#state !== 1 ? null : this.#why ? 'relay' : 'direct'; }
    get why() { return this.#why; }
    async #start(roomId) {
      if (!roomId) throw Error('This is not a valid room link');
      if (!signaling) throw noFinder();
      this.#finder = await signaling.open({ roomId, role: 'peer', passcodes: [passcode()].filter(Boolean), onSignal: (from, m) => this.#signal(from, m),
        onState: up => { if (!up && this.#why) this.close(); } }); // on the relay path the finder is the connection
      if (this.#state !== 0) { this.#finder.close(); return; }
      const pc = this.#pc = new RTC({ iceServers }), channel = this.#channel = pc.createDataChannel('room', { ordered: true });
      this.#send = framed(channel, { onFrame: bytes => this.onmessage?.({ data: bytes.buffer }), onFail: () => this.close() });
      channel.onopen = () => this.#opened();
      channel.onclose = () => this.#end();
      this.#stopWatching = watchConnection(pc, () => this.#state === 0 ? this.#fallback() : this.close());
      pc.onicecandidate = event => { if (!event.candidate) return; if (srflx(event.candidate)) this.#srflx = true; try { this.#finder?.send('owner', { t: 'ice', c: candidate(event.candidate) }); } catch {} };
      this.#timer = setTimeout(() => this.#fallback(), DIRECT_TIMEOUT);
      this.#deadline = setTimeout(() => this.#fail(Error(this.#why
        ? `Cannot connect to this room: ${WHY[this.#why]}, and the owner did not answer through the message broker relay. Keep the owner’s shared project open; the owner may need the current extension version`
        : 'The room did not open a connection. Keep the owner’s shared project open')), OPEN_TIMEOUT);
      await pc.setLocalDescription(await pc.createOffer());
      this.#finder.send('owner', { t: 'offer', sdp: pc.localDescription.sdp });
    }
    #opened() {
      if (this.#state !== 0) return;
      clearTimeout(this.#timer); clearTimeout(this.#deadline); this.#state = 1;
      if (!this.#why) { this.#finder?.close(); this.#finder = null; }
      onPath(this.path, this.#why); this.onopen?.();
    }
    /** SU-02: the cause comes from this attempt's own candidates; then rung 3 (the broker relay). */
    #fallback() {
      if (this.#state !== 0 || this.#why || !this.#finder) return;
      this.#why = !this.#srflx ? 'udp' : !this.#ownerSrflx ? 'owner-udp' : 'nat';
      clearTimeout(this.#timer); this.#stopWatching?.(); this.#stopWatching = null;
      const old = this.#channel; old.onopen = old.onclose = null; try { old.close(); } catch {} try { this.#pc.close(); } catch {} this.#pc = null;
      onPath('trying-relay', this.#why);
      const channel = this.#channel = relayChannel(this.#finder, 'owner');
      this.#send = framed(channel, { onFrame: bytes => this.onmessage?.({ data: bytes.buffer }), onFail: () => this.close(), piece: RELAY_PIECE, limit: RELAY_QUEUE_LIMIT });
      channel.onclose = () => this.#end();
      try { this.#finder.send('owner', { t: 'relay', why: this.#why }); } catch (error) { this.#fail(error); }
    }
    #signal(from, m) {
      if (from !== 'owner' || this.#state === 3) return;
      if (this.#why) {
        if (m.t === 'relay') this.#opened();
        else if (m.t === 'data' && this.#state === 1) this.#channel.receive(m);
        else if (m.t === 'bye') { if (this.#state === 0) this.#fail(Error('The room refused the connection')); else this.#end(); }
        return;
      }
      if (!this.#pc || this.#state !== 0) return;
      if (m.t === 'answer') this.#pc.setRemoteDescription({ type: 'answer', sdp: m.sdp }).catch(() => this.#fallback());
      else if (m.t === 'ice') { if (srflx(m.c)) this.#ownerSrflx = true; this.#pc.addIceCandidate(m.c).catch(() => {}); }
      else if (m.t === 'bye') this.#fallback(); // the owner gave up on the direct attempt (or is full: then the relay request is refused too)
    }
    #fail(error) { if (this.#state === 0) { this.#state = 3; this.#teardown(); this.onerror?.(error); } else this.close(); }
    #teardown() {
      clearTimeout(this.#timer); clearTimeout(this.#deadline); this.#stopWatching?.(); this.#stopWatching = null;
      const finder = this.#finder; this.#finder = null;
      let closing; try { closing = this.#channel?.close(); } catch {} try { this.#pc?.close(); } catch {}
      Promise.resolve(closing).then(() => finder?.close()); // a relay channel says 'bye' through the finder first
    }
    #end() { if (this.#state === 3) return; const was = this.#state; this.#state = 3; this.#teardown(); if (was === 1) this.onclose?.(); }
    send(bytes) { if (this.#state !== 1) throw Error('Not connected'); this.#send(bytes instanceof Uint8Array ? bytes : new Uint8Array(bytes)); }
    close() { if (this.#state === 0) { this.#state = 3; this.#teardown(); return; } this.#end(); }
  };
}
