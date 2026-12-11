// SPDX-License-Identifier: AGPL-3.0-only
import test from 'node:test';
import assert from 'node:assert/strict';
import { parts, digest, bytesOf, write, applyChanges } from '../runtime/chrome-extension/local-disk-core.mjs';
import { configureSettings, jsonView } from '../runtime/chrome-extension/desktop/settings.mjs';

const encode = text => new TextEncoder().encode(text);
const missing = () => Object.assign(Error('Missing'), { name: 'NotFoundError' });
// fold: case-insensitive folder like default macOS volumes; state: failure switches shared by the whole tree.
function directory(fold = false, state = {}) {
  const entries = new Map(), key = name => fold ? name.toLowerCase() : name;
  return {
    entries,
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
const copy = link => link && { ...link, stamps: structuredClone(link.stamps) };
globalThis.indexedDB = { open: () => later(() => ({ createObjectStore() {}, transaction: () => { const tx = {}, wrap = fn => { const r = later(fn); r.tx = tx; return r; };
  tx.objectStore = () => ({ getAll: () => wrap(() => [...records.values()].map(copy)), get: id => wrap(() => copy(records.get(id))),
    put: link => wrap(() => records.set(link.id, copy(link))), delete: id => wrap(() => records.delete(id)) }); return tx; } })) };
Object.defineProperty(globalThis, 'navigator', { configurable: true, value: { locks: { request: async (name, work) => {
  const turn = (queues.get(name) || Promise.resolve()).then(async () => { held.add(name); try { return await work(); } finally { held.delete(name); } });
  queues.set(name, turn.catch(() => {})); return turn; } } } });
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
