// SPDX-License-Identifier: AGPL-3.0-only
// GH-02: a project snapshot for GitHub. It is stored as ordinary files (the tree mirrors the project) plus `.latex-local/` members, so
// GitHub's own "Download ZIP" of a commit is a portable copy: project files, `.latex-local/history.json` (as the project ZIP has it),
// `.latex-local/output.pdf`, `.latex-local/review.json` (the room's PUBLIC chat, comments and tracked changes; private chat is never part of a
// snapshot), `.latex-local/snapshot.json` (this manifest) and `.latex-local/project.json` (added by the helper).
// The digest covers the canonical content (sorted paths, per-file SHA-256 and size, settings), never ZIP bytes or timestamps.
// Uploads and downloads go through this computer's helper (native/src/github/sync.rs); this page never sees a token.
import { sanitize, LIMITS as REVIEW_LIMITS } from './review.mjs';
import { run } from './core.mjs';
import { bytesOf as bytesOfFile, hasBom } from './local-disk-core.mjs'; // the folder projects' BOM mechanism: `bom` on a file puts EF BB BF back in front of its text
// The manifest, digest, review file and manifest checks are the latex-core `github.*` operations (runtime/core/src/github.rs); this file reads and hashes the bytes.
const META = '.latex-local/', HISTORY = META + 'history.json', PDF = META + 'output.pdf', REVIEW = META + 'review.json', SNAPSHOT = META + 'snapshot.json', RAW = 270000;
const hex = buffer => [...new Uint8Array(buffer)].map(b => b.toString(16).padStart(2, '0')).join('');
export const sha256 = async bytes => hex(await crypto.subtle.digest('SHA-256', bytes));
const b64 = bytes => { let text = ''; for (let i = 0; i < bytes.length; i += 0x8000) text += String.fromCharCode(...bytes.subarray(i, i + 0x8000)); return btoa(text); };
const unb64 = text => Uint8Array.from(atob(text), c => c.charCodeAt(0));
const encode = text => new TextEncoder().encode(text);

/** The public log as the file it is stored in: fixed field order inside every entry, so every replica of the same log writes the same bytes. */
export const reviewJson = entries => run('github.review_json', { entries }).text;

/** The canonical digest of a snapshot description: fixed field order, sorted lists, no timestamps. */
export const digestOf = async manifest => run('github.digest', manifest).digest;

/**
 * `source` is what the open project provides after flushing its pending edits: { main, compiler, folders, files: [{ path, content | data }],
 * history: string | null, pdf: { blob, source, stale, imported } | null, review: entries of the public review log | null }. Throws, with a message for the person, when the project
 * cannot be stored; never drops something silently (what is left out is named in `omitted`, or is excluded by design in `excluded`).
 */
export async function buildSnapshot(source) {
  const { main, compiler, files } = source, bytesOf = new Map(), facts = [];
  for (const file of Array.isArray(files) ? files : []) { // sizes and hashes only; the rules (names, limits, order) are the core's
    const ok = (typeof file.content === 'string') !== (typeof file.data === 'string'), bytes = !ok ? null : bytesOfFile(file, { bom: file.bom });
    facts.push(bytes ? { path: file.path, ok, size: bytes.length, sha256: await sha256(bytes) } : { path: file.path, ok });
    if (bytes && typeof file.path === 'string') bytesOf.set(file.path, bytes);
  }
  const log = sanitize(source.review ?? []), extra = [];
  const piece = async (path, bytes, more) => { extra.push({ path, bytes, size: bytes.length, sha256: await sha256(bytes) }); return { size: bytes.length, sha256: extra.at(-1).sha256, ...more }; };
  const history = typeof source.history === 'string' ? await piece(HISTORY, encode(source.history), { chars: source.history.length }) : null;
  const review = log.length ? await piece(REVIEW, encode(reviewJson(log)), { entries: log.length, dropped: source.review.length - log.length }) : null;
  const pdf = source.pdf ? await piece(PDF, new Uint8Array(await source.pdf.blob.arrayBuffer()), { source: source.pdf.source ?? null, stale: !!source.pdf.stale, imported: !!source.pdf.imported }) : null;
  const built = run('github.build', { main, compiler, folders: source.folders ?? [], files: facts, history, review, pdf }), manifest = JSON.parse(built.text);
  const entries = manifest.files.map(({ path, size, sha256 }) => ({ path, bytes: bytesOf.get(path), size, sha256 })), kept = new Set([manifest.history && HISTORY, manifest.review && REVIEW, manifest.pdf && PDF]);
  const bytes = encode(built.text);
  return { digest: built.digest, complete: built.complete, omitted: built.omitted, manifest, total: built.total, entries: [...entries, ...extra.filter(e => kept.has(e.path)), { path: SNAPSHOT, bytes, size: bytes.length, sha256: await sha256(bytes) }] };
}

/** Upload to the bound project's repository; only the files that differ from this computer's last saved snapshot cross to the helper. Resolves with the helper's answer ({ pushed, unchanged, commit, digest }); rejects with its message. */
/** `expect`/`merge` (GH-06): a resolution built on GitHub's head `expect` that closes the conflict commits `merge`. */
export async function pushSnapshot(host, project, snapshot, { signal, expect, merge } = {}) {
  const files = snapshot.entries.map(({ path, size, sha256 }) => ({ path, size, sha256 }));
  if (JSON.stringify(files).length > 900000) throw Error('The project has too many or too long file names for one GitHub save');
  // Cancelling before the commit call frees what the helper staged and publishes nothing; once the commit is under way it is not interruptible
  // (a lost answer is recognised on the next save by the helper's journal).
  const stop = () => { if (signal?.aborted) throw Object.assign(Error('Cancelled. Nothing was uploaded'), { name: 'AbortError', kind: 'cancelled' }); };
  try {
    stop(); const begun = await host.github('push_begin', { project, files, ...(merge?.length ? { expect, merge } : {}) });
    // The helper names the files whose bytes it needs: the others are exactly what it last saved and verified (path, size and SHA-256 equal). A helper that
    // does not say (older) gets every file, as before; one that is sent a file it did not ask for accepts it.
    const need = Array.isArray(begun?.need) ? new Set(begun.need) : null;
    for (const { path, bytes } of snapshot.entries) { if (need && !need.has(path)) continue; for (let at = 0; at < bytes.length; at += RAW) { stop(); await host.github('push_chunk', { project, path, offset: at, data: b64(bytes.subarray(at, at + RAW)) }); } }
    stop();
  } catch (error) { await host.github('push_abort', {}).catch(() => {}); throw error; }
  return host.github('push_commit', { project });
}

/** The helper holds one fetched snapshot at a time: reads of GitHub versions (opening, conflicts, History) take turns, so one never replaces another's. */
let turn = Promise.resolve();
export const alone = work => { const job = turn.then(work); turn = job.catch(() => {}); return job; };

export async function fetchFile(host, path) {
  const parts = []; let size = 0;
  for (;;) {
    const part = await host.github('pull_read', { path, offset: size }), chunk = unb64(part.data);
    parts.push(chunk); size += chunk.length; if (part.eof) break;
  }
  const out = new Uint8Array(size); let at = 0; for (const chunk of parts) { out.set(chunk, at); at += chunk.length; }
  return out;
}
/** The same split the ZIP importer makes: text that is valid UTF-8 stays text, anything else is kept byte for byte. */
export function resource(path, bytes) {
  try {
    const content = new TextDecoder('utf-8', { fatal: true }).decode(bytes);
    if (!content.includes('\0') && content.isWellFormed() && content.length <= 2000000) return { path, content, ...(hasBom(bytes) ? { bom: true } : {}) }; // the decoder drops a byte order mark: `bom` keeps it
  } catch { /* binary */ }
  return { path, data: b64(bytes) };
}
/** Fetch the latest snapshot, check every file against the manifest and recompute the digest. Nothing local changes. */
export const pullSnapshot = (host, project, repository, options) => alone(() => pulled(host, project, repository, options));
async function pulled(host, project, repository, { commit, save } = {}) { // `save`: the helper also writes the project files into a temporary Mac folder // `repository` (GH-04): read one that is not linked yet, by its numeric id; `commit` (GH-06): an older version
  const head = await host.github('pull', repository ? { repository_id: repository } : { project, ...(commit ? { commit } : {}) });
  try {
    const manifest = JSON.parse(new TextDecoder().decode(await fetchFile(host, SNAPSHOT)));
    run('github.check', { manifest, reviewMax: REVIEW_LIMITS.bytes + 16384 }); // shape, limits, safe unreserved unique names, the main file among them
    const resources = [], originals = new Map();
    for (const item of manifest.files) {
      const bytes = await fetchFile(host, item.path);
      if (bytes.length !== item.size || await sha256(bytes) !== item.sha256) throw Error(`${item.path} does not match the snapshot; nothing was opened`);
      resources.push(resource(item.path, bytes)); if (save) originals.set(item.path, new Blob([bytes]));
    }
    let history = null, pdf = null, review = []; const omitted = [...(Array.isArray(manifest.omitted) ? manifest.omitted.filter(x => typeof x === 'string').slice(0, 10) : [])];
    if (manifest.history) {
      const bytes = await fetchFile(host, HISTORY);
      if (bytes.length !== manifest.history.size || await sha256(bytes) !== manifest.history.sha256) throw Error('The saved edit history does not match the snapshot; nothing was opened');
      try { history = JSON.parse(new TextDecoder('utf-8', { fatal: true }).decode(bytes)); } catch { omitted.push('edit history (not readable)'); }
    }
    if (manifest.review) {
      const bytes = await fetchFile(host, REVIEW);
      if (bytes.length !== manifest.review.size || bytes.length > REVIEW_LIMITS.bytes + 16384 || await sha256(bytes) !== manifest.review.sha256) throw Error('The saved review log does not match the snapshot; nothing was opened');
      try {
        const file = JSON.parse(new TextDecoder('utf-8', { fatal: true }).decode(bytes)); review = file?.format === 'latex-local-review' && file.version === 1 ? sanitize(file.entries) : [];
        if (review.length !== manifest.review.entries) omitted.push('part of the review log (not valid)');
      } catch { omitted.push('review log (not readable)'); }
    }
    if (manifest.pdf) {
      const bytes = await fetchFile(host, PDF);
      if (bytes.length !== manifest.pdf.size || await sha256(bytes) !== manifest.pdf.sha256) throw Error('The saved PDF does not match the snapshot; nothing was opened');
      pdf = new Blob([bytes], { type: 'application/pdf' });
    }
    if (await digestOf(manifest) !== manifest.digest) throw Error('The snapshot digest does not match its contents; nothing was opened');
    const folder = save ? await host.github('pull_save', { project: head.project }).catch(() => null) : null; // an older helper: the copy stays in Chrome only
    return { folder, originals, commit: head.commit, project: head.project, digest: manifest.digest, main: manifest.main, compiler: manifest.compiler, folders: manifest.folders, resources, history, review, pdf,
      pdfStale: !!manifest.pdf?.stale, omitted, ignored: head.ignored ?? [] };
  } finally { await host.github('pull_end', {}).catch(() => {}); }
}

/** Open a pulled snapshot as a NEW local project (never the open one). `store` is overleafLocalProjects; `native` the bundled editor data. */
export async function openCopy(store, native, name, pulled, projectId) { // projectId (GH-04): the copy keeps the shared project's UUID
  const id = await store.local(native, name, pulled.resources, pulled.main, pulled.compiler, undefined, pulled.folders, projectId);
  const done = { id, history: false, pdf: false, review: false };
  if (pulled.history) done.history = await import('./history.mjs').then(async m => m.restore(id, (await store.read(id)).files, pulled.history)).catch(() => false);
  if (pulled.review?.length) done.review = await store.setMeta(id, 'review', pulled.review).then(() => true, () => false); // the seed of the copy's own room
  if (pulled.pdf) done.pdf = await store.read(id).then(({ project }) => store.viewPdf(project, pulled.pdf)).then(() => true, () => false);
  return done;
}
