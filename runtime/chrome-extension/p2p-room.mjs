// SPDX-License-Identifier: AGPL-3.0-only
// Stage 4 internet room: one facade for every role a peer can have. Composes the stage 2 session (lan-host.mjs startHost as
// coordinator, lan-guest.mjs joinSession as participant) over WebRTC (p2p-transport.mjs) with the owner-signed member list
// (p2p-membership.mjs), member identities (p2p-identity.mjs) and the log replica (p2p-replica.mjs).
//
// Roles. The coordinator orders edits (CE+ OT needs one). The link creator coordinates first; when the coordinator disappears the
// members listed in its last succession order try, one after another (STEP apart), to take over: the first that registers the room
// with the room finder becomes coordinator of the next epoch, seeded from its replica, and everyone else rejoins it with their
// unchanged session (same client id, so a resubmitted edit is acknowledged, never applied twice). Members holding confirmed
// entries the successor lacks send them first (catch-up); a refused or diverged catch-up goes through the explicit conflict path.
// SU-04: members in the succession list keep a warm finder connection and a replica of every shared text file, so the successor
// starts from its replica text (also in the project it offers) and rejoining members re-download only the parts that differ.
// Coordinators prove their epoch with a member signature; peers refuse a lower epoch (a stale coordinator). Ownership is separate
// from coordination: only the signed member list grants roles, so coordinating never makes anyone owner.
//
// Honest limits: the coordinator sees every edit (it is a member); a malicious coordinator can withhold or reorder edits and grant
// copy tickets it should not (application permissions, as in stage 2), but it cannot forge membership, ownership or another
// member's identity. Unsent text in a coordinator that steps down after a split is rejected back to its editor (rare: split brain).
// RC-05: succession order, epoch precedence, join verdicts, election timing and message shapes are rules of latex-core (collab.rs); this
// module keeps the timers, the transport and the sessions. Electing a coordinator never grants ownership: only the signed member list does.
import { run } from './core.mjs';
import { startHost } from './lan-host.mjs';
import { sha256 } from './lan-transfer.mjs';
import { joinSession } from './lan-guest.mjs';
import { newRoomSecrets, parseJoinLink, roomLink, joinBinding, normalizePasscode, validUsername } from './lan-room.mjs';
import { p2pHelper, p2pSocket } from './p2p-transport.mjs';
import { selectSignaling } from './p2p-signal.mjs';
import { ICE_SERVERS } from './p2p-providers.mjs';
import { identityStore, verify, KEY } from './p2p-identity.mjs';
import { Membership } from './p2p-membership.mjs';
import { Replica } from './p2p-replica.mjs';
import { PrivateChat, chatPair, keyBytes } from './private-chat.mjs';

// SU-04: the coordinator beats every HEARTBEAT ms; a member that hears nothing for LOSS ms treats it as gone (a crashed
// computer whose WebRTC connection has not noticed yet). LOSS tolerates Chrome's 1 s timer alignment in a hidden tab.
export const { step: STEP, fillWindow: FILL_WINDOW, giveUp: GIVE_UP, heartbeat: HEARTBEAT, loss: LOSS } = run('collab.constants').p2p;
const encoder = new TextEncoder(), decoder = new TextDecoder();
const quiet = (op, args) => { try { return run(op, args); } catch { return null; } }; // a message the wasm boundary cannot carry is ignored, as a malformed one is
const sleep = ms => new Promise(resolve => setTimeout(resolve, ms));
const randomHex = n => Array.from(crypto.getRandomValues(new Uint8Array(n)), b => b.toString(16).padStart(2, '0')).join('');
const epochBytes = (room, epoch, key) => encoder.encode(JSON.stringify(['latex-p2p-epoch-v1', room, epoch, key]));
const coordinates = member => member?.role === 'online' || member?.role === 'copy'; // a viewer never coordinates: the coordinator orders (and could write) every edit
const within = (path, root) => path === root || path.startsWith(root + '/');
const net = o => ({ signaling: o.signaling ?? selectSignaling(), RTC: o.RTC ?? globalThis.RTCPeerConnection, iceServers: o.iceServers ?? [...ICE_SERVERS] });

/** In-memory project for a peer that coordinates without the owner's editor project (a successor, or a reopened copy). */
function memorySource({ files, docs, folders, main }, events, texts = new Map()) { // texts: live text per document that is newer than its bytes (a successor's replica)
  return {
    tree: () => ({ main, folders: [...folders], docs: [...docs], files: [...files].map(([path, bytes]) => ({ path, bytes: texts.has(path) ? encoder.encode(texts.get(path)) : bytes })) }),
    text: path => docs.has(path) && files.has(path) ? { text: texts.get(path) ?? decoder.decode(files.get(path)), version: 0 } : null,
    persist: (path, text) => { texts.set(path, text); events.persist?.(path, text); },
    apply(op) {
      if (op.kind === 'doc') { files.set(op.path, new Uint8Array()); docs.add(op.path); }
      else if (op.kind === 'put') { files.set(op.path, op.bytes); texts.delete(op.path); if (op.doc) docs.add(op.path); else docs.delete(op.path); }
      else if (op.kind === 'relocate') for (const path of [...files.keys()]) { if (!within(path, op.from)) continue; const to = op.to + path.slice(op.from.length); files.set(to, files.get(path)); files.delete(path); if (texts.has(path)) { texts.set(to, texts.get(path)); texts.delete(path); } if (docs.delete(path)) docs.add(to); }
      else if (op.kind === 'remove') for (const path of [...files.keys()]) if (within(path, op.from)) { files.delete(path); texts.delete(path); docs.delete(path); }
      else if (op.kind === 'main') main = op.path;
      events.onFs?.(op);
    },
  };
}

/**
 * Starts coordinating epoch `ctx.epoch`. ctx: { roomId, passcode, retired, identity, username, membership, epoch, net, events }.
 * Rejects with 'This room is already open' when another peer holds the room at the finder (it won the takeover).
 */
async function coordinate(ctx, { source, seed = {}, client, standby, review = [], expect = [] }) {
  const { events } = ctx, sent = new Set(), order = new Map(); // order: member key -> first time seen, for the succession list
  const claim = { t: 'epoch', room: ctx.roomId, epoch: ctx.epoch, key: ctx.identity.key, sig: await ctx.identity.sign(epochBytes(ctx.roomId, ctx.epoch, ctx.identity.key)) };
  const fillUntil = Date.now() + FILL_WINDOW;
  // Rejoining members must restore confirmed entries before any survivor resends its unconfirmed edits.
  const pending = new Set(expect.filter(name => ctx.membership.members.some(m => m.name === name && coordinates(m))));
  let release, fillTimer;
  const settled = new Promise(resolve => { release = () => { clearTimeout(fillTimer); pending.clear(); resolve(); }; });
  if (!pending.size) release();
  else { fillTimer = setTimeout(release, FILL_WINDOW); fillTimer.unref?.(); }
  const signaling = standby ? { open: o => ctx.net.signaling.open({ ...o, standby }) } : ctx.net.signaling; // SU-04: no fresh listen
  let host; const helper = p2pHelper({ ...ctx.net, signaling, passcodes: () => [ctx.passcode, ...ctx.retired] });
  const succession = () => run('collab.p2p_succession', { me: ctx.identity.key, owner: ctx.membership.owner, entries: host.participants().map(p => ({ id: p.id, role: ctx.membership.member(p.id)?.role ?? null, order: order.get(p.id) })) });
  const announce = () => host.room.broadcast({ t: 'succession', keys: succession() }).catch(() => {});
  const passcodes = () => ({ t: 'passcodes', current: ctx.passcode, retired: ctx.retired });
  /** After any member-list change: apply roles to connected peers; a removal rotates the passcode for new joins. */
  const enforce = async () => {
    let removed = false;
    for (const p of host.participants()) {
      const m = p.id && ctx.membership.member(p.id);
      if (!p.id) continue;
      if (!m) { removed = true; await host.revoke(p.peer); } else if (m.role !== p.grant) await host.setGrant(p.peer, m.role).catch(() => {});
    }
    if (removed) { ctx.passcode = host.room.rotatePasscode(); ctx.retired = host.room.retired; helper.rekey()?.catch?.(() => {}); await host.room.broadcast(passcodes()).catch(() => {}); events.onPasscode?.(ctx.passcode); }
    announce(); events.onMembers?.(ctx.membership.members, ctx.membership.frozen);
  };
  const apply = async doc => {
    const result = await ctx.membership.accept(doc);
    if (result === 'applied' || result === 'conflict') { await host?.room.broadcast({ t: 'members', docs: [doc] }).catch(() => {}); if (host) await enforce(); }
    return result;
  };
  const checkJoin = async ({ name, id, proof, roomId, binding, retired }) => {
    if (typeof id !== 'string' || !KEY.test(id) || !await verify(id, proof, joinBinding(roomId, binding.owner, binding.nonce, name))) return { refuse: 'This room needs the current version of the extension' };
    const m = ctx.membership.member(id), verdict = run('collab.p2p_join', { member: m ? { name: m.name, role: m.role } : null, name, removed: !m && ctx.membership.removed(id), retired, owner: ctx.identity.key === ctx.membership.owner });
    if (verdict.grant) return { grant: verdict.grant };
    if (verdict.refuse) return { refuse: verdict.refuse };
    try { await apply(await ctx.membership.setMember(ctx.identity, id, name, 'online')); }
    catch (error) { return { refuse: /Duplicate member name/.test(error.message) ? 'That name is already used in this room' : 'The member list cannot change right now' }; }
    return { grant: 'online' };
  };
  const onMember = (peer, m) => (async () => {
    const from = host.participants().find(p => p.peer === peer);
    if (!from?.id) return;
    if (m.caughtUp === true) {
      pending.delete(from.name); if (!pending.size) release();
      await settled;
      return host.room.sendTo(peer, { t: 'member', caughtUp: true });
    }
    if (Array.isArray(m.docs) && m.docs.length <= 64) {
      for (const doc of m.docs) {
        const result = await apply(doc).catch(() => 'forged');
        if (result === 'forged') return host.revoke(peer);
        if (result === 'gap') return host.room.sendTo(peer, { t: 'members', docs: ctx.membership.chain() });
      }
    } else if (m.offer && typeof m.to === 'string') { // a transfer offer travels to its recipient, who verifies it on acceptance
      const to = host.participants().find(p => p.id === m.to);
      if (to && from.id === ctx.membership.owner) await host.room.sendTo(to.peer, { t: 'offer', doc: m.offer });
      else if (m.to === ctx.identity.key && from.id === ctx.membership.owner) events.onTransferOffer?.(m.offer);
    } else if (m.epoch && typeof m.epoch === 'object') { // a member reports a newer coordinator: verify it, then step down
      const c = m.epoch;
      if (run('collab.p2p_supersedes', { epoch: c.epoch, key: c.key, ctxEpoch: ctx.epoch, me: ctx.identity.key, isMember: coordinates(ctx.membership.member(c.key)) }) &&
        await verify(c.key, c.sig, epochBytes(ctx.roomId, c.epoch, c.key))) ctx.stepDown?.(c);
    }
  })().catch(() => {});
  host = await startHost({
    compile: false, helper, source, secrets: { roomId: ctx.roomId, passcode: ctx.passcode, retired: ctx.retired }, client, seed, checkJoin, onMember, review, expect, onReview: (...a) => { if (!ctx.localParticipant) events.onReview?.(...a); }, onDm: (...a) => { if (!ctx.localParticipant) { ctx.dmChat?.receive(...a); events.onDm?.(...a); } },
    // Catch-up window: copy members may fill anyone's entries, other members only their own. shortcut: copy members are trusted; signed entries would remove that trust
    fillable: (peer) => run('collab.p2p_fill', { inWindow: Date.now() < fillUntil, role: ctx.membership.member(host.participants().find(p => p.peer === peer)?.id)?.role ?? null }),
    // A successor's editor is still a participant; its local connection delivers these events once.
    onEntry: (...a) => { if (!ctx.localParticipant) events.onEntry?.(...a); },
    onRemote: (...a) => { if (!ctx.localParticipant) events.onRemote?.(...a); }, onCursor: (...a) => { if (!ctx.localParticipant) events.onCursor?.(...a); }, onPool: () => {}, onLost: () => events.onLost?.('The room finder connection was lost', { retrying: false }),
    onPeers: names => {
      for (const p of host?.participants() ?? []) if (!sent.has(p.peer)) {
        sent.add(p.peer); if (p.id && !order.has(p.id)) order.set(p.id, order.size);
        host.room.sendTo(p.peer, { t: 'members', docs: ctx.membership.chain() }).then(() => host.room.sendTo(p.peer, { ...claim, catchingUp: pending.size > 0 })).then(() => host.room.sendTo(p.peer, passcodes())).catch(() => {});
      }
      for (const peer of [...sent]) if (!host.participants().some(p => p.peer === peer)) sent.delete(peer);
      if (host) announce();
      events.onPeers?.(names);
    },
  }).catch(error => { release(); throw error; });
  ctx.retired = host.room.retired;
  const beat = setInterval(() => host.room.broadcast({ t: 'beat' }).catch(() => {}), HEARTBEAT); beat.unref?.();
  const stop = host.stop; host.stop = (...a) => { release(); clearInterval(beat); return stop(...a); };
  return { host, helper, apply, succession };
}

/**
 * The facade a page holds. A member's page always works through its participant session (`ctl`, what lan-ui/native-workspace
 * use); when this computer coordinates as well (takeover, reopen), that session reaches the local coordinator in memory
 * (p2pHelper.connectLocal), so the editor never changes role and unsent edits are resent by the ordinary rejoin (same ids).
 * Only the room's creator works through the coordinator directly (its own project is the source).
 */
function facade(ctx) {
  let coord = null, ctl = null, replica = null, leaving = false, electing = false, standby = null, presenceNames = []; // presenceNames: the last list the coordinator sent (its own name first)
  const { events } = ctx;
  /**
   * SU-04: every member that does not coordinate keeps a listening finder connection (p2p-signal.mjs standby): the successor takes
   * the room over it, the others rejoin over it, so a handover opens no new broker connection. Cost: one idle subscription per broker.
   */
  const syncStandby = () => {
    const next = !coord && !leaving && ctl && ctl.state !== 'ended' && ctx.succession?.includes(ctx.identity.key) && ctx.net.signaling.standby;
    if (!next) { standby?.then(s => s?.close()); standby = null; return; }
    if (standby) return;
    const mine = standby = ctx.net.signaling.standby({ roomId: ctx.roomId, passcodes: [ctx.passcode, ...ctx.retired] }).catch(() => null);
    mine.then(s => { if (!s && standby === mine) standby = null; }); // unreachable now: the next succession message tries again
  };
  const warm = { open: async o => { const ready = o.role === 'peer' ? await standby : null; if (ready) standby = null; return ctx.net.signaling.open({ ...o, standby: ready?.alive ? ready : undefined }).finally(() => ready?.close()); } }; // a rejoin uses the warm connection once
  const Remote = p2pSocket({ ...ctx.net, ...(ctx.net.signaling.standby ? { signaling: warm } : {}), passcode: () => ctx.passcode, onPath: (path, why) => { ctx.path = { path, why }; events.onPath?.(path, why); } });
  let remote = null; // the newest network connection; a coordinator on this computer is reached in memory and needs no watch
  class Socket { constructor(url) { return (remote = ctx.local ? null : new Remote(url)) ?? ctx.local.connectLocal(url); } } // eslint-disable-line no-constructor-return
  const session = () => ctl ?? coord?.host;
  const self = {
    get role() { return coord ? 'coordinator' : ctl ? 'participant' : 'none'; },
    get ctl() { return ctl; },
    get host() { return coord?.host ?? null; },
    get link() { return roomLink(ctx.roomId); },
    get passcode() { return ctx.passcode; },
    get epoch() { return ctx.epoch; },
    get members() { return ctx.membership?.members ?? []; },
    get me() { return ctx.identity.key; },
    /** Names of the members online now, this computer's own included (S4-07 and the People list); empty-handed once the coordinator is lost. */
    get online() { return new Set(coord ? [ctx.username, ...coord.host.participants().map(p => p.name)] : ctl?.state === 'live' ? [ctx.username, ...presenceNames] : []); },
    get owner() { return ctx.membership?.owner === ctx.identity.key; },
    /** GH-03: what the GitHub saving rule needs (github.sync_publisher): who coordinates, each member's role and the take-over order of those present. */
    get publishView() { return { me: ctx.identity.key, coordinator: coord ? ctx.identity.key : ctx.claim?.key ?? null, roles: Object.fromEntries((ctx.membership?.members ?? []).map(m => [m.key, m.role])), succession: coord ? coord.succession() : ctx.succession ?? [] }; },
    get ownerKey() { return ctx.membership?.owner; },
    get backupKey() { return ctx.membership?.backup ?? null; },
    get frozen() { return !!ctx.membership?.frozen; },
    get session() { return session(); },
    /** SU-01: this computer's path to the coordinator ({path, why}), or per peer when it coordinates (p2pHelper.paths). */
    get path() { return coord ? null : ctx.path ?? null; },
    get paths() { return coord?.helper.paths() ?? []; },
    join: path => Promise.resolve(session().join(path)),
    edit: (path, update) => session().edit(path, update),
    fs: op => session().fs(op),
    cursor: c => session().cursor(c),
    /** SU-09: chat, comments and tracked changes through whichever session this computer works through (see review.mjs). */
    get review() { return session().review; },
    /** Private chat transport (private-chat.mjs); sealed envelopes only. */
    get dm() { return session().dm; },
    /**
     * This member's private chats (private-chat.mjs), created once. Hellos are signed with the room identity and checked against the
     * key the owner-signed member list holds for that name, so no coordinator can put in its own key.
     */
    async privateChat({ onChange = () => {} } = {}) {
      if (ctx.dmChat) return ctx.dmChat;
      const { pair, pub } = await chatPair(), check = async (name, key, sig) => { const m = ctx.membership.members.find(x => x.name === name); return !!m && verify(m.key, sig, keyBytes(ctx.roomId, name, key)); };
      return (ctx.dmChat = new PrivateChat({ send: (to, env) => self.dm.send(to, env), me: ctx.username, roomId: ctx.roomId, pair, pub, identity: ctx.identity, verify: check, onChange }));
    },
    // ---- membership (owner, backup, transfer recipient); documents go through the coordinator, which every peer re-verifies ----
    async sign(make) {
      const doc = await make(ctx.membership, ctx.identity);
      if (coord) { if (await coord.apply(doc) === 'conflict') throw Error('Permission changes are frozen: two different member lists exist'); }
      else { if (await ctx.membership.accept(doc) === 'conflict') throw Error('Permission changes are frozen'); await ctl.session.send({ t: 'member', docs: [doc] }); }
      events.onMembers?.(ctx.membership.members, ctx.membership.frozen);
    },
    setRole: (key, role) => self.sign((m, id) => m.setMember(id, key, m.member(key)?.name ?? '', role)),
    remove: key => self.sign((m, id) => m.remove(id, key)),
    setBackup: key => self.sign((m, id) => m.setBackup(id, key)),
    claimOwnership: () => self.sign((m, id) => m.claim(id)),
    async offerTransfer(key) {
      const offer = await ctx.membership.offerTransfer(ctx.identity, key);
      if (coord) { const to = coord.host.participants().find(p => p.id === key); if (!to) throw Error('That member is not online'); await coord.host.room.sendTo(to.peer, { t: 'offer', doc: offer }); }
      else await ctl.session.send({ t: 'member', offer, to: key });
    },
    acceptTransfer: offer => self.sign((m, id) => m.acceptTransfer(id, offer)),
    /** A copy holder's saved room state for reopening without anyone online: no passcode (asked again), no session data. */
    async saveForReopen(save) {
      const meta = async files => ({ roomId: ctx.roomId, chain: ctx.membership.chain(), epoch: ctx.epoch,
        heads: ctl ? replica.heads() : Object.fromEntries(Object.entries(coord.host.docs()).map(([p, d]) => [p, { v: d.version, at: d.log.at(-1)?.id ?? null }])),
        digests: Object.fromEntries(await Promise.all(files.map(async f => [f.path, await sha256(f.bytes)]))) });
      if (ctl) return ctl.saveCopy(async (resources, copy) => save({ files: copy.files, main: copy.main, docs: [...ctl.docs], folders: ctl.folders }, await meta(copy.files)));
      const tree = ctx.source.tree(); return save({ files: tree.files, main: tree.main, docs: tree.docs, folders: tree.folders }, await meta(tree.files));
    },
    /** Nobody else online (onLost with reopen: true): a copy member continues the room from this computer. */
    async continueHere() {
      if (ctx.membership?.member(ctx.identity.key)?.role !== 'copy') throw Error('Only members with the copy permission can continue the room');
      if (!coord && !await takeover()) throw Error('Someone else is coordinating this room now');
      await ctl.rejoin({ passcode: ctx.passcode });
    },
    /** Leave this room; as coordinator, disconnect without ending it, so the next member takes over. */
    async leave() { leaving = true; syncStandby(); if (coord) { coord.helper.close(); await coord.host.stop(); } ctl?.leave(); },
    /** Owner only: end the room for everyone (members keep copies they were allowed to save). */
    async endRoom() {
      if (ctx.membership.owner !== ctx.identity.key) throw Error('Only the owner can end the room');
      leaving = true; syncStandby(); if (coord) await coord.host.stop(); ctl?.leave(); // shortcut: a non-coordinating owner only leaves; ending then needs the coordinator's cooperation
    },
  };

  const lead = async (source, seed, standby, extra = {}) => {
    coord = await coordinate(ctx, { source, seed, standby, ...extra, client: { cid: randomHex(16), name: ctx.username } });
    ctx.source = source; if (ctl || ctx.localParticipant) { ctx.localParticipant = true; ctx.local = coord.helper; } events.onRole?.('coordinator');
  };
  /** Participant on a new or resumed connection, then election on loss. */
  const participate = async ({ link, passcode }) => {
    replica = new Replica({ name: ctx.username });
    const epochs = new Map(); // session -> verified claim
    const claimed = new Map(); // session -> wakes beforeAdopt when that session's coordinator has proved its epoch
    const caughtUp = new Map(); // session -> wakes once the successor has finished collecting confirmed entries
    let heard = Date.now(), watched = null;
    presenceNames = [];
    const tap = (m, session) => {
      let codes; heard = Date.now(); // any message of the session proves the coordinator alive (a large transfer delays its beats)
      replica.tap(m, session);
      if (m.t === 'presence' && Array.isArray(m.names)) presenceNames = m.names.filter(n => typeof n === 'string').slice(0, 64);
      if (m.t === 'members' && Array.isArray(m.docs) && m.docs.length <= 1000) members(m.docs, session).catch(() => {});
      else if (m.t === 'epoch') claim(m, session).catch(() => {});
      else if (m.t === 'member' && m.caughtUp === true) caughtUp.get(session)?.();
      else if (m.t === 'passcodes' && (codes = quiet('collab.p2p_passcodes', { current: m.current, retired: m.retired }))) { ctx.passcode = codes.current; ctx.retired = codes.retired; standby?.then(s => s?.rekey([ctx.passcode, ...ctx.retired])).catch(() => {}); }
      else if (m.t === 'succession' && quiet('collab.p2p_keys', { keys: m.keys })) { ctx.succession = m.keys; syncStandby(); }
      else if (m.t === 'offer' && m.doc) events.onTransferOffer?.(m.doc);
    };
    let tail = Promise.resolve();
    const members = (docs, session) => (tail = tail.then(async () => {
      if (!ctx.membership) { ctx.membership = await Membership.load(ctx.roomId, docs); }
      else {
        for (const doc of docs) if (await ctx.membership.accept(doc) === 'gap') break;
        const theirs = Math.max(...docs.map(d => d?.b?.[2] ?? -1));
        if (ctx.membership.seq > theirs && docs.length > 1) await session.send({ t: 'member', docs: ctx.membership.since(theirs) }); // the coordinator is behind us
      }
      events.onMembers?.(ctx.membership.members, ctx.membership.frozen);
      if (!ctx.membership.member(ctx.identity.key)) events.onRemoved?.();
    }));
    const claim = (m, session) => (tail = tail.then(async () => {
      if (!run('collab.p2p_claim', { room: m.room, roomId: ctx.roomId, epoch: m.epoch, isMember: coordinates(ctx.membership?.member(m.key)) }) || !await verify(m.key, m.sig, epochBytes(ctx.roomId, m.epoch, m.key))) return;
      epochs.set(session, m); claimed.get(session)?.();
    }));
    const beforeAdopt = async (session, { docs }) => {
      if (!epochs.has(session)) await new Promise(resolve => { const clock = setTimeout(resolve, 5000); claimed.set(session, () => { clearTimeout(clock); resolve(); }); }); // woken by the claim, no polling
      claimed.delete(session);
      const c = epochs.get(session), adopt = run('collab.p2p_adopt', { hasClaim: !!c, epoch: c?.epoch, ctxEpoch: ctx.epoch, key: c?.key, me: ctx.identity.key, replicaDocs: replica.docs.size }); // throws when the coordinator proved nothing
      if (adopt.refuse) { await session.send({ t: 'member', epoch: ctx.claim }).catch(() => {}); throw Error(adopt.refuse); }
      const afterFills = async () => {
        if (!c.catchingUp) return;
        let clock;
        const ready = new Promise((resolve, reject) => {
          caughtUp.set(session, resolve);
          clock = setTimeout(() => reject(Error('The successor did not finish catching up')), FILL_WINDOW + 1000);
        });
        ready.catch(() => {});
        try { await session.send({ t: 'member', caughtUp: true }); await ready; }
        finally { clearTimeout(clock); caughtUp.delete(session); }
      };
      if (adopt.catchUp) { const result = await replica.catchUp(session, afterFills); if (result.diverged.length) events.onFork?.(result.diverged, result.forked); }
      else await afterFills();
      ctx.epoch = c.epoch; ctx.claim = c;
      replica.track(session, docs);
    };
    ctl = await joinSession({
      link, passcode, username: ctx.username, identity: ctx.identity, P2PSocketImpl: Socket, retries: [], onTap: tap, beforeAdopt, keepOnLoss: true, // the room outlives its coordinator: the memory copy is wiped when it is given up
      onRemote: (...a) => events.onRemote?.(...a), onEntry: (...a) => events.onEntry?.(...a), onReview: (...a) => events.onReview?.(...a), onReviewRefused: (...a) => events.onReviewRefused?.(...a), onDm: (...a) => { ctx.dmChat?.receive(...a); events.onDm?.(...a); }, onCursor: (...a) => events.onCursor?.(...a), onFs: op => events.onFs?.(op), onGrant: g => events.onGrant?.(g),
      onPresence: n => events.onPeers?.(n), onResumed: conflicts => { ctx.dmChat?.reconnected(); events.onResumed?.(conflicts); }, onGroup: () => {},
      onEnd: reason => { syncStandby(); if (!leaving) events.onEnd?.(reason); },
      onLost: reason => { events.onLost?.(reason, { retrying: true }); if (!electing) { electing = true; elect().catch(() => {}).finally(() => { electing = false; }); } },
    });
    ctx.passcode = passcode; syncStandby(); // a succession list may have arrived while joining
    // Silent coordinator (crashed computer, frozen tab): close the connection so the ordinary loss path elects a successor at once.
    const watch = setInterval(() => {
      if (leaving || ctl.state === 'ended') return clearInterval(watch);
      if (ctl.state !== 'live' || ctl.session !== watched) { watched = ctl.state === 'live' ? ctl.session : null; heard = Date.now(); return; }
      if (remote && Date.now() - heard > LOSS) remote.close();
    }, HEARTBEAT / 5); watch.unref?.();
    events.onRole?.(coord ? 'coordinator' : 'participant');
  };
  /** Coordinator gone: rejoin whoever takes over; members in the succession list take over in turn. */
  const elect = async () => {
    const rank = (ctx.succession ?? []).indexOf(ctx.identity.key), started = Date.now();
    while (ctl?.state === 'lost' && !leaving) {
      if (run('collab.p2p_elect', { rank, elapsed: Date.now() - started, hasCoord: !!coord }).takeover) await takeover().catch(() => false);
      try { await ctl.rejoin({ passcode: ctx.passcode }); events.onRole?.(coord ? 'coordinator' : 'participant'); return; } catch { if (ctl.state === 'ended') return; }
      if (run('collab.p2p_elect', { rank, elapsed: Date.now() - started, hasCoord: !!coord }).giveUp) {
        const copy = ctx.membership?.member(ctx.identity.key)?.role === 'copy';
        if (!copy) { leaving = true; ctl.leave(); } // restricted members keep nothing once the room is gone
        events.onLost?.('Nobody is online in this room', { retrying: false, reopen: copy }); return;
      }
      await sleep(HEARTBEAT);
    }
  };
  /** Start coordinating the next epoch from this member's replica and memory copy; false when someone else holds the room. */
  const takeover = async () => {
    const store = ctl.store, docs = new Set(ctl.docs);
    const project = { files: new Map(store.paths().map(p => [p, store.read(p)])), docs, folders: ctl.folders, main: ctl.main };
    // The snapshot a rejoining member compares against carries the replica's current text, not the bytes received when this member joined.
    const live = new Map([...replica.docs].filter(([path]) => docs.has(path) && project.files.has(path)).map(([path, d]) => [path, d.text]));
    const before = ctx.epoch, ready = await standby; standby = null; ctx.epoch = before + 1;
    // SU-09: the review log this member followed continues; members that were present stay listed (not flickering) until they rejoin or the grace ends
    const extra = { review: ctl.review.entries(), expect: presenceNames.slice(1).filter(n => n !== ctx.username && n !== presenceNames[0]) };
    try { await lead(memorySource(project, events, live), replica.seed(), ready?.alive ? ready : null, extra); return true; }
    catch (error) { ctx.epoch = before; if (/already open/.test(error.message)) return false; throw error; }
    finally { ready?.close(); } // not taken (refused, or no longer listening): the next succession message opens a new one
  };
  ctx.stepDown = async () => { // a newer coordinator exists (after a split): stop coordinating; a member session rejoins it on its own
    const old = coord; if (!old) return; coord = null; ctx.local = null; await old.host.stop().catch(() => {});
    if (!ctl) events.onEnd?.('Another computer now coordinates this room. Open the room link again to join it.');
    events.onSuperseded?.();
  };
  return { self, lead, participate };
}

/** Owner: share `source` (the open project) in a new internet room. */
export async function createInternetRoom({ source, username, identities = identityStore(), events = {}, ...options }) {
  const name = validUsername(username) ?? 'Owner', { roomId, passcode } = newRoomSecrets(), identity = await identities.forRoom(roomId);
  const ctx = { roomId, passcode, retired: [], identity, username: name, membership: await Membership.create(roomId, identity, name), epoch: 1, net: net(options), events };
  const f = facade(ctx);
  await f.lead(source, {}, null, { review: source.review?.() ?? [] }); // a project that kept its public review log continues it in a new room
  return f.self;
}

/** Member: join by link and passcode. With nobody online it rejects with code 'nobody' (see reopenInternetRoom). */
export async function joinInternetRoom({ link, passcode, username, identities = identityStore(), events = {}, ...options }) {
  const t = parseJoinLink(link);
  if (!t.p2p) throw Error('This is not an internet room link');
  const name = validUsername(username);
  if (!name) throw Error('Choose a name of 1 to 32 visible characters');
  const ctx = { roomId: t.roomId, passcode, retired: [], identity: await identities.forRoom(t.roomId), username: name, membership: null, epoch: 0, net: net(options), events };
  const f = facade(ctx);
  try { await f.participate({ link, passcode }); }
  catch (error) { throw /Nobody is sharing/.test(error.message) ? Object.assign(Error('Nobody is online in this room right now: the owner’s shared project is not open, or the passcode is not this room’s'), { code: 'nobody' }) : error; }
  return f.self;
}

/**
 * Nobody online: a member with the copy permission reopens the room from a copy saved with saveForReopen, coordinates it and
 * joins it in memory as a participant (the page then works like any member's). Files unchanged since the save continue the
 * room's history; files edited since start a new version, so returning members reconcile them explicitly.
 */
export async function reopenInternetRoom({ saved, passcode, identities = identityStore(), events = {}, ...options }) {
  const { project, room } = saved;
  if (!normalizePasscode(passcode)) throw Error('Enter the room passcode');
  const membership = await Membership.load(room.roomId, room.chain), identity = await identities.forRoom(room.roomId), me = membership.member(identity.key);
  if (me?.role !== 'copy') throw Error('Only members with the copy permission can reopen this room');
  const files = new Map(project.files.map(f => [f.path, f.bytes])), docs = new Set(project.docs), seed = {};
  for (const path of docs) {
    const head = room.heads[path], bytes = files.get(path);
    if (!head || !bytes) continue;
    const same = await sha256(bytes) === room.digests[path];
    seed[path] = same ? { text: decoder.decode(bytes), version: head.v, log: [], headId: head.at } : { text: decoder.decode(bytes), version: head.v + 1, log: [], headId: `local.${randomHex(8)}` };
  }
  const ctx = { roomId: room.roomId, passcode, retired: [], identity, username: me.name, membership, epoch: room.epoch + 1, net: net(options), events, localParticipant: true };
  const f = facade(ctx);
  await f.lead(memorySource({ files, docs, folders: project.folders ?? [], main: project.main }, events), seed);
  await f.participate({ link: roomLink(room.roomId), passcode });
  return f.self;
}
