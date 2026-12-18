// SPDX-License-Identifier: AGPL-3.0-only
// SU-11: a permitted copy of a shared project (LAN or internet room), edited offline, brings its changes back explicitly.
// - A copy saved from a room remembers that room and the version it was taken from (`base`: every file's digest, and the text of text files, kept
//   as the project record `room`, so it goes when the copy is deleted). Nothing else about the copy changes.
// - When the person joins that room again, the copy's changes against its base are listed in one card ("Your offline changes"): per file, lines
//   added and removed, or new / deleted / replaced, each with Compare. "Merge into the room" sends them as ordinary edits through the workspace's own
//   paths (context.applyIncoming, as GH-06 and agent approvals do), planned against the room's text as it is now, so nobody else's text is overwritten;
//   a part changed on both sides keeps both versions. "Keep separate" changes nothing in the copy and is not asked again for the same changes.
// The decisions (what changed, the three-way text merge, which files keep both versions) are latex-core `ot.copy_changes` / `ot.copy_merge`
// (runtime/core/src/ot/copy.rs); this file reads and writes the project record, the card and the call into the workspace.
// A LAN room has a new id each time its host starts sharing, so its owner announces the project's own stable id inside the sealed welcome and a copy
// is matched to that (`project`); a copy saved before that, or from an internet room (whose id is stable already), is matched by room id.
import { run } from './core.mjs';
import { sha256 } from './lan-transfer.mjs';
import { parseJoinLink } from './lan-room.mjs';
import { diff } from './lan-ot.mjs';
import { el, action, openPanel, change } from './side-panel.mjs';

const KEY = 'room', TEXT_BUDGET = 4 << 20, SHOWN = 300; // text kept in the record at most 4 MiB (the project store allows 12 MiB for it, escaping included)
const encoder = new TextEncoder();
const bytesOf = file => typeof file.content === 'string' ? encoder.encode((file.bom ? '\ufeff' : '') + file.content) : Uint8Array.from(atob(file.data), c => c.charCodeAt(0));

/** {side: {path: {sha256, text?}}, bytes: Map(path -> bytes)} for stored or snapshot files ({path, content | data}). */
async function describe(files) {
  const side = {}, bytes = new Map();
  for (const file of files) {
    const raw = bytesOf(file); bytes.set(file.path, raw);
    side[file.path] = { sha256: await sha256(raw), ...(typeof file.content === 'string' && file.content.isWellFormed() ? { text: file.content } : {}) }; // JSON cannot carry a lone surrogate
  }
  return { side, bytes };
}
/** The side kept in the record: past the text budget a file keeps its digest only (a change to it is then kept as both versions, never merged). */
function kept(side) {
  let budget = TEXT_BUDGET;
  return Object.fromEntries(Object.entries(side).map(([path, file]) => [path, 'text' in file && (budget -= file.text.length) >= 0 ? file : { sha256: file.sha256 }]));
}

/** Called right after a copy was saved: `resources` are what was saved ({path, content | data}), `link` the room's, `stable` the LAN owner's project id (null: none announced). Never throws (the copy exists either way). */
export async function remember(store, project, link, resources, stable = null) {
  try { await store.setMeta(project, KEY, { v: 1, room: parseJoinLink(link).roomId, ...(stable ? { project: stable } : {}), at: Date.now(), base: kept((await describe(resources)).side), declined: null }); }
  catch (error) { console.warn('[copy] the room version of this copy was not recorded:', error.message); }
}

/** The copies of this room with changes not yet brought back or declined: [{ project, name, record, mine, changes, key }]. */
async function pending(store, roomId, stable) {
  const found = [];
  for (const entry of await store.list()) {
    const record = entry[KEY]; if (record?.v !== 1 || !(record.room === roomId || (stable && record.project === stable))) continue;
    const mine = await describe((await store.read(entry.id)).files), { changes, key } = run('ot.copy_changes', { base: record.base, mine: mine.side });
    if (changes.length && key !== record.declined) found.push({ project: entry.id, name: entry.name || 'Copy', record, mine, changes, key });
  }
  return found;
}

/** The joined workspace calls this once: it shows the card when a copy of this room holds changes. `context` is the workspace's (history-ui.mjs). */
export async function offer(context, joined, store = globalThis.overleafLocalProjects) {
  if (!store) return;
  const found = await pending(store, parseJoinLink(joined.shared.link).roomId, joined.shared.projectId ?? null);
  if (!found.length) return;
  for (let wait = 0; wait < 80 && !document.querySelector('.ide-redesign-toolbar'); wait++) await new Promise(resolve => setTimeout(resolve, 250)); // the editor first
  openPanel('offline', 'Your offline changes').body.replaceChildren(...found.map(item => section(context, store, item)));
}

/**
 * S4-06: an internet room split while people were apart, and this member's group edited the same files as the room's. `forked` ([{path, text}])
 * is this group's text of those files, kept in this tab only. The card is the copy card above with no stored base: the merge plan sees every file
 * as changed on both sides, so identical text needs nothing and differing text keeps both versions (the room's file, and this group's beside it).
 */
const NO_BASE = '0'.repeat(64); // matches no real digest
export async function offerFork(context, forked) {
  const differs = forked.filter(f => typeof f?.text === 'string' && f.text !== context.text(f.path));
  if (!differs.length) return;
  const mine = await describe(differs.map(f => ({ path: f.path, content: f.text }))), room = Object.fromEntries(differs.map(f => [f.path, { sha256: NO_BASE, text: context.text(f.path) ?? '' }]));
  const { changes } = run('ot.copy_changes', { base: room, mine: mine.side }); // shown against the room's text now
  const item = { fork: true, name: 'Your group’s version', record: { base: Object.fromEntries(differs.map(f => [f.path, { sha256: NO_BASE }])) }, shown: room, mine, changes };
  openPanel('offline', 'The room split').body.replaceChildren(section(context, null, item));
}
function download(item) {
  for (const [path, bytes] of item.mine.bytes) {
    const a = el('a', { href: URL.createObjectURL(new Blob([bytes], { type: 'text/plain' })), download: path.split('/').pop() }); a.click();
    setTimeout(() => URL.revokeObjectURL(a.href), 60_000);
  }
}

const summary = c => c.kind === 'edited' ? `+${c.added} −${c.removed} lines` : c.kind;
/** Base text against the copy's text: the differing middle, cut to what a panel can show. */
function between(before = '', after = '') {
  const parts = diff(before, after), cut = value => { const lines = value.split('\n'); return lines.length > SHOWN ? [lines.slice(0, SHOWN).join('\n'), true] : [value, false]; };
  const [del, a] = cut(parts.find(p => p.d !== undefined)?.d ?? ''), [ins, b] = cut(parts.find(p => p.i !== undefined)?.i ?? '');
  return { del, ins, cut: a || b };
}

function section(context, store, item) {
  const result = el('div'), say = (lines, alert) => result.replaceChildren(...lines.map(textContent => el('p', { className: 'olx-note', ...(alert ? { role: 'alert' } : { role: 'status' }), textContent })));
  const rows = item.changes.map(row => {
    const slot = el('div'); let shown = false;
    const open = el('button', { type: 'button', className: 'olx-more', textContent: `${row.path} · ${summary(row)}`, 'aria-expanded': 'false', onclick: () => {
      shown = !shown; open.setAttribute('aria-expanded', String(shown)); if (!shown) return slot.replaceChildren();
      const before = (item.shown ?? item.record.base)[row.path], after = item.mine.side[row.path];
      if ((before && !('text' in before)) || (after && !('text' in after))) return slot.replaceChildren(el('p', { className: 'olx-note', textContent: 'This is not a text file, so no lines are shown.' }));
      const one = between(before?.text, after?.text);
      slot.replaceChildren(change(one), el('p', { className: 'olx-note', textContent: `${item.fork ? 'Removed lines (−) are in the room now; added lines (+) are in your group’s version.' : 'Removed lines (−) were in the room version you took; added lines (+) are in your copy.'}${one.cut ? ' A long difference is shown cut.' : ''}` }));
    } });
    return el('div', {}, open, slot);
  });
  const keep = item.fork ? action('Dismiss', 'quiet', () => { say(['Dismissed. The room keeps its version; your group’s version was not merged.']); finished(); }, 'Dismiss your group’s version')
    : action('Keep separate', 'quiet', async () => {
    try { await store.setMeta(item.project, KEY, { ...item.record, declined: item.key }); say(['Left as it is. Your copy stays separate, and you will not be asked again for these changes.']); finished(); }
    catch (error) { say([error.message], true); }
  }, `Keep ${item.name} separate from the room`);
  const go = action('Merge into the room', 'primary', async () => {
    keep.disabled = go.disabled = true; say(['Merging…']);
    try { say(await bring(context, store, item)); finished(); } catch (error) { say([error.message], true); keep.disabled = go.disabled = false; }
  }, `Merge the offline changes of ${item.name} into the room`);
  const save = item.fork ? action('Download my version', 'quiet', () => download(item), 'Download your group’s version of these files') : null;
  const finished = () => { keep.hidden = go.hidden = true; };
  const files = `${item.changes.length} file${item.changes.length === 1 ? '' : 's'}`;
  return el('section', {}, el('h3', { textContent: item.name }),
    el('p', { className: 'olx-note', textContent: item.fork ? `This room split while people were apart, and ${files} differ between your group and the room. The room now shows its version; yours is held only in this tab until you merge, download or dismiss it.`
      : `${files} changed in this copy since you took it from this room. They are not in the room yet.` }), ...rows,
    el('p', { className: 'olx-note', textContent: 'Merging adds them as ordinary edits on top of what the room has now. Where someone changed the same part, both versions are kept.' }),
    result, el('div', { className: 'olx-suggest-row' }, el('div', { className: 'olx-glass olx-acts' }, ...(save ? [save] : []), keep, go)));
}

/**
 * Merge one copy into the room. The plan is made against the room as it is now; a text file that changed again before its edit is applied stops
 * the merge (nothing is overwritten; run it again). The copy's base moves to the copy as merged only when everything applied. Returns the lines to show.
 */
async function bring(context, store, item) {
  if (!context.applyIncoming) throw Error('Changes cannot be applied to this project here');
  await context.refresh?.();
  const snapshot = await context.snapshot(), room = await describe(snapshot.files);
  const plan = run('ot.copy_merge', { base: item.record.base, mine: item.mine.side, theirs: room.side });
  const main = new Set([snapshot.main]), skipped = plan.ops.filter(op => op.kind === 'remove' && main.has(op.from)).map(op => op.from); // the project refuses to lose its main file
  const ops = plan.ops.filter(op => !skipped.includes(op.from)).map(op => op.kind === 'put' ? { kind: 'put', path: op.path, bytes: item.mine.bytes.get(op.of), doc: 'text' in item.mine.side[op.of] }
    : op.kind === 'edit' ? { kind: 'text', path: op.path, text: op.text } : { kind: 'remove', from: op.from });
  for (const op of ops) if (op.kind === 'text' && context.text(op.path) !== room.side[op.path]?.text) throw Error(`${op.path} changed while the merge was prepared. Nothing was applied; merge again`);
  await context.applyIncoming(ops);
  if (!item.fork) await store.setMeta(item.project, KEY, { ...item.record, base: kept(item.mine.side), declined: null, at: Date.now() }).catch(() => {}); // the merge is done either way
  const names = list => list.map(path => `“${path}”`).join(', '), edits = ops.filter(op => op.kind !== 'remove').length;
  const both = plan.conflicts.filter(c => c.kind === 'both-changed'), alone = plan.conflicts.filter(c => c.kind === 'changed-deleted');
  return [ops.length ? `Brought into the room: ${edits} file${edits === 1 ? '' : 's'} added or changed${ops.length > edits ? `, ${ops.length - edits} removed` : ''}.` : 'The room already holds these changes.',
    ...(plan.merged.length ? [`Merged with other people’s changes: ${names(plan.merged)}.`] : []),
    ...both.map(c => `Changed in both places, so both versions are kept: “${c.path}” as it is in the room, and yours as “${c.mine}”.`),
    ...alone.map(c => `Changed on one side and deleted on the other, kept: “${c.path}”.`),
    ...(skipped.length ? [`Not removed, because it is the main file: ${names(skipped)}.`] : [])];
}
