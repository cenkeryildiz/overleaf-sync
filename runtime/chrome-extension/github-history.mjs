// SPDX-License-Identifier: AGPL-3.0-only
// GH-07: the project's saved versions on GitHub. Listing, comparing with the project as it is now, restoring, and what an agent may read or propose.
// - Nothing is cached here or in the helper: a list is asked from GitHub each time, an older file is read on demand, so looking back never touches
//   pending saves, conflict bases or GitHub's own history (older versions always stay there).
// - A restore only ADDS a version: the project's files are changed through the workspace's own paths (context.applyIncoming, like a version brought in
//   from GitHub), and the ordinary save queue then saves the result as one more commit. Nothing is deleted or rewritten on GitHub.
// - What a version holds is checked by the helper against its manifest, and the digests are the latex-core `github.history_*` rules; this file only
//   reads and decides. An agent can read, compare and suggest; a person approves (suggestions.mjs).
import { alone, fetchFile, pullSnapshot, digestOf, resource, sha256 } from './github-snapshot.mjs';
import { planIncoming, digestsOf, unchanged } from './github-merge.mjs';
import { diff } from './lan-ot.mjs';
import { run } from './core.mjs';

const SNAPSHOT = '.latex-local/snapshot.json', SHOWN_LINES = 300;
const text = bytes => { try { const t = new TextDecoder('utf-8', { fatal: true }).decode(bytes); return !t.includes('\0') && t.isWellFormed() ? t : null; } catch { return null; } };
const refuse = message => { throw Error(message); };
/** `bound` is true when this tab's project is linked to a repository (github-sync.mjs holds a queue only then). */
const linked = context => !!context.host && !!context.sync?.queue;
const need = context => { if (!linked(context)) refuse('This project is not saved to GitHub, so there are no saved versions to look at'); return context.host; };
const gone = error => /Nothing was saved|no LaTeX Local project/.test(error.message) ? Error('That version holds no saved project files') : error;
export const limits = () => run('github.history_limits', {});

/** One page of saved versions, newest first: { checkpoints: [{ commit, date, by, message }], more }. */
export const list = (context, page = 1, perPage = limits().default) => need(context).github('history', { project: context.project(), page, per_page: perPage });

/** The manifest of the version `commit` (checked, digest recomputed): its files are what that version holds. */
export const manifestAt = (context, commit) => alone(async () => {
  const host = need(context); await host.github('pull', { project: context.project(), commit, manifest_only: true }).catch(error => { throw gone(error); });
  try {
    const manifest = JSON.parse(new TextDecoder().decode(await fetchFile(host, SNAPSHOT)));
    run('github.check', { manifest, reviewMax: 1 << 24 }); // shape, limits, safe names
    if (await digestOf(manifest) !== manifest.digest) throw Error('That version does not match its checksum; nothing was read');
    return manifest;
  } finally { await host.github('pull_end', {}).catch(() => {}); }
});

/** Some files of one version, each checked by the helper against that version's manifest. Resolves with a Map path -> bytes. */
export const readAt = (context, commit, paths, maxBytes) => alone(async () => {
  const host = need(context), found = new Map();
  for (let at = 0; at < paths.length; at += 8) {
    const only = paths.slice(at, at + 8);
    await host.github('pull', { project: context.project(), commit, only, ...(maxBytes ? { max_bytes: maxBytes } : {}) }).catch(error => { throw gone(error); });
    try { for (const path of only) found.set(path, await fetchFile(host, path)); } finally { await host.github('pull_end', {}).catch(() => {}); }
  }
  return found;
});

/** What turning the project into version `commit` changes: [{ path, status }]; status is changed, added (only in that version) or removed (only here). */
export async function compare(context, commit, local) {
  const manifest = await manifestAt(context, commit);
  return run('github.history_changes', { checkpoint: Object.fromEntries(manifest.files.map(f => [f.path, f.sha256])), current: await digestsOf(local) }).changes;
}

/** One file's difference for the person: { status, binary, del, ins, cut } where del is what is in the project now and ins what that version has (what a restore does). */
export async function fileDiff(context, commit, path, local, status) {
  const now = local.files.find(f => f.path === path), mine = now && (typeof now.content === 'string' ? now.content : null);
  if (status === 'removed') return mine === null ? { status, binary: true, del: '', ins: '' } : { status, binary: false, ...cut(mine, '') };
  const then = (await readAt(context, commit, [path], limits().max_read)).get(path), after = text(then);
  if (after === null || (now && mine === null)) return { status, binary: true, del: '', ins: '' };
  return { status, binary: false, ...cut(mine ?? '', after) };
}
/** The differing middle of two texts, cut to what a panel can show. */
function cut(before, after) {
  const parts = diff(before, after), del = parts.find(p => p.d !== undefined)?.d ?? '', ins = parts.find(p => p.i !== undefined)?.i ?? '';
  const some = value => { const lines = value.split('\n'); return lines.length > SHOWN_LINES ? [lines.slice(0, SHOWN_LINES).join('\n'), true] : [value, false]; };
  const [d, dc] = some(del), [i, ic] = some(ins); return { del: d, ins: i, cut: dc || ic };
}

/**
 * Restore version `commit` into the open project, whole (`path` omitted) or one file. It adds changes to the project and saves them as a new version;
 * an older version is never touched. Order: the current version is saved first (so it is on GitHub too), the version is read and verified, the plan is
 * made against the project as it is NOW, then applied. A failure while applying puts the files back and says so; GitHub is not changed by a failure.
 * Returns { changed, saved, note }.
 */
export async function restore(context, commit, path) {
  need(context); const { sync, applyIncoming } = context;
  if (!applyIncoming) refuse('Changes cannot be applied to this project here');
  if (context.shared?.()) refuse('Stop sharing to restore a saved version here, or restore it on another computer');
  const first = await sync.saveNow(); // the version being replaced must be on GitHub before anything changes
  if (first && first.ok === false) refuse(`The current version could not be saved to GitHub first, so nothing was restored: ${first.message.replace(/\.$/, '')}`);
  const before = await context.snapshot(), plan = await planFor(context, commit, path, before);
  if (plan.conflicts.length) refuse('This version cannot be applied cleanly; nothing was restored'); // cannot happen from the project as the base; never guess
  if (!plan.ops.length) return { changed: 0, saved: false, note: 'The project already matches that version. Nothing changed' };
  await unchanged(plan, before, context.snapshot); // typing while the version was being read must not be replaced
  try { await applyIncoming(plan.ops); }
  catch (error) {
    let back = 'The files that were already changed are being put back.';
    try { const now = await context.snapshot(); await applyIncoming((await planIncoming(await digestsOf(now), { resources: before.files, main: before.main, compiler: before.compiler }, now)).ops); back = 'The files were put back as they were.'; }
    catch { back = 'Some files could not be put back; the version from before is on GitHub (Saved on GitHub).'; }
    throw Error(`The restore did not finish: ${error.message.replace(/\.$/, '')}. ${back} Nothing on GitHub changed`);
  }
  context.sync.touch?.();
  const saved = await sync.saveNow().then(r => r?.ok === true, () => false); // the new version; if it cannot be saved now, the queue keeps it
  return { changed: plan.ops.length, saved, note: saved ? 'Restored and saved to GitHub as a new version. Every older version is still there' : 'Restored here. It will be saved to GitHub as a new version as soon as GitHub can be reached; older versions are untouched' };
}

/** The plan that turns `local` (the project now) into the version, or into that version's one file. */
async function planFor(context, commit, path, local) {
  if (path === undefined) return planIncoming(await digestsOf(local), await pullSnapshot(context.host, context.project(), null, { commit }), local);
  const bytes = (await readAt(context, commit, [path])).get(path);
  return planIncoming(await digestsOf(local), { resources: local.files.some(f => f.path === path) ? local.files.map(f => f.path === path ? resource(path, bytes) : f) : [...local.files, resource(path, bytes)], main: local.main, compiler: local.compiler }, local);
}

/** The summary shown before the person confirms: what a whole restore changes (from the comparison, nothing is applied). */
export function summary(changes) {
  const names = status => changes.filter(c => c.status === status).map(c => c.path);
  return [['changed', 'Changed back'], ['added', 'Brought back'], ['removed', 'Removed (it did not exist then)']].map(([status, label]) => names(status).length && `${label}: ${names(status).join(', ')}`).filter(Boolean);
}

/** The agent's view: a proposal as ordinary suggestions. Returns { edits: [{ path, body, text }], creates: [{ path, text }], deletes: [{ path, body }], skipped: [message] }. */
export async function proposal(context, commit, path) {
  const { max_proposed: most, max_read: biggest } = limits(), manifest = await manifestAt(context, commit), now = new Map(context.sources().map(f => [f.path, f.content]));
  const then = new Map(manifest.files.map(f => [f.path, f])), skipped = [], wanted = [], deletes = [];
  const digests = new Map(await Promise.all([...now].filter(([, c]) => typeof c === 'string').map(async ([p, c]) => [p, await sha256(new TextEncoder().encode(c))])));
  if (path !== undefined && !then.has(path)) refuse(`${path} is not in that version`);
  for (const file of path === undefined ? manifest.files : [then.get(path)]) {
    if (now.has(file.path) && typeof now.get(file.path) !== 'string') { skipped.push(`${file.path} (not a text file here)`); continue; }
    if (digests.get(file.path) === file.sha256) continue; // the same
    if (file.size > biggest) { skipped.push(`${file.path} (over ${biggest / 1048576} MiB)`); continue; }
    wanted.push(file.path);
  }
  if (path === undefined) for (const [p, c] of now) if (!then.has(p) && p !== context.info().main) { if (typeof c === 'string') deletes.push({ path: p, body: c }); else skipped.push(`${p} (not a text file; kept)`); }
  if (wanted.length + deletes.length > most) refuse(`That version differs in ${wanted.length + deletes.length} files; at most ${most} can be proposed at once. Restore one file, or let the person restore the version`);
  const read = wanted.length ? await readAt(context, commit, wanted, biggest) : new Map(), edits = [], creates = [];
  for (const file of wanted) {
    const after = text(read.get(file));
    if (after === null) { skipped.push(`${file} (not a text file)`); continue; }
    if (now.has(file)) edits.push({ path: file, body: now.get(file), text: after }); else creates.push({ path: file, text: after });
  }
  return { edits, creates, deletes, skipped };
}
