// SPDX-License-Identifier: AGPL-3.0-only
// GH-02: a project snapshot for GitHub. It is stored as ordinary files (the tree mirrors the project) plus `.latex-local/` members, so
// GitHub's own "Download ZIP" of a commit is a portable copy: project files, `.latex-local/history.json` (as the project ZIP has it),
// `.latex-local/output.pdf`, `.latex-local/review.json` (the room's PUBLIC chat, comments and tracked changes; private chat is never part of a
// snapshot), `.latex-local/snapshot.json` (this manifest) and `.latex-local/project.json` (added by the helper).
// The digest covers the canonical content (sorted paths, per-file SHA-256 and size, settings), never ZIP bytes or timestamps.
// Uploads and downloads go through this computer's helper (native/src/github/sync.rs); this page never sees a token.
import { sanitize, LIMITS as REVIEW_LIMITS } from './review.mjs';
const META = '.latex-local/', HISTORY = META + 'history.json', PDF = META + 'output.pdf', REVIEW = META + 'review.json', SNAPSHOT = META + 'snapshot.json', MARKER = META + 'project.json';
const RESERVED = [HISTORY, PDF, REVIEW, SNAPSHOT, MARKER], MAX_FILES = 1000, MAX_TOTAL = 96 * 1024 * 1024, MAX_HISTORY = 12 * 1024 * 1024, RAW = 270000;
const COMPILERS = ['pdflatex', 'xelatex', 'lualatex'];
const safe = path => typeof path === 'string' && path.length > 0 && path.length <= 1024 && !/[\\\x00-\x1f\x7f:]/.test(path) && path.split('/').every(part => part && part !== '.' && part !== '..');
const hex = buffer => [...new Uint8Array(buffer)].map(b => b.toString(16).padStart(2, '0')).join('');
export const sha256 = async bytes => hex(await crypto.subtle.digest('SHA-256', bytes));
const b64 = bytes => { let text = ''; for (let i = 0; i < bytes.length; i += 0x8000) text += String.fromCharCode(...bytes.subarray(i, i + 0x8000)); return btoa(text); };
const unb64 = text => Uint8Array.from(atob(text), c => c.charCodeAt(0));
const order = (a, b) => a < b ? -1 : a > b ? 1 : 0;

/** The public log as the file it is stored in: fixed field order inside every entry, so every replica of the same log writes the same bytes. */
export const reviewJson = entries => '{"format":"latex-local-review","version":1,"entries":[\n' + entries.map(e => JSON.stringify(e, Object.keys(e).sort())).join(',\n') + '\n]}\n'; // one entry per line; flat entries, so the key list is complete

/** The canonical digest of a snapshot description: fixed field order, sorted lists, no timestamps. */
export const digestOf = ({ main, compiler, folders, files, history, pdf, review }) => sha256(new TextEncoder().encode(JSON.stringify([1, main, compiler, folders,
  files.map(file => [file.path, file.size, file.sha256]), history?.sha256 ?? null, pdf ? [pdf.sha256, pdf.source ?? null, !!pdf.stale, !!pdf.imported] : null, review?.sha256 ?? null])));

/**
 * `source` is what the open project provides after flushing its pending edits: { main, compiler, folders, files: [{ path, content | data }],
 * history: string | null, pdf: { blob, source, stale, imported } | null, review: entries of the public review log | null }. Throws, with a message for the person, when the project
 * cannot be stored; never drops something silently (what is left out is named in `omitted`, or is excluded by design in `excluded`).
 */
export async function buildSnapshot(source) {
  const { main, compiler, files } = source, omitted = [];
  if (!Array.isArray(files) || !files.length || files.length > MAX_FILES) throw Error('A GitHub snapshot holds 1 to 1000 project files');
  if (!safe(main) || !COMPILERS.includes(compiler)) throw Error('The project settings are not valid');
  const seen = new Set(), entries = [];
  let total = 0;
  for (const file of files) {
    if (!safe(file.path) || seen.has(file.path) || (typeof file.content === 'string') === (typeof file.data === 'string')) throw Error('The project has an invalid or duplicate file name');
    if (RESERVED.includes(file.path)) throw Error(`${file.path} is a name LaTeX Local keeps for its own GitHub files. Rename it before saving`);
    seen.add(file.path);
    const bytes = typeof file.content === 'string' ? new TextEncoder().encode(file.content) : unb64(file.data);
    total += bytes.length;
    if (total > MAX_TOTAL) throw Error('The project is larger than the 96 MB that GitHub storage accepts here. Nothing was uploaded');
    entries.push({ path: file.path, bytes, size: bytes.length, sha256: await sha256(bytes) });
  }
  entries.sort((a, b) => order(a.path, b.path));
  const implied = new Set(); for (const { path } of entries) for (let at = path.indexOf('/'); at > 0; at = path.indexOf('/', at + 1)) implied.add(path.slice(0, at));
  const folders = [...new Set(source.folders ?? [])].filter(name => safe(name) && !implied.has(name) && !seen.has(name)).sort(order); // only the empty ones: Git cannot hold an empty folder
  const manifest = { format: 'latex-local-snapshot', version: 1, main, compiler, folders, files: entries.map(({ path, size, sha256 }) => ({ path, size, sha256 })), history: null, pdf: null, review: null };
  const extra = [];
  if (typeof source.history === 'string' && source.history.length <= MAX_HISTORY) {
    const bytes = new TextEncoder().encode(source.history); total += bytes.length;
    manifest.history = { size: bytes.length, sha256: await sha256(bytes) }; extra.push({ path: HISTORY, bytes, ...manifest.history });
  } else omitted.push('edit history (unavailable or too large)');
  const log = sanitize(source.review ?? []);
  if (log.length) { // a log that is not valid or within the room's limits is cut at its valid prefix, and that is said
    if (log.length < source.review.length) omitted.push(`part of the review log (${source.review.length - log.length} entries over the limit or not valid)`);
    const bytes = new TextEncoder().encode(reviewJson(log)); total += bytes.length;
    manifest.review = { size: bytes.length, sha256: await sha256(bytes), entries: log.length }; extra.push({ path: REVIEW, bytes, size: bytes.length, sha256: manifest.review.sha256 });
  }
  if (source.pdf) {
    const bytes = new Uint8Array(await source.pdf.blob.arrayBuffer()); total += bytes.length;
    manifest.pdf = { size: bytes.length, sha256: await sha256(bytes), source: source.pdf.source ?? null, stale: !!source.pdf.stale, imported: !!source.pdf.imported }; extra.push({ path: PDF, bytes, size: bytes.length, sha256: manifest.pdf.sha256 });
  }
  if (total > MAX_TOTAL) throw Error('The project, its PDF and its history together are larger than the 96 MB that GitHub storage accepts here. Nothing was uploaded');
  manifest.digest = await digestOf(manifest);
  manifest.complete = !omitted.length; manifest.omitted = omitted;
  manifest.excluded = ['SyncTeX and compile log (made again by compiling)', 'saved research-cell outputs', 'installed TeX packages', 'private chat', 'tokens, keys, passcodes, device paths and permissions'];
  const bytes = new TextEncoder().encode(JSON.stringify(manifest, null, 1) + '\n');
  return { digest: manifest.digest, complete: manifest.complete, omitted, manifest, total, entries: [...entries, ...extra, { path: SNAPSHOT, bytes, size: bytes.length, sha256: await sha256(bytes) }] };
}

/** Upload to the bound project's repository. Resolves with the helper's answer ({ pushed, unchanged, commit, digest }); rejects with its message. */
export async function pushSnapshot(host, project, snapshot, { signal } = {}) {
  const files = snapshot.entries.map(({ path, size, sha256 }) => ({ path, size, sha256 }));
  if (JSON.stringify(files).length > 900000) throw Error('The project has too many or too long file names for one GitHub save');
  // Cancelling before the commit call frees what the helper staged and publishes nothing; once the commit is under way it is not interruptible
  // (a lost answer is recognised on the next save by the helper's journal).
  const stop = () => { if (signal?.aborted) throw Object.assign(Error('Cancelled. Nothing was uploaded'), { name: 'AbortError', kind: 'cancelled' }); };
  try {
    stop(); await host.github('push_begin', { project, files });
    for (const { path, bytes } of snapshot.entries) for (let at = 0; at < bytes.length; at += RAW) { stop(); await host.github('push_chunk', { project, path, offset: at, data: b64(bytes.subarray(at, at + RAW)) }); }
    stop();
  } catch (error) { await host.github('push_abort', {}).catch(() => {}); throw error; }
  return host.github('push_commit', { project });
}

async function fetchFile(host, path) {
  const parts = []; let size = 0;
  for (;;) {
    const part = await host.github('pull_read', { path, offset: size }), chunk = unb64(part.data);
    parts.push(chunk); size += chunk.length; if (part.eof) break;
  }
  const out = new Uint8Array(size); let at = 0; for (const chunk of parts) { out.set(chunk, at); at += chunk.length; }
  return out;
}
/** The same split the ZIP importer makes: text that is valid UTF-8 stays text, anything else is kept byte for byte. */
function resource(path, bytes) {
  try {
    const content = new TextDecoder('utf-8', { fatal: true }).decode(bytes);
    if (!content.includes('\0') && content.isWellFormed() && content.length <= 2000000) return { path, content };
  } catch { /* binary */ }
  return { path, data: b64(bytes) };
}
const sane = (value, ok) => { if (!ok(value)) throw Error('The snapshot on GitHub is not valid; nothing was opened'); return value; };

/** Fetch the latest snapshot, check every file against the manifest and recompute the digest. Nothing local changes. */
export async function pullSnapshot(host, project) {
  const head = await host.github('pull', { project });
  try {
    const manifest = sane(JSON.parse(new TextDecoder().decode(await fetchFile(host, SNAPSHOT))), m => m?.format === 'latex-local-snapshot' && m.version === 1 && safe(m.main) && COMPILERS.includes(m.compiler) &&
      Array.isArray(m.files) && m.files.length >= 1 && m.files.length <= MAX_FILES && Array.isArray(m.folders) && m.folders.length <= MAX_FILES && m.folders.every(safe) && /^[0-9a-f]{64}$/.test(m.digest) &&
      (m.review == null || (Number.isSafeInteger(m.review.size) && m.review.size <= REVIEW_LIMITS.bytes + 16384 && /^[0-9a-f]{64}$/.test(m.review.sha256) && Number.isSafeInteger(m.review.entries))));
    const resources = [], paths = new Set();
    for (const item of manifest.files) {
      sane(item, i => safe(i.path) && !RESERVED.includes(i.path) && !paths.has(i.path) && Number.isSafeInteger(i.size) && /^[0-9a-f]{64}$/.test(i.sha256)); paths.add(item.path);
      const bytes = await fetchFile(host, item.path);
      if (bytes.length !== item.size || await sha256(bytes) !== item.sha256) throw Error(`${item.path} does not match the snapshot; nothing was opened`);
      resources.push(resource(item.path, bytes));
    }
    if (!paths.has(manifest.main)) throw Error('The snapshot on GitHub is not valid; nothing was opened');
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
    return { commit: head.commit, digest: manifest.digest, main: manifest.main, compiler: manifest.compiler, folders: manifest.folders, resources, history, review, pdf,
      pdfStale: !!manifest.pdf?.stale, omitted, ignored: head.ignored ?? [] };
  } finally { await host.github('pull_end', {}).catch(() => {}); }
}

/** Open a pulled snapshot as a NEW local project (never the open one). `store` is overleafLocalProjects; `native` the bundled editor data. */
export async function openCopy(store, native, name, pulled) {
  const id = await store.local(native, name, pulled.resources, pulled.main, pulled.compiler, undefined, pulled.folders);
  const done = { id, history: false, pdf: false, review: false };
  if (pulled.history) done.history = await import('./history.mjs').then(async m => m.restore(id, (await store.read(id)).files, pulled.history)).catch(() => false);
  if (pulled.review?.length) done.review = await store.setMeta(id, 'review', pulled.review).then(() => true, () => false); // the seed of the copy's own room
  if (pulled.pdf) done.pdf = await store.read(id).then(({ project }) => store.viewPdf(project, pulled.pdf)).then(() => true, () => false);
  return done;
}
