// SPDX-License-Identifier: AGPL-3.0-only
import test from 'node:test';
import assert from 'node:assert/strict';
import { parts, digest, bytesOf, write, applyChanges, scan, stampsFor, pickMain } from '../runtime/chrome-extension/local-disk-core.mjs';
import { configureSettings, jsonView } from '../runtime/chrome-extension/desktop/settings.mjs';
import { NativeDirectory, pickNative } from '../runtime/chrome-extension/native-folder.mjs';
import { texHost } from '../runtime/chrome-extension/lan-compile.mjs';
import { mkdtemp, mkdir, writeFile, readFile, readdir, rm, lstat, stat, unlink, open as openFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join, basename, dirname, sep } from 'node:path';
import { createHash, randomBytes } from 'node:crypto';

const encode = text => new TextEncoder().encode(text);
const missing = () => Object.assign(Error('Missing'), { name: 'NotFoundError' });
// fold: case-insensitive folder like default macOS volumes; state: failure switches shared by the whole tree.
function directory(fold = false, state = {}) {
  const entries = new Map(), key = name => fold ? name.toLowerCase() : name;
  return {
    entries,
    async queryPermission() { return 'granted'; }, // like every Chrome folder handle, subfolders included (a test may override it)
    async getDirectoryHandle(name, { create = false } = {}) {
      if (!entries.has(key(name)) && create) entries.set(key(name), directory(fold, state));
      const found = entries.get(key(name)); if (!found?.getDirectoryHandle) throw missing(); return found;
    },
    async getFileHandle(name, { create = false } = {}) {
      if (!entries.has(key(name)) && create) {
        const handle = {
          bytes: new Uint8Array(), duringWrite: null,
          async getFile() { return new File([this.bytes], name); },
          async isSameEntry(other) { return other === handle; },
          async createWritable() {
            if (state.deny?.has(name)) throw Object.assign(Error('denied'), { name: 'NotAllowedError' });
            let pending;
            return { write: async bytes => { pending = new Uint8Array(bytes); handle.duringWrite?.(); },
              close: async () => { handle.bytes = pending; }, abort: async () => { pending = null; } };
          },
        };
        entries.set(key(name), handle);
      }
      const found = entries.get(key(name)); if (!found?.getFile) throw missing(); return found;
    },
    async removeEntry(name) {
      if (state.failRemove) throw Object.assign(Error('remove failed'), { name: 'NotAllowedError' });
      if (!entries.delete(key(name))) throw missing();
    },
  };
}
async function fixture(text = 'before', fold = false, state = {}) {
  const root = directory(fold, state), file = await root.getFileHandle('main.tex', { create: true }); file.bytes = encode(text);
  return { root, file, state, stamps: { 'main.tex': { hash: await digest(file.bytes) } } };
}

test('disk paths stay under the selected folder and preserve normal Unicode names', () => {
  for (const path of ['../main.tex', '/main.tex', 'a//b.tex', 'a/../b.tex', '.env', 'a\\b.tex', 'a\0b.tex']) assert.throws(() => parts(path));
  assert.deepEqual(parts('chapters/İlk bölüm.tex'), ['chapters','İlk bölüm.tex']);
});
test('source encoding preserves an existing UTF-8 BOM and CRLF', () => {
  assert.deepEqual([...bytesOf({ content: 'a\nb\n' }, { bom: true, crlf: true })], [239,187,191,97,13,10,98,13,10]);
});
test('source save writes and verifies the original file, and rejects outside changes', async () => {
  const { root, file, stamps } = await fixture();
  await write(root, { path:'main.tex', content:'after' }, stamps);
  assert.equal(await (await file.getFile()).text(), 'after');
  file.bytes = encode('outside');
  await assert.rejects(write(root, { path:'main.tex', content:'browser' }, stamps), /changed outside Chrome/);
  assert.equal(await (await file.getFile()).text(), 'outside');
});
test('an external edit during a staged write aborts before replacement', async () => {
  const { root, file, stamps } = await fixture();
  file.duringWrite = () => { file.bytes = encode('outside during save'); };
  await assert.rejects(write(root, { path:'main.tex', content:'browser' }, stamps), /changed outside Chrome/);
  assert.equal(await (await file.getFile()).text(), 'outside during save');
});
test('a conflicting rename destination cannot remove or change its original source', async () => {
  const { root, file, stamps } = await fixture();
  const other = await root.getFileHandle('taken.tex', { create:true }); other.bytes = encode('someone else');
  await assert.rejects(applyChanges(root, stamps, [{ path:'main.tex', content:'before' }], [{ path:'taken.tex', content:'before' }]), /changed outside Chrome/);
  assert.equal(await (await file.getFile()).text(), 'before');
  assert.equal(await (await other.getFile()).text(), 'someone else');
});
test('rename copies and verifies a new path before removing the old one', async () => {
  const { root, stamps } = await fixture();
  await applyChanges(root, stamps, [{ path:'main.tex', content:'before' }], [{ path:'chapter.tex', content:'before' }]);
  await assert.rejects(root.getFileHandle('main.tex'));
  assert.equal(await (await (await root.getFileHandle('chapter.tex')).getFile()).text(), 'before');
});
test('a case-only rename on a case-insensitive folder never removes the only copy', async () => {
  const { root, stamps } = await fixture('before', true);
  await applyChanges(root, stamps, [{ path:'main.tex', content:'before' }], [{ path:'Main.tex', content:'before' }]);
  assert.equal(await (await (await root.getFileHandle('Main.tex')).getFile()).text(), 'before');
});
test('a rename keeps the original BOM and CRLF endings', async () => {
  const { root, file, stamps } = await fixture();
  file.bytes = bytesOf({ content:'a\nb\n' }, { bom:true, crlf:true }); Object.assign(stamps['main.tex'], { hash: await digest(file.bytes), bom:true, crlf:true });
  const text = 'a\r\nb\r\n', held = file.bytes;
  await applyChanges(root, stamps, [{ path:'main.tex', doc:'d', content:text }], [{ path:'ch.tex', doc:'d', content:text }]);
  assert.equal(await digest(await (await (await root.getFileHandle('ch.tex')).getFile()).arrayBuffer()), await digest(held));
});
test('a new file that fails to save does not block its retry or removal', async () => {
  const { root, stamps, state } = await fixture('before', false, { deny: new Set(['new.tex']) });
  await assert.rejects(write(root, { path:'new.tex', content:'x' }, stamps), /denied/);
  await assert.rejects(write(root, { path:'new.tex', content:'x' }, stamps), /denied/);
  state.deny.clear();
  await write(root, { path:'new.tex', content:'x' }, stamps);
  assert.equal(await (await (await root.getFileHandle('new.tex')).getFile()).text(), 'x');
});
test('an abandoned empty file left by a failed save can be removed', async () => {
  const { root, stamps, state } = await fixture('before', false, { deny: new Set(['new.tex']) });
  await assert.rejects(applyChanges(root, stamps, [], [{ path:'new.tex', content:'x' }]), /denied/);
  await applyChanges(root, stamps, [{ path:'new.tex', content:'x' }], []);
  await assert.rejects(root.getFileHandle('new.tex'));
});
test('a retry after a failed structural change finishes the disk copy without duplicates', async () => {
  const { root, stamps, state } = await fixture('before', false, { deny: new Set(['b.tex']) });
  const a = { path:'a.tex', content:'A' }, b = { path:'b.tex', content:'B' }, main = { path:'main.tex', content:'before' };
  await assert.rejects(applyChanges(root, stamps, [main], [main, a, b], true), /denied/);
  state.deny.clear();
  await applyChanges(root, stamps, [main, a, b], [main, a, b], true);
  assert.equal(await (await (await root.getFileHandle('b.tex')).getFile()).text(), 'B');
});
test('a rename whose old-name removal failed is finished by the next structural change', async () => {
  const { root, stamps, state } = await fixture('before', false, { failRemove: true });
  const old = { path:'main.tex', content:'before' }, moved = { path:'chapter.tex', content:'before' };
  await assert.rejects(applyChanges(root, stamps, [old], [moved], true), /remove failed/);
  await root.getFileHandle('main.tex'); // the original is still there
  state.failRemove = false;
  await applyChanges(root, stamps, [moved], [moved], true);
  await assert.rejects(root.getFileHandle('main.tex'));
  assert.equal(await (await (await root.getFileHandle('chapter.tex')).getFile()).text(), 'before');
});
test('a file changed outside is never deleted by a retried removal', async () => {
  const { root, file, stamps, state } = await fixture('before', false, { failRemove: true });
  const old = { path:'main.tex', content:'before' }, moved = { path:'chapter.tex', content:'before' };
  await assert.rejects(applyChanges(root, stamps, [old], [moved], true), /remove failed/);
  state.failRemove = false; file.bytes = encode('outside edit');
  await applyChanges(root, stamps, [moved], [moved], true);
  assert.equal(await (await file.getFile()).text(), 'outside edit');
});

// local-disk.mjs needs IndexedDB and Web Locks: minimal fakes, with the link record cloned like a real store would.
const records = new Map(), held = new Set(), queues = new Map();
const later = fn => { const r = {}; setTimeout(() => { r.result = fn(); r.onsuccess?.(); setTimeout(() => r.tx?.oncomplete?.()); }); return r; };
// A real store cannot clone the helper adapter: it must be saved as its plain record.
const copy = link => { if (link?.dir instanceof NativeDirectory) throw Error('DataCloneError'); return link && { ...link, stamps: structuredClone(link.stamps) }; };
globalThis.indexedDB = { open: () => later(() => ({ createObjectStore() {}, transaction: () => { const tx = {}, wrap = fn => { const r = later(fn); r.tx = tx; return r; };
  tx.objectStore = () => ({ getAll: () => wrap(() => [...records.values()].map(copy)), get: id => wrap(() => copy(records.get(id))),
    put: link => wrap(() => records.set(link.id, copy(link))), delete: id => wrap(() => records.delete(id)) }); return tx; } })) };
Object.defineProperty(globalThis, 'navigator', { configurable: true, value: { locks: { request: async (name, work) => {
  const turn = (queues.get(name) || Promise.resolve()).then(async () => { held.add(name); try { return await work(); } finally { held.delete(name); } });
  queues.set(name, turn.catch(() => {})); return turn; }, query: async () => ({ held: [...held].map(name => ({ name })) }) } } });
const { connect } = await import('../runtime/chrome-extension/local-disk.mjs');
async function linked(state, files) {
  const { root, stamps } = await fixture('m', false, state); let current = files;
  records.set('p', { id: 'p', dir: root, stamps: structuredClone(stamps) });
  root.queryPermission = async () => 'granted';
  const calls = [], api = { read: async () => ({ project: { id: 'p', folders: [] }, files: current }),
    change: async () => { current = [...current, { path:'a.tex', content:'A' }, { path:'b.tex', content:'B' }]; },
    save: async (file, text) => ({ ...file, content: text }), remove: async id => { calls.push(held.has('latex-local-disk:' + id)); } };
  await connect(api); return { root, api: globalThis.overleafLocalProjects, calls };
}
test('stamps of files already on disk survive a later file failing, so edits do not look like outside changes', async () => {
  const { root, api } = await linked({ deny: new Set(['b.tex']) }, [{ path:'main.tex', content:'m' }]);
  await assert.rejects(api.change({ id:'p' }, [], {}), /denied/);
  assert.equal(records.get('p').stamps['a.tex'].hash, await digest(encode('A')));
  await api.save({ workspace:'p', path:'a.tex', content:'A' }, 'A2');
  assert.equal(await (await (await root.getFileHandle('a.tex')).getFile()).text(), 'A2');
});
test('removing a linked project waits for its in-flight save', async () => {
  const { api, calls } = await linked({}, [{ path:'main.tex', content:'m' }]);
  await api.remove('p'); assert.deepEqual(calls, [true]);
});

test('VS Code uses the installed launcher without changing unrelated JSONC settings or comments', () => {
  const input = '{\r\n // Keep this 😀 comment and URL punctuation\r\n "unrelated": "https://example.test/a,}",\r\n "latex-workshop.latex.tools": [ /* keep */ {"name":"latexmk","command":"latexmk"}, ],\r\n "latex-workshop.latex.recipes": [{"name":"original","tools":["latexmk"]}],\r\n "[latex]": {"editor.wordWrap":"on"},\r\n}';
  const result = configureSettings(input, '/Applications/LaTeX Local.app'), data = JSON.parse(jsonView(result));
  assert.equal(data.unrelated, 'https://example.test/a,}');
  assert.deepEqual(data['[latex]'], { 'editor.wordWrap':'on' });
  assert.match(result, /Keep this 😀 comment/); assert.match(result, /\/\* keep \*\//);
  assert.equal(data['latex-workshop.latex.recipes'][0].name, 'Open in LaTeX Local');
  assert.equal(data['latex-workshop.latex.recipes'][1].name, 'original');
  assert.equal(data['latex-workshop.latex.autoBuild.run'], 'never');
  assert.equal(configureSettings(result, '/Applications/LaTeX Local.app'), result);
});

// ---- Helper-backed folders: a fake native helper (the folder_* protocol of native/src/folders.rs) over a temp directory ----
const sha = bytes => createHash('sha256').update(bytes).digest('hex');
const fault = (kind, message) => Object.assign(Error(message), { kind });
// The fake macOS helper shares one POSIX wire namespace, distinct from the host filesystem on every test runner.
const wirePath = path => '/Volumes/Fixture/' + path.split(sep).filter(Boolean).join('/');
const helperState = { grants: new Map(), staged: new Map(), picks: [], lost: false, beforeCommit: null, frames: [], calls: [], inlineMax: 262144, lieHash: null };
async function absent(path) { try { await lstat(path); return false; } catch { return true; } }
const ops = {
  async choose() { // one grant per folder
    const next = helperState.picks.shift(); if (!next) throw fault('io', 'Folder selection canceled');
    const root = [...helperState.grants].find(([, path]) => path === next)?.[0] ?? randomBytes(8).toString('hex'); helperState.grants.set(root, next); return { root, name: basename(next), path: wirePath(next) };
  },
  async check({ root }) { const path = helperState.grants.get(root); return { granted: !!path && !await absent(path), name: path && basename(path), path: path && wirePath(path) }; },
  async list({ root, dir }) {
    const base = resolve(root, dir, true), out = [];
    for (const e of await readdir(base, { withFileTypes: true })) {
      if (!e.isFile() && !e.isDirectory()) continue; // symlinks and special files are omitted
      const info = await stat(join(base, e.name)); out.push({ name: e.name, kind: e.isDirectory() ? 'directory' : 'file', size: info.size, mtime_ms: info.mtimeMs });
    }
    return { entries: out };
  },
  async stat({ root, path }) {
    try { const info = await lstat(resolve(root, path)); return { kind: info.isDirectory() ? 'directory' : 'file', size: info.size, mtime_ms: info.mtimeMs, id: `${info.dev}:${info.ino}` }; }
    catch (error) { throw error.code === 'ENOENT' ? fault('not_found', 'Not found') : error; }
  },
  async read({ root, path, offset, length }) {
    if (length > 262144) throw fault('invalid', 'chunk too large');
    const handle = await openFile(resolve(root, path)).catch(error => { throw error.code === 'ENOENT' ? fault('not_found', 'Not found') : error; }); try { // like the helper's entry()
      const { size, mtimeMs } = await handle.stat(), buffer = Buffer.alloc(Math.min(length, Math.max(0, size - offset))); await handle.read(buffer, 0, buffer.length, offset);
      return { data: buffer.toString('base64'), size, eof: offset + buffer.length >= size, ...(helperState.oldRead ? {} : { mtime_ms: mtimeMs }) }; // oldRead: a helper from before reads carried the time
    } finally { await handle.close(); }
  },
  async make({ root, name }) { const at = join(helperState.grants.get(root), name); await mkdir(at); const token = randomBytes(8).toString('hex'); helperState.grants.set(token, at); return { root: token, name, path: wirePath(at) }; }, // folder_make: the project's own folder inside the chosen one
  async mkdir({ root, path }) { const at = resolve(root, path), fresh = await absent(at); await mkdir(at, { recursive: true }); return { created: fresh }; },
  async write_begin({ root, path, size }) {
    const target = resolve(root, path), token = randomBytes(8).toString('hex');
    if (await absent(dirname(target))) throw fault('not_found', 'Parent folder is missing');
    helperState.staged.set(token, { target, temp: join(dirname(target), `.latex-local-${token}.tmp`), size, chunks: [], received: 0 }); return { token };
  },
  async write_chunk({ token, offset, data }) {
    const w = helperState.staged.get(token), bytes = Buffer.from(data, 'base64');
    if (!w || offset !== w.received || w.received + bytes.length > w.size || bytes.length > 262144) throw fault('invalid', 'bad chunk');
    w.chunks.push(bytes); w.received += bytes.length; return { saved: true };
  },
  async write_commit({ token, before, hash }) {
    const w = helperState.staged.get(token); helperState.staged.delete(token);
    const data = Buffer.concat(w.chunks); if (data.length !== w.size || sha(data) !== hash) throw fault('invalid', 'staged bytes do not match');
    await writeFile(w.temp, data); await helperState.beforeCommit?.(w.target);
    const now = await absent(w.target) ? null : await readFile(w.target), current = now && now.length ? sha(now) : null;
    if (before === null ? current !== null : current !== before) { await unlink(w.temp); throw fault('conflict', 'changed'); }
    const { rename } = await import('node:fs/promises'); await rename(w.temp, w.target); return { hash };
  },
  async write_abort({ token }) { helperState.staged.delete(token); return { aborted: true }; },
  // folder_snapshot: every project file in one reply; files up to helperState.inlineMax carry their bytes (the real helper fills a byte budget instead)
  async snapshot({ root, dir }) {
    const files = [], walk = async (at, prefix) => {
      for (const e of await readdir(at, { withFileTypes: true })) {
        if (e.name.startsWith('.') || e.name === 'node_modules') continue;
        if (e.isDirectory()) { await walk(join(at, e.name), prefix + e.name + '/'); continue; }
        if (!e.isFile() || !/\.(tex|png|bib)$/i.test(e.name)) continue;
        const bytes = await readFile(join(at, e.name)), info = await stat(join(at, e.name));
        files.push({ path: prefix + e.name, size: bytes.length, mtime_ms: info.mtimeMs, sha256: helperState.lieHash ?? sha(bytes), ...(bytes.length <= helperState.inlineMax ? { data: bytes.toString('base64') } : {}) });
      }
    };
    await walk(resolve(root, dir, true), ''); return { files };
  },
  // folder_write: the staged write's commit rules in one message
  async write({ root, path, data, before, hash }) {
    const target = resolve(root, path), bytes = Buffer.from(data, 'base64');
    if (await absent(dirname(target))) throw fault('not_found', 'Parent folder is missing');
    if (sha(bytes) !== hash) throw fault('invalid', 'bytes do not match');
    await helperState.beforeCommit?.(target);
    const now = await absent(target) ? null : await readFile(target), current = now && now.length ? sha(now) : null;
    if (before === null ? current !== null : current !== before) throw fault('conflict', 'changed');
    await writeFile(target, bytes); return { hash };
  },
  async remove({ root, path, before }) {
    const target = resolve(root, path); if (sha(await readFile(target)) !== before) throw fault('conflict', 'changed');
    await unlink(target); return { removed: true };
  },
};
function resolve(root, path, dirOk = false) {
  const base = helperState.grants.get(root); if (!base) throw fault('denied', 'Unknown folder grant');
  const names = path === '' ? [] : path.split('/');
  if (!dirOk && !names.length || names.some(n => !n || n.startsWith('.') || /[\\\0]/.test(n))) throw fault('invalid', 'Invalid project path');
  return join(base, ...names);
}
globalThis.chrome = { runtime: { connectNative: () => {
  const listeners = [], gone = [];
  return { onMessage: { addListener: f => listeners.push(f) }, onDisconnect: { addListener: f => gone.push(f) }, disconnect() {},
    postMessage(m) { setImmediate(async () => {
      if (helperState.lost) return gone.forEach(f => f());
      helperState.calls.push(m.op.slice(7)); let reply; try { reply = { id: m.id, result: await ops[m.op.slice(7)](m) }; } catch (error) { reply = { id: m.id, error: error.message, kind: error.kind }; }
      helperState.frames.push(JSON.stringify(reply).length); listeners.forEach(f => f(reply));
    }); } };
} } };
const tex = texHost();
async function picked(t) {
  const base = await mkdtemp(join(tmpdir(), 'll-folder-')); t.after(() => rm(base, { recursive: true, force: true }));
  helperState.picks.push(base); const dir = await pickNative(tex);
  return { base, dir, stamps: {} };
}
const textOf = async handle => (await handle.getFile()).text();

test('helper folder: create, edit, rename and remove files with the same safety as a Chrome handle', async t => {
  const { base, dir, stamps } = await picked(t);
  assert.ok(dir instanceof NativeDirectory); assert.equal(dir.path, wirePath(base)); assert.equal(await dir.queryPermission({ mode: 'readwrite' }), 'granted'); assert.equal(dir.path, wirePath(base));
  const big = new Uint8Array(600000).map((_, i) => i * 7 % 256);
  const a = { path: 'main.tex', content: 'one' }, b = { path: 'sections/part.tex', content: 'İlk' }, image = { path: 'figs/big.png', data: Buffer.from(big).toString('base64') };
  await applyChanges(dir, stamps, [], [a, b, image]);
  assert.equal(await readFile(join(base, 'sections/part.tex'), 'utf8'), 'İlk');
  assert.deepEqual(new Uint8Array(await readFile(join(base, 'figs/big.png'))), big); // several 256 KiB chunks
  assert.deepEqual((await readdir(base, { recursive: true })).filter(n => n.endsWith('.tmp')), []);
  await applyChanges(dir, stamps, [a], [{ ...a, content: 'two' }]);
  assert.equal(await readFile(join(base, 'main.tex'), 'utf8'), 'two');
  await applyChanges(dir, stamps, [b], [{ path: 'sections/renamed.tex', content: 'İlk' }]);
  assert.equal(await absent(join(base, 'sections/part.tex')), true);
  assert.equal(await readFile(join(base, 'sections/renamed.tex'), 'utf8'), 'İlk');
  const scanned = await scan(dir); assert.deepEqual(scanned.files.map(f => f.name).sort(), ['figs/big.png', 'main.tex', 'sections/renamed.tex']);
  assert.equal(await scanned.files.find(f => f.name === 'main.tex').text(), 'two');
  assert.ok(Math.max(...helperState.frames) < 1048576);
});
test('helper folder: outside changes are conflicts, never overwritten or deleted', async t => {
  const { base, dir, stamps } = await picked(t), file = { path: 'main.tex', content: 'one' };
  await applyChanges(dir, stamps, [], [file]);
  await writeFile(join(base, 'main.tex'), 'outside');
  await assert.rejects(applyChanges(dir, stamps, [file], [{ ...file, content: 'browser' }]), { name: 'ConflictError', message: /changed outside Chrome/ });
  await assert.rejects(applyChanges(dir, stamps, [file], [], true), { name: 'ConflictError' });
  assert.equal(await readFile(join(base, 'main.tex'), 'utf8'), 'outside');
  // A change that lands after the adapter's checks is caught by the helper at commit time; the staged file is removed.
  await writeFile(join(base, 'main.tex'), 'one'); stamps['main.tex'] = { hash: await digest(encode('one')) };
  helperState.beforeCommit = async target => { await writeFile(target, 'raced'); }; t.after(() => { helperState.beforeCommit = null; });
  await assert.rejects(applyChanges(dir, stamps, [file], [{ ...file, content: 'browser' }]), { name: 'ConflictError' });
  assert.equal(await readFile(join(base, 'main.tex'), 'utf8'), 'raced');
  assert.deepEqual((await readdir(base)).filter(n => n.endsWith('.tmp')), []);
});
test('helper folder: a missing file or folder is a NotFoundError and an empty leftover file can be filled', async t => {
  const { base, dir } = await picked(t);
  await assert.rejects(dir.getFileHandle('nope.tex'), { name: 'NotFoundError' });
  await assert.rejects(dir.getDirectoryHandle('nope'), { name: 'NotFoundError' });
  await writeFile(join(base, 'empty.tex'), '');
  const stamps = {}; await applyChanges(dir, stamps, [], [{ path: 'empty.tex', content: 'filled' }]);
  assert.equal(await readFile(join(base, 'empty.tex'), 'utf8'), 'filled');
  const handle = await dir.getFileHandle('new.tex', { create: true }); // created by its first write, not before
  assert.equal(await absent(join(base, 'new.tex')), true); assert.equal((await handle.getFile()).size, 0);
  assert.equal(await dir.isSameEntry(await dir.getDirectoryHandle('sub', { create: true })), false);
  assert.equal(await handle.isSameEntry(await dir.getFileHandle('empty.tex')), false);
  assert.equal(await (await dir.getFileHandle('empty.tex')).isSameEntry(await dir.getFileHandle('empty.tex')), true);
});
test('helper folder: picker cancel is silent, a missing helper falls back, other helper refusals are shown', async () => {
  await assert.rejects(pickNative(tex), { name: 'AbortError', message: 'Folder selection canceled' });
  helperState.lost = true; try { assert.equal(await pickNative(tex), null); } finally { helperState.lost = false; }
  assert.equal(await pickNative({ folder: async () => { throw Error('Unknown operation'); } }), null); // older helper without folders
  await assert.rejects(pickNative({ folder: async () => { throw fault('denied', 'This folder is not allowed'); } }), /not allowed/);
  assert.equal(await dirPermission(), 'denied'); // lost helper: access has ended, not an exception
  async function dirPermission() { helperState.lost = true; try { return await new NativeDirectory(tex, 'gone', '', 'x').queryPermission(); } finally { helperState.lost = false; } }
});
test('helper folders are linked, saved and rehydrated from IndexedDB; Chrome handles still work when the helper is lost', async t => {
  const { base, dir } = await picked(t); helperState.picks.push(base);
  let current = [];
  const api = { local: async (native, name, resources) => { current = resources; return 'n1'; }, read: async () => ({ project: { id: 'n1', folders: [] }, files: current }),
    save: async (file, text) => ({ ...file, content: text }), remove: async () => {}, add: async () => {}, change: async () => {} };
  await connect(api);
  const disk = globalThis.overleafLocalDisk;
  await disk.create('disk', false, 'proj', [{ path: 'main.tex', content: 'hello' }], 'main.tex', 'pdflatex', []);
  const record = records.get('n1');
  assert.equal(record.root, wirePath(join(base, 'proj')), 'a new project gets its own folder inside the chosen one'); assert.equal(record.dir.native.length, 16); assert.equal(record.dir instanceof NativeDirectory, false);
  assert.equal(await readFile(join(base, 'proj', 'main.tex'), 'utf8'), 'hello');
  const saved = await globalThis.overleafLocalProjects.save({ workspace: 'n1', path: 'main.tex', content: 'hello' }, 'edited');
  assert.equal(saved.content, 'edited'); assert.equal(await readFile(join(base, 'proj', 'main.tex'), 'utf8'), 'edited');
  // No helper: Chrome's own picker is used exactly as before.
  const chrome = directory(); chrome.queryPermission = async () => 'granted'; let asked = 0;
  globalThis.showDirectoryPicker = async () => { asked++; return chrome; };
  helperState.lost = true; t.after(() => { helperState.lost = false; delete globalThis.showDirectoryPicker; });
  await disk.create('disk', false, 'proj2', [{ path: 'main.tex', content: 'chrome' }], 'main.tex', 'pdflatex', []);
  assert.equal(asked, 1); assert.equal(await textOf(await (await chrome.getDirectoryHandle('proj2')).getFileHandle('main.tex')), 'chrome', 'Chrome\'s picker: the same own folder');
  await assert.rejects(disk.create('disk', false, 'proj2', [{ path: 'main.tex', content: 'again' }], 'main.tex', 'pdflatex', []), /“proj2” already exists/, 'a taken folder name is refused, not renamed');
  await assert.rejects(chrome.getDirectoryHandle('proj2 2'), { name: 'NotFoundError' });
});

test('pickMain: main.tex, else the shallowest .tex that starts a document, else the first .tex', () => {
  const tex = (path, content = '') => ({ path, content });
  assert.equal(pickMain([tex('a.tex'), tex('main.tex')]), 'main.tex');
  assert.equal(pickMain([tex('ch/one.tex', '\\section{x}'), tex('deep/x/paper.tex', '\\documentclass{article}\\begin{document}'), tex('paper.tex', '\\documentclass{article}\n\\begin {document}')]), 'paper.tex');
  assert.equal(pickMain([tex('b.tex', '% \\documentclass{article}\\begin{document}'), tex('d/c.tex', '\\documentclass{article}\\begin{document}')]), 'd/c.tex'); // a commented-out \\documentclass does not count
  assert.equal(pickMain([{ path: 'fig.png', data: new Uint8Array() }]), undefined);
});

test('a GitHub project opened as a temporary Mac copy is linked without reading it back, and deleted only once GitHub has every edit and no tab has it open', async t => {
  const base = await mkdtemp(join(tmpdir(), 'll-temp-')); t.after(() => rm(base, { recursive: true, force: true }));
  await writeFile(join(base, 'main.tex'), 'hello'); helperState.grants.set('t1', base);
  const removed = [], meta = new Map(); let current = [{ workspace: 'p1', path: 'main.tex', content: 'hello' }];
  ops.temp_remove = async ({ root }) => { await rm(helperState.grants.get(root), { recursive: true }); helperState.grants.delete(root); return { removed: true }; };
  ops.status = async () => ({ projects: [{ project: 'p1', state: 'bound', digest: 'd2' }] });
  t.after(() => { delete ops.temp_remove; delete ops.status; });
  const api = { read: async () => ({ project: { id: 'p1', folders: [] }, files: current }), save: async (file, text) => ({ ...file, content: text }),
    getMeta: async id => meta.get(id) ?? null, remove: async id => { removed.push(id); } };
  await connect(api); const disk = globalThis.overleafLocalDisk;
  await disk.linkTemp('p1', { root: 't1', name: 'p1', path: wirePath(base) }, [{ path: 'main.tex', content: 'hello' }], new Map([['main.tex', new Blob([encode('hello')])]]));
  assert.equal(records.get('p1').temp, true); assert.equal(records.get('p1').stamps['main.tex'].hash, await digest(encode('hello')));
  await globalThis.overleafLocalProjects.save(current[0], 'edited'); assert.equal(await readFile(join(base, 'main.tex'), 'utf8'), 'edited', 'edits reach the Mac folder');
  meta.set('p1', { since: 5, saved: { digest: 'd1' } }); assert.deepEqual(await disk.sweep(), [], 'unsaved edits: kept');
  meta.set('p1', { since: null, saved: { digest: 'd1' } }); assert.deepEqual(await disk.sweep(), [], 'GitHub has another version: kept');
  meta.set('p1', { since: null, saved: { digest: 'd2' } }); held.add('latex-local-open:p1');
  assert.deepEqual(await disk.sweep(), [], 'open in a tab: kept'); held.delete('latex-local-open:p1');
  assert.deepEqual(await disk.sweep(), ['p1']); assert.deepEqual(removed, ['p1']); assert.equal(records.has('p1'), false);
  assert.equal(await lstat(base).then(() => true, () => false), false, 'the temporary folder is gone');
});

test('a new project saved to GitHub needs no second screen: the repository takes its name (a taken name is an error), then it is linked to a temporary Mac copy', async t => {
  const base = await mkdtemp(join(tmpdir(), 'll-new-gh-')); t.after(() => rm(base, { recursive: true, force: true }));
  const calls = [], taken = new Set(['My-Thesis']); let connected = false, journal = null;
  Object.assign(ops, {
    status: async () => ({ configured: true, connected }),
    provision: async ({ project, name }) => { calls.push(['provision', name]); if (journal && journal !== name) throw fault('invalid', 'already being created as ' + journal);
      if (taken.has(name)) { journal = name; throw fault('invalid', `A repository named ${name} already exists`); } return { state: 'bound', name }; },
    unlink: async () => { calls.push(['unlink']); journal = null; return { unlinked: true }; },
    temp: async ({ project }) => { helperState.grants.set('tg', base); return { root: 'tg', name: project, path: wirePath(base) }; },
  });
  t.after(() => { for (const op of ['status', 'provision', 'unlink', 'temp']) delete ops[op]; });
  let current = [], removed = [];
  const api = { local: async (native, name, resources) => { current = resources.map(r => ({ ...r, workspace: 'g1' })); return 'g1'; },
    read: async () => ({ project: { id: 'g1', main: 'main.tex', compiler: 'pdflatex', folders: [] }, files: current }), remove: async id => { removed.push(id); },
    save: async (file, text) => ({ ...file, content: text }) };
  await connect(api); const disk = globalThis.overleafLocalDisk, files = [{ path: 'main.tex', content: 'hi' }];
  await assert.rejects(disk.create('github', false, 'My Thesis', files, 'main.tex', 'pdflatex', []), /Connect to GitHub first/);
  connected = true;
  await assert.rejects(disk.create('github', false, 'My Thesis', files, 'main.tex', 'pdflatex', []), /“My-Thesis” already exists in your GitHub account/);
  assert.deepEqual([calls, removed], [[['provision', 'My-Thesis'], ['unlink']], ['g1']], 'nothing is left half made: the refused name is cleared and the draft removed');
  calls.length = 0; removed = [];
  assert.equal(await disk.create('github', false, 'My Thesis 2', files, 'main.tex', 'pdflatex', []), 'g1');
  assert.deepEqual(calls, [['provision', 'My-Thesis-2']]);
  assert.equal(records.get('g1').temp, true); assert.equal(await readFile(join(base, 'main.tex'), 'utf8'), 'hi', 'the files are in the temporary Mac folder');
  assert.deepEqual(removed, []);
});

test('helper folder: one snapshot reply gives the same files and stamps as walking, in a handful of round trips', async t => {
  const { base, dir } = await picked(t), big = Buffer.from(new Uint8Array(600000).map((_, i) => i * 11 % 256));
  await mkdir(join(base, 'sections')); await mkdir(join(base, 'figs')); await mkdir(join(base, 'node_modules')); await mkdir(join(base, '.git'));
  const tree = { 'main.tex': '\\documentclass{article}\r\n', 'sections/a.tex': 'İlk', 'sections/refs.bib': '@book{x}', 'figs/big.png': big, 'figs/s.png': Buffer.from([1, 2, 3]), '.hidden.tex': 'h', 'node_modules/x.tex': 'n', 'notes.md': 'md' };
  for (const [path, bytes] of Object.entries(tree)) await writeFile(join(base, path), bytes);
  for (let n = 0; n < 24; n++) await writeFile(join(base, `sections/c${n}.tex`), `chapter ${n}`);
  const walked = Object.create(dir, { snapshot: { value: undefined } }); // the same folder without the snapshot: the old walk
  const open = async root => { helperState.calls.length = 0; const scanned = await scan(root), calls = helperState.calls.length; return { scanned, calls }; };
  const old = await open(walked), fresh = await open(dir);
  const describe = async ({ scanned: { files } }) => Promise.all(files.map(async f => [f.name, f.lastModified, f.type, await digest(await f.arrayBuffer())]));
  assert.deepEqual(await describe(fresh), await describe(old)); assert.equal(fresh.scanned.files.length, 29);
  const resources = async ({ files }) => Promise.all(files.map(async f => ({ path: f.name, content: /\.(tex|bib)$/.test(f.name) ? await f.text() : undefined })));
  assert.deepEqual(await stampsFor(await resources(fresh.scanned), fresh.scanned.originals, fresh.scanned.hashes), await stampsFor(await resources(old.scanned), old.scanned.originals));
  assert.equal((await stampsFor([{ path: 'main.tex', content: 'x\r\n' }], fresh.scanned.originals, fresh.scanned.hashes))['main.tex'].crlf, true);
  // 29 files in 3 folders: the walk lists each folder and stats + reads each file (the 600 kB image takes 3 reads); the snapshot is one call, plus the image's stat + 3 reads
  assert.equal(old.calls, 34); // measured 13 Dec 2026: 3 listings, 1 read per small file (reads carry the time), 3 for the image; it was 63 with a stat per file
  assert.equal(fresh.calls, 1 + 3); // the snapshot, then 3 reads for the image (no stat: reads carry the time) assert.deepEqual(helperState.calls.slice(0, 1), ['snapshot']);
  helperState.inlineMax = 1e9; try { assert.equal((await open(dir)).calls, 1); } finally { helperState.inlineMax = 262144; }
  // a file that changes between the listing and the read is not stamped from bytes that differ from the helper's hash
  helperState.lieHash = 'f'.repeat(64);
  try { const lied = await scan(dir); await assert.rejects(stampsFor(await resources(lied), lied.originals, lied.hashes), /changed while the folder was being opened/); } finally { helperState.lieHash = null; }
  // an older helper has no folder_snapshot: the walk is used and nothing is lost
  const real = ops.snapshot; ops.snapshot = async () => { throw fault('invalid', 'Unknown folder operation'); };
  try { assert.deepEqual(await describe(await open(dir)), await describe(old)); } finally { ops.snapshot = real; }
  ops.snapshot = async () => { throw fault('invalid', 'Project exceeds 1,000 files or 64 MB; choose its own project folder'); };
  try { await assert.rejects(scan(dir), /Project exceeds 1,000 files/); } finally { ops.snapshot = real; } // a limit is shown, not walked around
});
test('helper folder: a small file is saved in one message, a large one staged, and an older helper still saves', async t => {
  const { base, dir, stamps } = await picked(t), file = { path: 'main.tex', content: 'one' }, calls = async work => { helperState.calls.length = 0; await work(); return [...helperState.calls]; };
  await applyChanges(dir, stamps, [], [file]); await applyChanges(dir, stamps, [file], [{ ...file, content: 'two' }]);
  assert.equal(await readFile(join(base, 'main.tex'), 'utf8'), 'two');
  const handle = await dir.getFileHandle('main.tex'), stream = await handle.createWritable(); await stream.write(encode('three'));
  assert.deepEqual(await calls(() => stream.close()), ['write'], 'one round trip for the write itself'); stamps['main.tex'] = { hash: await digest(encode('three')) };
  const before = (await calls(() => applyChanges(dir, stamps, [{ ...file, content: 'three' }], [{ ...file, content: 'four' }]))).length;
  assert.equal(before, 9); // measured 13 Dec 2026: the page's check and read-back reads (8, no stat now) plus the one write; 15 before reads carried the time, 17 with begin, chunk, commit
  assert.equal(await readFile(join(base, 'main.tex'), 'utf8'), 'four'); assert.ok(!helperState.calls.includes('write_begin'));
  // an outside edit is a conflict in the one-message path too, and the file stays
  await writeFile(join(base, 'main.tex'), 'outside');
  const late = await (await dir.getFileHandle('main.tex')).createWritable(); await late.write(encode('browser')); await writeFile(join(base, 'main.tex'), 'outside again');
  await assert.rejects(late.close(), { name: 'ConflictError' }); assert.equal(await readFile(join(base, 'main.tex'), 'utf8'), 'outside again');
  // a file over the one-message size is staged as before
  const big = new Uint8Array(600000).map((_, i) => i % 251), made = await dir.getFileHandle('big.png', { create: true }), bigStream = await made.createWritable(); await bigStream.write(big);
  assert.deepEqual([...new Set(await calls(() => bigStream.close()))], ['write_begin', 'write_chunk', 'write_commit']);
  assert.deepEqual(new Uint8Array(await readFile(join(base, 'big.png'))), big);
  // an older helper has no folder_write: the staged path saves the file, and later saves do not ask again
  const real = ops.write; ops.write = async () => { throw fault('invalid', 'Unknown folder operation'); };
  try {
    const old = await (await dir.getFileHandle('main.tex')).createWritable(); await old.write(encode('staged')); await old.close();
    assert.equal(await readFile(join(base, 'main.tex'), 'utf8'), 'staged');
    const again = await (await dir.getFileHandle('main.tex')).createWritable(); await again.write(encode('staged again'));
    assert.ok(!(await calls(() => again.close())).includes('write')); assert.equal(await readFile(join(base, 'main.tex'), 'utf8'), 'staged again');
  } finally { ops.write = real; }
  assert.deepEqual((await readdir(base)).filter(n => n.endsWith('.tmp')), []);
});

test('helper folder: an older helper whose reads carry no time still gives the same file, through one extra stat', async t => {
  const { base, dir } = await picked(t); await writeFile(join(base, 'a.tex'), 'same bytes');
  const read = async () => { helperState.calls.length = 0; const file = await (await dir.getFileHandle('a.tex')).getFile(); return { text: await file.text(), time: file.lastModified, calls: [...helperState.calls] }; };
  const fresh = await read(); helperState.oldRead = true; t.after(() => { helperState.oldRead = false; }); const old = await read();
  assert.deepEqual([fresh.text, old.text, fresh.time], ['same bytes', 'same bytes', old.time]);
  assert.deepEqual([old.calls.length, old.calls.at(-1)], [fresh.calls.length + 1, 'stat'], 'the older helper costs exactly one stat more');
});

// ---- Import works where the file is (13 Dec 2026): the page side of importNative, with the helper's place() played by a fake over a temp "home" ----
test('Import: a .tex in its own folder opens in place, a loose .tex or a ZIP gets a new folder beside it, the original is never touched, cancel and a missing helper are told apart', async t => {
  const home = await mkdtemp(join(tmpdir(), 'll-import-')); t.after(() => rm(home, { recursive: true, force: true }));
  const thesis = join(home, 'thesis'), downloads = join(home, 'Downloads');
  await mkdir(thesis); await mkdir(downloads);
  await writeFile(join(thesis, 'main.tex'), '\\documentclass{article}\\begin{document}Main\\end{document}'); await writeFile(join(thesis, 'chapter.tex'), 'Chapter');
  await writeFile(join(downloads, 'notes.tex'), 'Loose notes');
  const zipped = JSON.stringify([{ path: 'main.tex', content: '\\documentclass{article}\\begin{document}Zip\\end{document}' }, { path: 'sections/a.tex', content: 'A' }]);
  await writeFile(join(downloads, 'paper.zip'), zipped);
  // The Web Worker that reads a project: files in, resources out (the ZIP here is JSON; the real reader is zip-worker.mjs).
  globalThis.Worker = class { postMessage(files) { setImmediate(async () => this.onmessage({ data: files.length === 1 && /\.zip$/i.test(files[0].name)
    ? { resources: JSON.parse(await files[0].text()), folders: ['sections'] } : { resources: await Promise.all(files.map(async f => ({ path: f.name, content: await f.text() }))), folders: [] } })); } terminate() {} };
  // native/src/folders.rs place(): general folders (home, Downloads, Desktop, Documents) never become a project themselves.
  const chosen = [];
  ops.choose_file = async () => {
    const file = chosen.shift(); if (!file) throw fault('denied', 'File selection canceled');
    const parent = dirname(file), name = basename(file), stem = name.replace(/\.[^.]+$/, ''), zip = /\.zip$/i.test(name);
    const grant = async path => { const root = randomBytes(8).toString('hex'); helperState.grants.set(root, path); return { root, name: basename(path), path: wirePath(path) }; };
    if (!zip && parent !== home && parent !== downloads) return { ...await grant(parent), main: wirePath(file), mode: 'in_place' };
    const target = join(parent, stem); await mkdir(target);
    if (!zip) { await writeFile(join(target, name), await readFile(file)); return { ...await grant(target), main: wirePath(join(target, name)), mode: 'copy' }; }
    return { ...await grant(target), mode: 'zip', source: (await grant(parent)).root, file: name };
  };
  t.after(() => { delete ops.choose_file; delete globalThis.Worker; });
  const made = []; let counter = 0;
  const api = { local: async (native, name, resources, main, compiler, _, folders) => { const id = 'i' + ++counter; made.push({ id, name, resources, main, folders }); return id; },
    read: async id => { const m = made.find(p => p.id === id); return { project: { id, main: m.main, folders: m.folders || [] }, files: m.resources.map(r => ({ ...r, workspace: id })) }; },
    save: async (file, text) => ({ ...file, content: text }), change: async () => {}, remove: async () => {} };
  await connect(api); const disk = globalThis.overleafLocalDisk;
  const before = async dir => (await readdir(dir)).sort();

  // 1. A .tex inside its own folder: that folder opens in place with the chosen file as main; nothing is created or copied.
  chosen.push(join(thesis, 'chapter.tex'));
  const first = await disk.importNative(false);
  assert.equal(first, 'i1'); assert.equal(made[0].main, 'chapter.tex'); assert.equal(made[0].name, 'thesis');
  assert.deepEqual(made[0].resources.map(r => r.path).sort(), ['chapter.tex', 'main.tex']);
  assert.equal(records.get('i1').root, wirePath(thesis)); assert.deepEqual(await before(thesis), ['chapter.tex', 'main.tex']); assert.deepEqual(await before(home), ['Downloads', 'thesis']);

  // 2. A loose .tex in Downloads: a new folder named after it holds a copy that becomes the project; the original stays where it was, unchanged.
  chosen.push(join(downloads, 'notes.tex'));
  const second = await disk.importNative(false);
  assert.equal(second, 'i2'); assert.equal(made[1].main, 'notes.tex'); assert.equal(made[1].name, 'notes'); assert.equal(records.get('i2').root, wirePath(join(downloads, 'notes')));
  assert.equal(await readFile(join(downloads, 'notes', 'notes.tex'), 'utf8'), 'Loose notes'); assert.equal(await readFile(join(downloads, 'notes.tex'), 'utf8'), 'Loose notes');
  assert.deepEqual(await before(downloads), ['notes', 'notes.tex', 'paper.zip']);

  // 3. A ZIP: read through the helper's source grant, unpacked into a new folder beside it, with its sub-folder; the ZIP is untouched.
  chosen.push(join(downloads, 'paper.zip'));
  const third = await disk.importNative(false);
  assert.equal(third, 'i3'); assert.equal(made[2].main, 'main.tex'); assert.equal(made[2].name, 'paper'); assert.deepEqual(made[2].folders, ['sections']);
  assert.match(await readFile(join(downloads, 'paper', 'main.tex'), 'utf8'), /Zip/); assert.equal(await readFile(join(downloads, 'paper', 'sections', 'a.tex'), 'utf8'), 'A');
  assert.equal(await readFile(join(downloads, 'paper.zip'), 'utf8'), zipped); assert.equal(records.get('i3').root, wirePath(join(downloads, 'paper')));
  assert.equal(made.length, 3);

  // Cancel is silent (undefined, nothing made); a missing helper returns null so the page falls back to the browser's own import.
  assert.equal(await disk.importNative(false), undefined); assert.equal(made.length, 3);
  helperState.lost = true; try { assert.equal(await disk.importNative(false), null); } finally { helperState.lost = false; }
});
