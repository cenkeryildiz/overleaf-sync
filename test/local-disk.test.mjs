// SPDX-License-Identifier: AGPL-3.0-only
import test from 'node:test';
import assert from 'node:assert/strict';
import { parts, digest, bytesOf, write, applyChanges } from '../runtime/chrome-extension/local-disk-core.mjs';
import { configureSettings, jsonView } from '../runtime/chrome-extension/desktop/settings.mjs';

const encode = text => new TextEncoder().encode(text);
const missing = () => Object.assign(Error('Missing'), { name: 'NotFoundError' });
function directory() {
  const entries = new Map();
  return {
    entries,
    async getDirectoryHandle(name, { create = false } = {}) {
      if (!entries.has(name) && create) entries.set(name, directory());
      const found = entries.get(name); if (!found?.getDirectoryHandle) throw missing(); return found;
    },
    async getFileHandle(name, { create = false } = {}) {
      if (!entries.has(name) && create) {
        const handle = {
          bytes: new Uint8Array(), duringWrite: null,
          async getFile() { return new File([this.bytes], name); },
          async createWritable() {
            let pending;
            return { write: async bytes => { pending = new Uint8Array(bytes); handle.duringWrite?.(); },
              close: async () => { handle.bytes = pending; }, abort: async () => { pending = null; } };
          },
        };
        entries.set(name, handle);
      }
      const found = entries.get(name); if (!found?.getFile) throw missing(); return found;
    },
    async removeEntry(name) { if (!entries.delete(name)) throw missing(); },
  };
}
async function fixture(text = 'before') {
  const root = directory(), file = await root.getFileHandle('main.tex', { create: true }); file.bytes = encode(text);
  return { root, file, stamps: { 'main.tex': { hash: await digest(file.bytes) } } };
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
