// SPDX-License-Identifier: AGPL-3.0-only
// GH-02: snapshot canonicalization, the helper protocol and the round trip, against a fake helper (the helper itself is tested in native/src/github/).
import test from 'node:test';
import assert from 'node:assert/strict';
import { buildSnapshot, pushSnapshot, pullSnapshot, openCopy, digestOf } from '../runtime/chrome-extension/github-snapshot.mjs';
import { projectZip } from '../runtime/browser-recovery/project-zip.mjs';
import { fakeRepoHost } from './fixtures/github-fake-host.mjs';

const PROJECT = 'abcdef0123456789abcdef01';
const bytes64 = bytes => Buffer.from(bytes).toString('base64');
const BINARY = Uint8Array.from({ length: 700_000 }, (_, i) => (i * 7 + 3) % 256); // several native frames, not valid UTF-8
const source = (over = {}) => ({ main: 'main.tex', compiler: 'pdflatex', folders: ['empty', 'figs'],
  files: [{ path: 'main.tex', content: 'Hello 😀\n' }, { path: 'figs/a.bin', data: bytes64(BINARY) }, { path: 'refs.bib', content: '@a{}' }],
  history: JSON.stringify({ entries: [{ path: 'main.tex' }], authorship: [] }), pdf: { blob: new Blob(['%PDF-1.5 x']), source: 'ab'.repeat(32), stale: false, imported: false }, ...over });

test('the digest covers canonical content only: order, folders implied by files and ZIP details do not matter', async () => {
  const a = await buildSnapshot(source()), b = await buildSnapshot(source({ files: source().files.reverse(), folders: ['figs', 'empty', 'empty'] }));
  assert.equal(a.digest, b.digest); assert.deepEqual(a.manifest.folders, ['empty']); assert.deepEqual(a.manifest.files.map(f => f.path), ['figs/a.bin', 'main.tex', 'refs.bib']);
  assert.equal(a.digest, await digestOf(a.manifest), 'the digest is recomputable from the manifest alone');
  const changed = async over => (await buildSnapshot(source(over))).digest;
  const seen = new Set([a.digest]);
  for (const over of [{ files: [{ path: 'main.tex', content: 'Hello 😀!\n' }, ...source().files.slice(1)] }, { compiler: 'xelatex' }, { main: 'refs.bib' }, { folders: ['empty', 'other'] }, { history: '{}' }, { history: null },
    { pdf: null }, { pdf: { ...source().pdf, stale: true } }, { pdf: { ...source().pdf, source: 'cd'.repeat(32) } }, { pdf: { ...source().pdf, blob: new Blob(['%PDF-1.5 y']) } }]) {
    const digest = await changed(over); assert.ok(!seen.has(digest), JSON.stringify(Object.keys(over))); seen.add(digest);
  }
  assert.deepEqual(a.entries.map(e => e.path).slice(-3), ['.latex-local/history.json', '.latex-local/output.pdf', '.latex-local/snapshot.json']);
});

test('an unusable project is refused with a reason; what cannot be included is named, never dropped silently', async () => {
  for (const path of ['.latex-local/snapshot.json', '.latex-local/project.json', '.latex-local/history.json', '.latex-local/output.pdf']) await assert.rejects(buildSnapshot(source({ files: [...source().files, { path, content: 'x' }] })), /keeps for its own GitHub files/);
  await assert.rejects(buildSnapshot(source({ files: [...source().files, { path: 'main.tex', content: 'again' }] })), /invalid or duplicate/);
  await assert.rejects(buildSnapshot(source({ files: [{ path: '../x', content: 'x' }] })), /invalid or duplicate/);
  await assert.rejects(buildSnapshot(source({ files: Array.from({ length: 1001 }, (_, i) => ({ path: `f${i}.tex`, content: '' })) })), /1 to 1000/);
  const third = 'x'.repeat(33 * 1024 * 1024);
  await assert.rejects(buildSnapshot(source({ files: ['a', 'b', 'c'].map(path => ({ path, content: third })) })), /96 MB.*Nothing was uploaded/);
  const noHistory = await buildSnapshot(source({ history: null })); assert.equal(noHistory.complete, false); assert.match(noHistory.omitted[0], /edit history/);
  assert.equal(noHistory.manifest.history, null); assert.ok(noHistory.manifest.excluded.some(x => /SyncTeX/.test(x)));
});

test('push, then open: every persistent field comes back, unchanged state makes no second commit, frames stay within the native limit', async () => {
  const host = fakeRepoHost(PROJECT), snap = await buildSnapshot(source());
  const first = await pushSnapshot(host, PROJECT, snap); assert.equal(first.pushed, true);
  assert.ok(host.repo.frames.every(n => n < 900_000), 'every message fits a native frame');
  const again = await pushSnapshot(host, PROJECT, await buildSnapshot(source())); assert.equal(again.unchanged, true); assert.equal(host.repo.commits, 1);
  const pulled = await pullSnapshot(host, PROJECT);
  assert.equal(pulled.digest, snap.digest); assert.equal(pulled.main, 'main.tex'); assert.equal(pulled.compiler, 'pdflatex'); assert.deepEqual(pulled.folders, ['empty']);
  assert.deepEqual(pulled.resources.find(r => r.path === 'main.tex'), { path: 'main.tex', content: 'Hello 😀\n' });
  assert.deepEqual(pulled.resources.find(r => r.path === 'figs/a.bin'), { path: 'figs/a.bin', data: bytes64(BINARY) }, 'binary bytes are identical');
  assert.deepEqual(pulled.history, JSON.parse(source().history)); assert.equal(await pulled.pdf.text(), '%PDF-1.5 x'); assert.equal(pulled.pdfStale, false);
  assert.ok(host.repo.calls.at(-1) === 'pull_end', 'the helper is told to release the fetched snapshot');
  // a second profile: the pulled description rebuilds to the same digest
  const rebuilt = await buildSnapshot({ main: pulled.main, compiler: pulled.compiler, folders: pulled.folders, files: pulled.resources, history: JSON.stringify(pulled.history), pdf: { blob: pulled.pdf, source: 'ab'.repeat(32), stale: false, imported: false } });
  assert.equal(rebuilt.digest, snap.digest);
});

test('a snapshot that does not match its manifest is never opened', async () => {
  const host = fakeRepoHost(PROJECT); await pushSnapshot(host, PROJECT, await buildSnapshot(source()));
  const files = host.repo.files, original = new Map(files); // the byte arrays are shared: undo flips by flipping again
  files.get('main.tex')[0] ^= 1; await assert.rejects(pullSnapshot(host, PROJECT), /does not match the snapshot/); files.get('main.tex')[0] ^= 1;
  const manifest = JSON.parse(new TextDecoder().decode(files.get('.latex-local/snapshot.json')));
  const forge = patch => files.set('.latex-local/snapshot.json', new TextEncoder().encode(JSON.stringify({ ...manifest, ...patch })));
  forge({ compiler: 'xelatex' }); await assert.rejects(pullSnapshot(host, PROJECT), /digest does not match/);
  forge({ main: '../x' }); await assert.rejects(pullSnapshot(host, PROJECT), /not valid/);
  forge({ files: [...manifest.files, { path: '.latex-local/project.json', size: 0, sha256: '0'.repeat(64) }] }); await assert.rejects(pullSnapshot(host, PROJECT), /not valid/);
  forge({ main: 'nope.tex' }); await assert.rejects(pullSnapshot(host, PROJECT), /not valid/);
  files.set('.latex-local/snapshot.json', original.get('.latex-local/snapshot.json')); files.get('.latex-local/history.json')[2] ^= 1;
  await assert.rejects(pullSnapshot(host, PROJECT), /history does not match/); assert.equal(host.repo.calls.at(-1), 'pull_end');
});

test('GitHub\'s own Download ZIP of a snapshot commit imports through the existing importer: wrapper folder dropped, metadata not a project file', async () => {
  globalThis.self = globalThis; const answers = []; globalThis.postMessage = message => answers.push(message);
  await import('../runtime/chrome-extension/zip-worker.mjs');
  const importZip = async blob => { answers.length = 0; await globalThis.onmessage({ data: [new File([blob], 'p.zip')] }); return answers[0]; };
  const host = fakeRepoHost(PROJECT); await pushSnapshot(host, PROJECT, await buildSnapshot(source()));
  const marker = JSON.stringify({ format: 'latex-local-project', version: 1, project: PROJECT });
  const members = [...host.repo.files, ['.latex-local/project.json', new TextEncoder().encode(marker)]].map(([path, b]) => ({ path: `thesis-0123abc/${path}`, data: bytes64(b) }));
  const got = await importZip(await projectZip(members));
  assert.equal(got.error, undefined); assert.deepEqual(got.resources.map(r => r.path).sort(), ['figs/a.bin', 'main.tex', 'refs.bib']);
  assert.equal(got.resources.find(r => r.path === 'main.tex').content, 'Hello 😀\n'); assert.deepEqual(got.history, JSON.parse(source().history));
  // the same layout without a wrapper (a ZIP of the repository, or a project export plus the marker) imports the same way
  const flat = await importZip(await projectZip(members.map(m => ({ ...m, path: m.path.replace('thesis-0123abc/', '') }))));
  assert.deepEqual(flat.resources.map(r => r.path).sort(), ['figs/a.bin', 'main.tex', 'refs.bib']);
  // a project ZIP that merely has one top-level folder (no snapshot marker) is imported as it always was
  const plain = await importZip(await projectZip([{ path: 'dir/main.tex', content: 'x' }, { path: 'dir/.latex-local/snapshot.json', content: 'mine' }]));
  assert.deepEqual(plain.resources.map(r => r.path), ['dir/main.tex', 'dir/.latex-local/snapshot.json']);
});

test('opening a copy creates a new local project with the pulled settings, and says what could not be restored', async () => {
  const host = fakeRepoHost(PROJECT); await pushSnapshot(host, PROJECT, await buildSnapshot(source()));
  const made = [], store = { local: async (...args) => { made.push(args); return 'newid'; }, read: async () => ({ project: { id: 'newid' }, files: [] }), viewPdf: async (project, pdf) => { made.push(['pdf', project.id, pdf.size]); } };
  const done = await openCopy(store, { scripts: [1] }, 'thesis (from GitHub)', await pullSnapshot(host, PROJECT));
  assert.deepEqual(made[0].slice(0, 2), [{ scripts: [1] }, 'thesis (from GitHub)']); assert.deepEqual([made[0][3], made[0][4], made[0][6]], ['main.tex', 'pdflatex', ['empty']]);
  assert.deepEqual(made[1], ['pdf', 'newid', 10]); assert.equal(done.id, 'newid'); assert.equal(done.pdf, true);
  assert.equal(done.history, false, 'no browser storage in this test: reported as not restored, not thrown');
});
