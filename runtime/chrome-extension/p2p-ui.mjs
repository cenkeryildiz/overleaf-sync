// SPDX-License-Identifier: AGPL-3.0-only
// Stage 4 internet room UI for the native workspace: the share choice, the room panel (short link, passcode, members and the
// owner's controls), the ownership-offer banner, "Save for offline" and the internet branch of the join form. Text only (textContent);
// the passcode lives in this panel and the room's memory, never in a URL, storage or log. Decisions here are the project's (24 Nov).
import { el, style, copyButton, hueOf } from './lan-ui.mjs';
import { memoryProjects } from './lan-guest.mjs';
import { createInternetRoom, joinInternetRoom, reopenInternetRoom } from './p2p-room.mjs';
import { pathText } from './p2p-transport.mjs';
import { validUsername } from './lan-room.mjs';

const extra = el('style', { textContent: `
.lan-choice{display:grid;gap:8px;margin-top:4px}.lan-choice .lan-btn{height:auto;padding:10px 12px;text-align:left;font-weight:550}.lan-choice .lan-btn b{display:block;font-weight:650}
.lan-choice .lan-btn span{display:block;color:var(--lan-muted);font-weight:450;font-size:12px}
.lan-badge{flex:none;padding:1px 7px;border-radius:999px;background:var(--lan-soft);color:var(--lan-muted);font-size:11px;font-weight:600}
.lan-dot{flex:none;width:7px;height:7px;border-radius:50%;background:var(--lan-line)}.lan-dot.on{background:#1f9d55}
.lan-more{flex:none;height:30px;padding:0 8px;border:0;border-radius:8px;background:transparent;color:var(--lan-muted);font:inherit;cursor:pointer}.lan-more:hover{background:var(--lan-soft);color:var(--lan-fg)}
.lan-menu{display:flex;flex-wrap:wrap;gap:6px;padding:4px 0 8px 38px}.lan-offer{position:fixed;left:50%;bottom:18px;transform:translateX(-50%);z-index:6100;width:min(420px,calc(100vw - 28px))}
.lan-remove:disabled{opacity:.45;cursor:default}.lan-role{flex:none;color:var(--lan-muted);font-size:12px}.lan-panel .lan-actions{display:flex;gap:8px;margin-top:14px}.lan-panel .lan-actions>*{flex:1}` });
// The owner-signed grants, as people read them (the rights menu of the People list).
const RIGHTS = [['view', 'View'], ['online', 'Edit'], ['copy', 'Edit + keep a copy']];
const mount = () => { document.head.append(style, extra); };

/** The owner's name is asked once and remembered on this computer (never sent anywhere until the owner shares). */
const NAME_KEY = 'latex-local:owner-name';
const rememberedName = () => { try { return validUsername(localStorage.getItem(NAME_KEY)) ?? ''; } catch { return ''; } };
/** Owner's first click on Share: on this network (stage 2) or over the internet. Resolves {mode: 'lan' | 'internet', name} or null. */
export function shareChoice() {
  mount();
  return new Promise(resolve => {
    const name = el('input', { id: 'p2p-owner-name', ariaLabel: 'Your name in the session', maxLength: 32, placeholder: 'How others will see you', value: rememberedName(), autocomplete: 'off' }), note = el('p', { role: 'status', className: 'lan-hint' });
    const close = el('button', { type: 'button', className: 'lan-x', textContent: '✕', ariaLabel: 'Close', title: 'Close (Esc)' });
    const pick = (value, title, detail) => { const b = el('button', { type: 'button', className: 'lan-btn' }, el('b', { textContent: title }), el('span', { textContent: detail })); b.onclick = () => { const own = typeof name.value === 'string' ? validUsername(name.value) : null; if (!own) { note.textContent = 'Enter your name, 1 to 32 visible characters.'; name.focus(); return; } try { localStorage.setItem(NAME_KEY, own); } catch { /* the choice still applies; it is asked again next time */ } done({ mode: value, name: own }); }; return b; };
    const panel = el('section', { className: 'lan-panel', role: 'dialog', ariaLabel: 'Share' }, el('div', { className: 'lan-head' }, el('h2', { textContent: 'Share' }), close),
      el('div', { className: 'lan-choice' }, pick('lan', 'On this network', 'People on the same Wi-Fi or office network.'),
        pick('internet', 'Over the internet', 'People anywhere. No server: computers connect directly; anyone online keeps the room going.')),
      el('label', { textContent: 'Your name', htmlFor: name.id }), name, note);
    const escape = event => { if (event.key === 'Escape') done(null); };
    const outside = event => { if (!panel.contains(event.target) && !document.querySelector('#local-share')?.contains(event.target)) done(null); }; // a click elsewhere closes it, like Esc
    const done = value => { document.removeEventListener('keydown', escape); document.removeEventListener('pointerdown', outside, true); panel.remove(); resolve(value); };
    close.onclick = () => done(null); document.addEventListener('keydown', escape); document.addEventListener('pointerdown', outside, true);
    document.body.append(panel); (name.value ? panel.querySelector('.lan-btn') : name).focus();
  });
}

/**
 * The room panel, for the creator and for members (Share button). Lists members from the signed member list with who is online;
 * the owner changes roles, names a backup, offers ownership and removes members. Every change is signed and re-verified by every
 * computer: the controls only start it.
 */
export function roomPanel(room, { onClose = () => {} } = {}) {
  mount();
  const short = link => `…${link.slice(link.indexOf('#'))}`; // S6-03: a fixed-width panel shows the end of the link; Copy copies all of it
  const link = el('code', { title: room.link, textContent: short(room.link) }), pass = el('code', { className: 'lan-pass' }), people = el('ul'), note = el('p', { role: 'status' });
  const state = el('p', { className: 'lan-hint' }), count = el('span'), readOnly = el('p', { className: 'lan-hint' });
  const close = el('button', { type: 'button', className: 'lan-x', textContent: '✕', ariaLabel: 'Close', title: 'Close (Esc)' });
  const save = el('button', { type: 'button', className: 'lan-btn', textContent: 'Save for offline' });
  const leave = el('button', { type: 'button', className: 'lan-btn', textContent: 'Leave' });
  const end = el('button', { type: 'button', className: 'lan-stop', textContent: 'End the room for everyone' });
  const passStep = el('div', { className: 'lan-step' }, el('span', { className: 'lan-num', textContent: '2' }), el('div', {}, el('p', { textContent: 'Tell them this code separately' }),
    el('div', { className: 'lan-row' }, pass, copyButton('Copy code', () => room.passcode)), el('p', { className: 'lan-hint', textContent: 'Not in the same message as the link. The room finder never sees it.' })));
  const panel = el('section', { className: 'lan-panel', role: 'dialog', ariaLabel: 'Internet room' },
    el('div', { className: 'lan-head' }, el('h2', { textContent: 'Internet room' }), el('span', { className: 'lan-live', textContent: 'Live' }), close),
    el('div', { className: 'lan-step' }, el('span', { className: 'lan-num', textContent: '1' }), el('div', {}, el('p', { textContent: 'Send this link' }),
      el('div', { className: 'lan-row' }, link, copyButton('Copy link', () => room.link)))),
    passStep, state,
    el('div', { className: 'lan-section' }, el('h3', {}, 'People', count), people, readOnly,
      el('p', { className: 'lan-hint', textContent: 'View: they see the project and PDF live and cannot change anything. Edit: nothing is kept on their computer. Edit + keep a copy: they may save a copy and continue the room when nobody else is online. A removed person keeps any copy already saved.' })),
    note, el('div', { className: 'lan-actions' }, save, leave), end);
  const say = text => { note.textContent = text; };
  // SU-01: the real path, from the transport: this computer's own, or which members reach the coordinator through the broker.
  const route = () => {
    if (room.role !== 'coordinator') return room.path ? ` ${pathText(room.path.path, room.path.why)}` : '';
    const relayed = room.paths.filter(p => p.path === 'relay'), names = relayed.map(r => room.host?.participants().find(p => p.peer === r.peer)?.name).filter(Boolean);
    return names.length ? ` Through the message broker relay (end to end encrypted, no direct connection): ${names.join(', ')}.` : '';
  };
  const act = async (task, done) => { try { await task(); if (done) say(done); } catch (error) { say(error.message); } render(); };
  const render = () => {
    const members = room.members, owner = members.find(m => m.key === room.me) && room.owner, here = room.online ?? new Set(), ownerName = members.find(m => m.key === room.ownerKey)?.name ?? 'the owner';
    pass.textContent = room.passcode ?? ''; passStep.hidden = !room.passcode;
    count.textContent = ` · ${members.length}`;
    state.textContent = `${room.role === 'coordinator' ? 'This computer coordinates the room now.' : 'Another member’s computer coordinates the room.'}${route()}${room.frozen ? ' Permission changes are frozen: two different member lists exist.' : ''}`;
    readOnly.textContent = owner ? '' : `Only ${ownerName} can change who has access.`; readOnly.hidden = !!owner;
    save.hidden = members.find(m => m.key === room.me)?.role !== 'copy'; end.hidden = !owner;
    people.replaceChildren(...members.map(m => {
      const you = m.key === room.me, away = !you && !here.has(m.name), backup = m.key === room.backupKey;
      const avatar = el('span', { className: 'lan-avatar', textContent: [...m.name][0]?.toUpperCase() ?? '?' }); avatar.style.background = `hsl(${hueOf(m.name)} 55% 46%)`;
      const badges = [m.key === room.ownerKey ? 'Owner' : null, backup ? 'Backup owner' : null, you ? 'You' : null].filter(Boolean).map(text => el('span', { className: 'lan-badge', textContent: text }));
      const row = el('li', { className: 'lan-person' }, el('span', { className: 'lan-dot' + (away ? '' : ' on'), title: away ? '' : 'Online' }), avatar,
        el('span', { className: 'lan-name', textContent: away ? `${m.name} (away)` : m.name, title: away ? `${m.name}: not online now; a change applies when they are back` : m.name }), ...badges);
      if (!owner) { row.append(el('span', { className: 'lan-role', textContent: RIGHTS.find(([value]) => value === m.role)?.[1] ?? '' })); return row; } // read-only for everyone but the owner
      if (you) return row;
      const choice = el('select', { ariaLabel: `Permission for ${m.name}` }, ...RIGHTS.map(([value, label]) => el('option', { value, textContent: label })));
      choice.value = m.role; choice.onchange = () => act(() => room.setRole(m.key, choice.value), `${m.name}: ${{ copy: 'may keep a copy', view: 'can only view' }[choice.value] ?? 'edits without keeping a copy'}.`);
      const more = el('button', { type: 'button', className: 'lan-more', textContent: '⋯', ariaLabel: `More for ${m.name}`, ariaExpanded: 'false' });
      const transfer = confirmButton('Transfer ownership…', `Confirm: make ${m.name} the owner`, () => act(() => room.offerTransfer(m.key), `Ownership offered to ${m.name}; it moves when they accept.`));
      transfer.disabled = away; transfer.title = away ? `${m.name} must be online to accept` : '';
      const menu = el('div', { className: 'lan-menu', hidden: true },
        button(backup ? 'Remove as backup owner' : 'Make backup owner', () => act(() => room.setBackup(backup ? null : m.key), backup ? `${m.name} is no longer the backup owner.` : `${m.name} can claim ownership if your key is lost.`)),
        transfer,
        confirmButton('Remove', `Confirm: remove ${m.name}`, () => act(() => room.remove(m.key), `${m.name} was removed and the passcode changed. Copies they saved earlier remain theirs.`)));
      more.onclick = () => { menu.hidden = !menu.hidden; more.ariaExpanded = String(!menu.hidden); };
      row.append(choice, more);
      return el('div', {}, row, menu);
    }));
  };
  save.onclick = () => act(() => room.saveForReopen((project, meta) => shelf.put(meta.roomId, { project, room: meta })), 'Saved on this computer: you can reopen this room when nobody else is online.');
  leave.onclick = () => act(async () => { await room.leave(); panel.remove(); onClose('left'); });
  end.onclick = () => act(async () => { await room.endRoom(); panel.remove(); onClose('ended'); });
  close.onclick = () => { panel.hidden = true; };
  document.addEventListener('keydown', event => { if (event.key === 'Escape' && !panel.hidden) panel.hidden = true; });
  document.addEventListener('pointerdown', event => { if (!panel.hidden && !panel.contains(event.target) && !document.querySelector('#local-share')?.contains(event.target)) panel.hidden = true; }, true); // light dismiss; the Share button toggles
  document.body.append(panel); render();
  return { panel, render, say };
}
const button = (label, onclick) => el('button', { type: 'button', className: 'lan-btn', textContent: label, onclick });
function confirmButton(label, armedLabel, onclick) {
  const b = button(label, () => { if (b.dataset.armed) { onclick(); return; } b.dataset.armed = '1'; b.textContent = armedLabel; b.classList.add('lan-confirm'); setTimeout(() => { delete b.dataset.armed; b.textContent = label; b.classList.remove('lan-confirm'); }, 3000); });
  b.className = 'lan-remove'; return b;
}

/** A transfer offer arrived: accept (sign) or decline; nothing changes until accepted. */
export function offerBanner(room, offer) {
  mount();
  const box = el('div', { className: 'lan-panel lan-offer', role: 'alertdialog', ariaLabel: 'Ownership offer' }, el('p', { textContent: 'The owner offers you ownership of this room. You would manage members and permissions.' }));
  const yes = button('Accept ownership', async () => { try { await room.acceptTransfer(offer); box.remove(); } catch (error) { box.firstChild.textContent = error.message; } });
  yes.classList.add('lan-primary');
  box.append(el('div', { className: 'lan-actions' }, yes, button('Decline', () => box.remove())));
  document.body.append(box); yes.focus();
}

/** Owner: create the internet room for the open project; returns the host the workspace drives, with the panel attached. */
export async function internetShare({ source, events, name }) {
  const panelEvents = {};
  const room = await createInternetRoom({ source, username: name, events: { ...events, onMembers: (...a) => { events.onMembers?.(...a); panelEvents.render?.(); }, onPeers: names => { events.onPeers?.(names); panelEvents.render?.(); } } });
  const ui = roomPanel(room, { onClose: () => events.onStopped?.() }); panelEvents.render = ui.render;
  return Object.assign(room.host, { panel: ui.panel, internetRoom: room });
}

// ---- saved rooms (copy members only; written only after the owner's persist ticket, through saveForReopen) ----------------------
export const shelf = {
  open: () => new Promise((resolve, reject) => { const r = indexedDB.open('latex-p2p-rooms', 1); r.onupgradeneeded = () => r.result.createObjectStore('rooms'); r.onsuccess = () => resolve(r.result); r.onerror = () => reject(r.error); }),
  async run(mode, act) { const db = await this.open(); try { return await new Promise((resolve, reject) => { const tx = db.transaction('rooms', mode), r = act(tx.objectStore('rooms')); tx.oncomplete = () => resolve(r?.result); tx.onerror = () => reject(tx.error); }); } finally { db.close(); } },
  put(roomId, value) { return this.run('readwrite', s => s.put(value, roomId)); },
  get(roomId) { return this.run('readonly', s => s.get(roomId)).catch(() => null); },
};

/**
 * Join form, internet branch: join by link + passcode; with nobody online, offer to reopen from this computer's saved copy.
 * Resolves like the LAN join ({api, shared, project, docIds}) plus `room`.
 */
export async function joinInternet({ link, passcode, username, events, offerReopen, onStatus = () => {} }) {
  const panelEvents = {};
  const wrapped = { ...events,
    ...Object.fromEntries(['onRemote', 'onEntry', 'onCursor', 'onFs', 'onGrant', 'onPeers', 'onResumed', 'onEnd'].map(name => [name, (...args) => events[name]?.(...args)])),
    onLost: (reason, info) => events.onLost?.(reason, { ...info, continueHere: info.reopen ? () => room.continueHere() : undefined }),
    onTransferOffer: offer => offerBanner(room, offer), onMembers: () => panelEvents.render?.(),
    onRole: role => { events.onRole?.(role); panelEvents.render?.(); }, onRemoved: () => events.onEnd?.('The owner removed you from this room'),
    onFork: (paths, forked) => events.onFork?.(paths, forked),
    onPath: (path, why) => { onStatus(pathText(path, why)); events.onPath?.(path, why); panelEvents.render?.(); } };
  let room;
  try { room = await joinInternetRoom({ link, passcode, username, events: wrapped }); }
  catch (error) {
    if (error.code !== 'nobody') throw error;
    const saved = await shelf.get(/#room=([A-Za-z0-9_-]{22})$/.exec(link)?.[1]);
    if (!saved || !await offerReopen()) throw error;
    room = await reopenInternetRoom({ saved, passcode, events: wrapped });
  }
  const template = await (await fetch('/extension/native-template.json')).json();
  const { api, project, docIds } = await memoryProjects(room.ctl, template);
  room.showPanel = () => { if (!room.panelUi) { room.panelUi = roomPanel(room); panelEvents.render = room.panelUi.render; } else { room.panelUi.panel.hidden = !room.panelUi.panel.hidden; room.panelUi.render(); } };
  return { api, shared: room.ctl, project, docIds, room };
}
