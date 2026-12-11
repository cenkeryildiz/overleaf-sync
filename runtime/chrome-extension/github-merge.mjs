// SPDX-License-Identifier: AGPL-3.0-only
// GH-06: changes made on GitHub by another computer, and conflicts between two versions saved from separate computers.
// - Bringing in: when this computer has changed nothing since GitHub last had its version, a newer version on GitHub is applied to the open
//   project (through the workspace's own editor and file paths, so a shared session and the edit history see ordinary changes).
// - Conflicts: a version that met a newer one on GitHub is kept there on a branch of its own (native/src/github/sync.rs `preserve`); any computer
//   linked to the project can review it later and resolve it. Resolving uses planMerge (p2p-reconcile.mjs): changes from one side are taken,
//   and a file changed on both sides keeps both versions. The result is saved as a commit whose second parent is the conflict, so both versions
//   stay in GitHub's history. Nothing is applied before the person confirms, and a failure after applying leaves the resolution queued to save.
import { planMerge } from './p2p-reconcile.mjs';
import { pullSnapshot, fetchFile, sha256, alone } from './github-snapshot.mjs';
import { run } from './core.mjs';

const SNAPSHOT = '.latex-local/snapshot.json', LABEL = 'from GitHub';
const decode = text => Uint8Array.from(atob(text), c => c.charCodeAt(0));
export const bytesOf = file => typeof file.content === 'string' ? new TextEncoder().encode(file.content) : decode(file.data);
const filesOf = list => new Map(list.map(file => [file.path, bytesOf(file)]));

/** The file digests {path: sha256} of the snapshot at `commit`, from its manifest only; {} when there is no common version or it holds no snapshot. */
export const baseOf = (host, project, commit) => !commit ? {} : alone(async () => {
  try { await host.github('pull', { project, commit, manifest_only: true }); }
  catch (error) { if (/Nothing was saved/.test(error.message)) return {}; throw error; } // the base is the new repository itself
  try {
    const manifest = JSON.parse(new TextDecoder().decode(await fetchFile(host, SNAPSHOT)));
    run('github.check', { manifest, reviewMax: 1 << 24 }); // shape, limits and safe names; the base only lends its digests
    return Object.fromEntries(manifest.files.map(f => [f.path, f.sha256]));
  } finally { await host.github('pull_end', {}).catch(() => {}); }
});

/**
 * What applying `incoming` (a pulled snapshot) to the open project means, from their common `base`. `local` is what the open project's
 * snapshot() returns. Returns planMerge's plan, whose `ops` the workspace applies: `text` (new content of a file that is text on both sides),
 * `put` and `remove`; plus `settings` naming main-file or compiler differences, which are reported and never applied.
 */
export async function planIncoming(base, incoming, local) {
  const texts = new Set(incoming.resources.filter(f => typeof f.content === 'string').map(f => f.path));
  const inPlace = local.files.filter(f => typeof f.content === 'string' && texts.has(f.path)).map(f => f.path);
  const plan = await planMerge(base, filesOf(incoming.resources), filesOf(local.files), { label: LABEL, inPlace });
  plan.settings = [...(incoming.main !== local.main ? [`main file ${incoming.main} on GitHub, ${local.main} here`] : []), ...(incoming.compiler !== local.compiler ? [`compiler ${incoming.compiler} on GitHub, ${local.compiler} here`] : [])];
  return plan;
}

/** The digests of the open project's files: the base when this computer has changed nothing since GitHub last had its version. */
export const digestsOf = async local => Object.fromEntries(await Promise.all(local.files.map(async f => [f.path, await sha256(bytesOf(f))])));

/**
 * The files a plan changes must still be as the plan saw them (`local` is the project it was made from): the person may have typed while GitHub was
 * read or a review was open, and applying would replace that text. Throws a retryable error (kind `transient`) before anything is applied.
 */
export async function unchanged(plan, local, snapshot) {
  const paths = new Set(plan.ops.map(op => op.path ?? op.from)), only = source => ({ files: source.files.filter(f => paths.has(f.path)) });
  const [was, now] = await Promise.all([digestsOf(only(local)), snapshot().then(source => digestsOf(only(source)))]);
  const moved = [...paths].filter(path => was[path] !== now[path]);
  if (moved.length) throw Object.assign(Error(`${moved.join(', ')} changed here while the other version was being read. Nothing was applied`), { kind: 'transient' });
}

/**
 * GitHub's head changed and this computer has not: bring the new version in. `apply(ops)` is the workspace's (context.applyIncoming), `snapshot()` the open project's.
 * Returns the outcome for the save queue. Refuses (a conflict to review) when nothing can apply changes here.
 */
export async function bringIn(host, project, entry, local, apply, snapshot) {
  if (!apply) return { ok: false, kind: 'conflict', message: 'This project changed on GitHub. Use Open from GitHub to get that version as a copy' };
  const incoming = await pullSnapshot(host, project), plan = await planIncoming(await digestsOf(local), incoming, local);
  if (plan.conflicts.length) return { ok: false, kind: 'conflict', message: 'This project changed both here and on GitHub. Save to keep both versions' }; // cannot happen from an unchanged base; never guess
  await unchanged(plan, local, snapshot);
  await apply(plan.ops);
  await host.github('adopt', { project, repository_id: entry.repository_id, commit: incoming.commit, digest: incoming.digest }); // GitHub's head is now this computer's base
  return { ok: true, digest: incoming.digest, commit: incoming.commit, imported: plan.ops.length, settings: plan.settings };
}

/** The unresolved conflicts of the project on GitHub: [{ branch, commit, digest, base, head, by, at, valid }]. */
export const listConflicts = (host, project) => host.github('conflicts', { project }).then(r => r.conflicts);

/**
 * Review one conflict against the open project. Which version is missing here decides what is brought in:
 * - this computer has GitHub's head: the conflict's version comes in;
 * - this computer is where the conflict came from (it still has the conflict's base, or no common version at all): GitHub's head comes in.
 * Returns { plan, head, conflict, incoming: 'conflict' | 'head' }; nothing changes.
 */
export async function reviewConflict(host, project, conflict, local) {
  const status = await host.github('status'), entry = status.projects?.find(p => p.project === project && p.state === 'bound');
  if (!entry) throw Error('This project is not linked to a GitHub repository');
  const { head } = await host.github('check', { project }), base = conflict.valid ? conflict.base : null;
  const { incoming } = run('github.review_side', { local: entry.head ?? null, remote: head, base: conflict.base ?? null, valid: !!conflict.valid }); // throws when this computer is behind
  const pulled = await pullSnapshot(host, project, null, incoming === 'conflict' ? { commit: conflict.commit } : {});
  if (incoming === 'head' && pulled.commit !== head) throw Error('GitHub changed while the conflict was being read. Review it again');
  const plan = await planIncoming(await baseOf(host, project, base), pulled, local);
  return { plan, head, conflict, incoming, local };
}

/**
 * Apply a reviewed resolution and save it: the queue (github-sync.mjs) records it first, so that if saving fails it is retried with the
 * same head and conflict, never as an ordinary save that could be mistaken for one built on GitHub's head.
 */
export async function resolve(sync, review, apply, snapshot) {
  if (!apply) throw Error('Changes cannot be applied to this project here');
  await unchanged(review.plan, review.local, snapshot); // the review may have been open for a while
  await sync.resolving({ head: review.head, commits: [review.conflict.commit] });
  // a resolution that could not be applied completely must never close the conflict: it stays open on GitHub, to be reviewed again
  try { await apply(review.plan.ops); } catch (error) { await sync.resolving(null); throw error; }
  return sync.saveNow();
}

/** One line per change, for the review shown before anything is applied. */
export function describe(plan) {
  const taken = plan.take.filter(t => t.from === 'mine').map(t => t.path), both = plan.conflicts.filter(c => c.kind === 'both-changed'), kept = plan.conflicts.filter(c => c.kind === 'changed-deleted');
  return [
    ...(taken.length ? [`From GitHub: ${taken.join(', ')}`] : []),
    ...both.map(c => `Kept as both versions: ${c.path} (the other one as ${c.mine})`),
    ...kept.map(c => `Changed on one side and deleted on the other, kept: ${c.path}`),
    ...(plan.remove.length ? [`Removed: ${plan.remove.join(', ')}`] : []),
    ...plan.settings.map(s => `Not changed: ${s}`),
  ];
}
