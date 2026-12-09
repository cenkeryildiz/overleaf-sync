// SPDX-License-Identifier: AGPL-3.0-only
// Stage 4 S4-06: explicit reconciliation of two separately edited copies of one room project (a copy edited offline, or two groups
// that edited apart). Compares both against the file digests of their last common point (saveForReopen's `digests`) and proposes
// a plan; nothing is applied until the user confirms, and no version is ever dropped: when both sides changed a file, or one side
// deleted what the other changed, both versions are kept. Live text conflicts of open files use lan-guest.mjs `reconcile`.
// The decisions live in latex-core (runtime/core/src/ot.rs, RC-09); digests stay here (platform Web Crypto, async).
import { run } from './core.mjs';
import { sha256 } from './lan-transfer.mjs';
const isText = bytes => { try { new TextDecoder('utf-8', { fatal: true }).decode(bytes); return true; } catch { return false; } };
const put = (path, bytes) => ({ kind: 'put', path, bytes, doc: isText(bytes) }); // the project tree refuses a put onto an existing path
const wire = path => path.isWellFormed() ? path : '\0'; // JSON cannot carry a lone surrogate; NUL is an invalid project path

/** A free name next to `path` for the other version: "main (my version).tex", then "(my version 2)", ... */
export const keepName = (path, taken, label = 'my version') => run('ot.keep_name', { path: path.toWellFormed(), taken: [...taken], label });

/**
 * base: {path: sha256 hex} at the last common point; mine, theirs: Map(path -> bytes). Returns
 * { unchanged, take: [{path, from:'mine'|'theirs'}], remove: [path], conflicts: [{path, kind:'both-changed'|'changed-deleted', keep:[...]}] }
 * plus `ops`: the file changes that turn `theirs` (the room) into the merged project, ready for fs() after confirmation.
 */
export async function planMerge(base, mine, theirs, { label, inPlace } = {}) { // GH-06: label names `mine`'s version of a file both sides changed; inPlace lists paths that are text on both sides
  const digest = async map => Promise.all([...map].map(async ([p, b]) => [wire(p), await sha256(b)]));
  const [dm, dt] = await Promise.all([digest(mine), digest(theirs)]);
  const plan = run('ot.plan_merge', { base: Object.fromEntries(Object.entries(base).map(([p, h]) => [wire(p), h])), mine: dm, theirs: dt, ...(label ? { label } : {}), ...(inPlace ? { in_place: [...inPlace].map(wire) } : {}) });
  plan.ops = plan.ops.map(op => op.kind === 'put' ? put(op.path, mine.get(op.of)) : op.kind === 'edit' ? { kind: 'text', path: op.path, text: new TextDecoder().decode(mine.get(op.of)) } : op); // edit: the existing text file gets mine's content
  return plan;
}
