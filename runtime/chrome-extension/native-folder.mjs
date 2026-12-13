// SPDX-License-Identifier: AGPL-3.0-only
// Project folders served by the installed helper (native/src/folders.rs), shaped like the FileSystemDirectoryHandle /
// FileSystemFileHandle subset that local-disk-core.mjs uses, so its conflict, verify-after-write and rename rules apply unchanged.
// The page only ever holds an opaque grant token; the helper decides what that token may touch.
import { digest } from './local-disk-core.mjs';

const CHUNK = 262144;
const ONE_MESSAGE = 524288; // largest file sent by folder_write in one message (native/src/folders.rs SMALL_WRITE)
const unknown = error => /Unknown folder operation/.test(error?.message); // an older helper: the operation does not exist yet, nothing was changed
const withoutWrite = new WeakSet(); // helpers known to lack folder_write
const b64 = bytes => { let text = ''; for (let at = 0; at < bytes.length; at += 0x8000) text += String.fromCharCode(...bytes.subarray(at, at + 0x8000)); return btoa(text); };
const sub = (rel, name) => rel ? rel + '/' + name : name;
const failure = (error, path) => error.kind === 'not_found' ? new DOMException(error.message, 'NotFoundError')
  : error.kind === 'conflict' ? Object.assign(Error(`${path} changed outside Chrome. Your browser edit is kept; export it before reopening the disk version.`), { name: 'ConflictError' }) : error;
const call = async (host, op, args, path) => { try { return await host.folder(op, args); } catch (error) { throw failure(error, path); } };

class Entry {
  constructor(host, root, rel, name) { Object.assign(this, { host, root, rel, name }); }
  call(op, args = {}) { return call(this.host, op, { root: this.root, ...args }, this.rel); }
  async isSameEntry(other) {
    if (!(other instanceof Entry) || other.kind !== this.kind) return false;
    if (!this.rel || !other.rel) return !this.rel && !other.rel && this.root === other.root; // roots are one grant per folder
    try { return (await this.call('stat', { path: this.rel })).id === (await other.call('stat', { path: other.rel })).id; } catch { return false; }
  }
}
class NativeFile extends Entry {
  kind = 'file';
  lazy = false; // not on disk yet: it is created by the first committed write, so an abandoned save leaves nothing behind
  async getFile() {
    const bytesOf = part => Uint8Array.from(atob(part.data), c => c.charCodeAt(0));
    let part;
    try { part = await this.call('read', { path: this.rel, offset: 0, length: CHUNK }); } catch (error) { if (this.lazy && error.name === 'NotFoundError') return new File([], this.name); throw error; }
    // A helper that answers reads with the modification time needs no separate stat (RUST-1 follow-up); an older one is asked as before
    const lastModified = part.mtime_ms ?? (await this.call('stat', { path: this.rel })).mtime_ms;
    const chunks = [bytesOf(part)];
    for (let offset = chunks[0].length; !part.eof && chunks.at(-1).length; offset += chunks.at(-1).length) { part = await this.call('read', { path: this.rel, offset, length: CHUNK }); chunks.push(bytesOf(part)); }
    return new File(chunks, this.name, { lastModified });
  }
  async state() { const file = await this.getFile(); return { size: file.size, hash: await digest(await file.arrayBuffer()) }; }
  async createWritable() {
    const { size, hash } = await this.state(), before = size ? hash : null, parts = []; // null: the target must be absent or empty
    return {
      write: async bytes => { parts.push(new Uint8Array(bytes)); },
      abort: async () => { parts.length = 0; },
      close: async () => { // the helper needs the total size up front, so the bytes are sent on close: one message when small, else a staged write
        const data = new Uint8Array(parts.reduce((n, p) => n + p.length, 0)); let at = 0; for (const p of parts) { data.set(p, at); at += p.length; }
        const hash = await digest(data);
        if (data.length <= ONE_MESSAGE && !withoutWrite.has(this.host)) {
          try { await this.call('write', { path: this.rel, data: b64(data), before, hash }); this.lazy = false; return; }
          catch (error) { if (!unknown(error)) throw error; withoutWrite.add(this.host); }
        }
        const { token } = await this.call('write_begin', { path: this.rel, size: data.length });
        try {
          for (let offset = 0; offset < data.length; offset += CHUNK) await call(this.host, 'write_chunk', { token, offset, data: b64(data.subarray(offset, offset + CHUNK)) }, this.rel);
          await call(this.host, 'write_commit', { token, before, hash }, this.rel);
        } catch (error) { await this.host.folder('write_abort', { token }).catch(() => {}); throw error; }
        this.lazy = false;
      },
    };
  }
}
export class NativeDirectory extends Entry {
  kind = 'directory';
  /** Absolute path of the chosen folder (roots only); lets `?open=` requests find this project. */
  path;
  async queryPermission() {
    try { const found = await call(this.host, 'check', { root: this.root }); if (found.granted) { this.path = found.path ?? this.path; return 'granted'; } } catch { /* helper missing: access ended */ }
    return 'denied';
  }
  requestPermission() { return this.queryPermission(); } // the helper cannot prompt again; the user picks the folder anew
  async getDirectoryHandle(name, { create = false } = {}) {
    const rel = sub(this.rel, name);
    if (create) await this.call('mkdir', { path: rel });
    else if ((await this.call('stat', { path: rel })).kind !== 'directory') throw new DOMException(`${name} is not a folder`, 'TypeMismatchError');
    return new NativeDirectory(this.host, this.root, rel, name);
  }
  async getFileHandle(name, { create = false } = {}) {
    const rel = sub(this.rel, name), handle = new NativeFile(this.host, this.root, rel, name);
    try { if ((await this.call('stat', { path: rel })).kind !== 'file') throw new DOMException(`${name} is not a file`, 'TypeMismatchError'); }
    catch (error) { if (!create || error.name !== 'NotFoundError') throw error; handle.lazy = true; }
    return handle;
  }
  /**
   * Every project file below this folder from one helper reply (what scan() would find by walking), as [{path, file, sha256}]; files the reply
   * holds without bytes are read as usual. null: an older helper without folder_snapshot, or a listing too big for one reply: walk instead.
   */
  async snapshot() {
    let reply;
    try { reply = await this.call('snapshot', { dir: this.rel }); } catch (error) { if (unknown(error) || /Listing too large/.test(error.message)) return null; throw error; }
    const found = [];
    for (const f of reply.files) {
      const name = f.path.slice(f.path.lastIndexOf('/') + 1), at = sub(this.rel, f.path);
      const file = typeof f.data === 'string' ? new File([Uint8Array.from(atob(f.data), c => c.charCodeAt(0))], name, { lastModified: f.mtime_ms })
        : await new NativeFile(this.host, this.root, at, name).getFile();
      found.push({ path: f.path, file, sha256: f.sha256 });
    }
    return found;
  }
  async *entries() {
    for (const e of (await this.call('list', { dir: this.rel })).entries) {
      const rel = sub(this.rel, e.name);
      yield [e.name, e.kind === 'directory' ? new NativeDirectory(this.host, this.root, rel, e.name) : new NativeFile(this.host, this.root, rel, e.name)];
    }
  }
  async removeEntry(name) {
    const rel = sub(this.rel, name), before = (await new NativeFile(this.host, this.root, rel, name).state()).hash;
    await this.call('remove', { path: rel, before });
  }
}
export function nativeRoot(host, root, name, path) { const dir = new NativeDirectory(host, root, '', name); dir.path = path; return dir; }
/** The helper's own folder dialog. null: no usable helper, so the caller falls back to Chrome's picker. */
export async function pickNative(host) {
  try { const picked = await host.folder('choose'); return nativeRoot(host, picked.root, picked.name, picked.path); }
  catch (error) {
    if (/cancel/i.test(error.message) && !error.lost) throw new DOMException(error.message, 'AbortError');
    if (error.lost || !error.kind) return null; // not installed, stopped, or an older helper without folders
    throw error;
  }
}
/** IndexedDB cannot hold the adapter: a helper folder is stored as {native: token, name, path}. */
export const stored = link => link.dir instanceof NativeDirectory ? { ...link, dir: { native: link.dir.root, name: link.dir.name, path: link.dir.path } } : link;
export const revive = (host, link) => { if (link?.dir?.native) link.dir = nativeRoot(host, link.dir.native, link.dir.name, link.dir.path); return link; };
