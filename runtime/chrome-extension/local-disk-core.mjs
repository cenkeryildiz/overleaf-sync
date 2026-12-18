// SPDX-License-Identifier: AGPL-3.0-only
// Only handles explicitly granted by Chrome can reach the filesystem; a path never grants access.
export function parts(path) {
  if (typeof path !== 'string' || path.length > 1024 || /[\\\0]/.test(path)) throw Error('Invalid project path');
  const result = path.split('/');
  if (result.some(p => !p || p === '.' || p === '..' || p.startsWith('.'))) throw Error('Invalid project path');
  return result;
}
/** The main document of imported files: main.tex, else the shallowest .tex that starts a document, else the first .tex (none: undefined). */
export function pickMain(files) {
  const tex = files.filter(f => typeof f.content === 'string' && /\.tex$/i.test(f.path)), depth = f => f.path.split('/').length;
  return (tex.find(f => f.path === 'main.tex') ?? tex.filter(f => /^[^%\n]*\\documentclass/m.test(f.content) && /\\begin\s*\{document\}/.test(f.content)).sort((x, y) => depth(x) - depth(y))[0] ?? tex[0])?.path;
}
/** True when the bytes start with a UTF-8 byte order mark. A text file keeps it as `bom: true` beside its BOM-less content (folder stamps, ZIP and file imports, GitHub pulls). */
export const hasBom = bytes => bytes[0] === 239 && bytes[1] === 187 && bytes[2] === 191;
export const digest = async bytes => [...new Uint8Array(await crypto.subtle.digest('SHA-256', bytes))].map(n => n.toString(16).padStart(2, '0')).join('');
export function bytesOf(file, stamp = {}) {
  if (typeof file.content !== 'string') return Uint8Array.from(atob(file.data), c => c.charCodeAt(0));
  const text = stamp.crlf ? file.content.replace(/\r?\n/g, '\r\n') : file.content;
  const bytes = new TextEncoder().encode(text);
  if (!stamp.bom) return bytes;
  const result = new Uint8Array(bytes.length + 3); result.set([239, 187, 191]); result.set(bytes, 3); return result;
}
export async function parent(root, path, create = false) {
  const names = parts(path), name = names.pop(); let dir = root;
  for (const part of names) dir = await dir.getDirectoryHandle(part, { create });
  return { dir, name };
}
async function existing(root, path) {
  try { const { dir, name } = await parent(root, path); return await dir.getFileHandle(name); }
  catch (error) { if (error.name === 'NotFoundError') return null; throw error; }
}
const conflict = path => Object.assign(Error(`${path} changed outside Chrome. Your browser edit is kept; export it before reopening the disk version.`), { name: 'ConflictError' });
export async function check(root, path, stamp, wanted) {
  const handle = await existing(root, path);
  if (!handle) { if (stamp?.hash) throw conflict(path); return { handle: null, hash: null }; }
  const file = await handle.getFile(), hash = await digest(await file.arrayBuffer());
  // An empty file with no known version is what an interrupted first save leaves behind; it holds no user data.
  if (hash !== stamp?.hash && hash !== wanted && (stamp?.hash || file.size)) throw conflict(path);
  return { handle, hash };
}
export async function write(root, file, stamps) {
  const stamp = stamps[file.path], bytes = bytesOf(file, stamp), hash = await digest(bytes);
  const held = await check(root, file.path, stamp, hash);
  if (held.hash !== hash) {
    let handle = held.handle;
    if (!handle) { const { dir, name } = await parent(root, file.path, true); handle = await dir.getFileHandle(name, { create: true }); }
    const before = await digest(await (await handle.getFile()).arrayBuffer());
    if (held.hash !== null && before !== held.hash || held.hash === null && (await handle.getFile()).size !== 0) throw conflict(file.path);
    const stream = await handle.createWritable({ mode: 'exclusive' });
    try {
      await stream.write(bytes);
      if (before !== await digest(await (await handle.getFile()).arrayBuffer())) throw conflict(file.path);
      await stream.close();
    } catch (error) { await stream.abort().catch(() => {}); throw error; }
    if (hash !== await digest(await (await handle.getFile()).arrayBuffer())) throw Error(`${file.path} could not be verified after saving. Browser recovery is kept.`);
  }
  stamps[file.path] = { ...stamp, hash };
}
// APFS/NTFS folders treat names differing only by case or Unicode form as one file.
const folded = path => path.normalize('NFC').toLowerCase();
async function sameEntry(root, handle, path, byName) {
  for (const twin of byName.get(folded(path)) || []) { const other = await existing(root, twin.path); if (other && await handle.isSameEntry(other)) return true; }
  return false;
}
// `full`: `after` is the whole project, so stamped paths missing from it are unfinished removals.
export async function applyChanges(root, stamps, before, after, full = false) {
  const next = new Map(after.map(f => [f.path, f])), byName = Map.groupBy(after, f => folded(f.path));
  const removed = before.filter(f => !next.has(f.path));
  const known = new Set(before.map(f => f.path)), stale = full ? Object.keys(stamps).filter(p => !next.has(p) && !known.has(p)) : [];
  // A rename keeps its document id; carry the old BOM/CRLF flags to the new name.
  const flags = new Map(removed.filter(f => f.doc && stamps[f.path]).map(f => [f.doc, stamps[f.path]]));
  for (const f of after) if (!stamps[f.path] && flags.has(f.doc)) stamps[f.path] = { bom: flags.get(f.doc).bom, crlf: flags.get(f.doc).crlf };
  // Compare with what the disk is known to hold, so a failed earlier save is retried.
  const changed = []; for (const f of after) if (stamps[f.path]?.hash !== await digest(bytesOf(f, stamps[f.path]))) changed.push(f);
  // Check every affected path before the first write; copy/verify destinations before removing old names.
  for (const file of changed) await check(root, file.path, stamps[file.path], await digest(bytesOf(file, stamps[file.path])));
  for (const file of removed) await check(root, file.path, stamps[file.path], null);
  for (const file of changed) await write(root, file, stamps);
  for (const path of [...removed.map(f => f.path), ...stale]) {
    try {
      const found = await check(root, path, stamps[path], null);
      if (found.handle && !await sameEntry(root, found.handle, path, byName)) { const { dir, name } = await parent(root, path); await dir.removeEntry(name); }
    } catch (error) { if (error.name !== 'ConflictError' || !stale.includes(path)) throw error; } // an outside-changed file stays; its stamp is dropped
    delete stamps[path];
  }
}
const supported = /\.(tex|ltx|sty|cls|bib|bst|bbl|bbx|cbx|lbx|def|cfg|clo|fd|map|png|jpe?g|pdf|svg|eps|ps|csv|tsv|dat|txt)$/i;
export async function scan(root) {
  const files = [], originals = new Map(), hashes = new Map(); let total = 0;
  const add = (path, file) => { files.push(new File([file], path, { type: file.type, lastModified: file.lastModified })); originals.set(path, file); };
  // A helper folder lists, hashes and reads small files in one reply (the helper applies the rules and limits below); anything else is walked.
  const found = await root.snapshot?.();
  if (found) { for (const { path, file, sha256 } of found) { add(path, file); hashes.set(path, sha256); } return { files, originals, hashes }; }
  async function walk(dir, prefix = '', depth = 0) {
    if (depth > 16) throw Error('Project folder nesting is too deep');
    for await (const [name, handle] of dir.entries()) {
      if (name.startsWith('.') || /^(node_modules|target|__pycache__|build|dist)$/i.test(name)) continue;
      const path = prefix + name; parts(path);
      if (handle.kind === 'directory') { await walk(handle, path + '/', depth + 1); continue; }
      if (!supported.test(name) || /^(credentials|secrets|passwords)(\.|$)/i.test(name)) continue;
      const file = await handle.getFile(); total += file.size;
      if (files.length >= 1000 || total > 64 * 1024 * 1024) throw Error('Project exceeds 1,000 files or 64 MB; choose its own project folder');
      add(path, file);
    }
  }
  await walk(root); return { files, originals };
}
/** `hashes`: what the helper hashed while listing; bytes that differ were read from a file that changed meanwhile. */
export async function stampsFor(resources, originals, hashes) {
  const stamps = {};
  for (const resource of resources) {
    const bytes = new Uint8Array(await originals.get(resource.path).arrayBuffer());
    const text = typeof resource.content === 'string' ? resource.content : '';
    const hash = await digest(bytes);
    if (hashes?.get(resource.path) && hashes.get(resource.path) !== hash) throw Error(`${resource.path} changed while the folder was being opened. Open it again.`);
    stamps[resource.path] = { hash, bom: hasBom(bytes),
      crlf: text.includes('\r\n') && !/(^|[^\r])\n/.test(text) };
  }
  return stamps;
}
