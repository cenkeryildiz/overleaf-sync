// SPDX-License-Identifier: AGPL-3.0-only
import './browser-folder.mjs'; // "This Mac" folder picker for headless project creation
import assert from 'node:assert/strict';
import { downloadProjectFile } from './offline-controls.mjs';
import { createRequire } from 'node:module';
import { createHash } from 'node:crypto';
import { mkdtempSync, writeFileSync, readFileSync, rmSync } from 'node:fs';
import { execFileSync } from 'node:child_process';
import { tmpdir } from 'node:os';
import { join, resolve } from 'node:path';
const { chromium } = createRequire(import.meta.url)(process.env.PLAYWRIGHT_MODULE || 'playwright');
const extension = resolve(process.env.LATEX_EXTENSION_PATH || '/Users/macc/overleaf-extension-edit-candidate-20261119');
const manifest = JSON.parse(readFileSync(join(extension, 'manifest.json')));
const id = [...createHash('sha256').update(Buffer.from(manifest.key, 'base64')).digest().subarray(0, 16)].map(byte => String.fromCharCode(97 + (byte >> 4), 97 + (byte & 15))).join('');
const compileAvailable = process.env.EXTENSION_COMPILE_AVAILABLE === '1';
const root = `chrome-extension://${id}`, work = mkdtempSync(join(tmpdir(), 'latex-extension-check-'));

const source = '\\documentclass{article}\n\\begin{document}\nOffline fixture. % Türkçe 😀\n\\input{chapter}\n\\end{document}\n';
const files = { 'main.tex': source, 'chapter.tex': 'Included chapter.\n' };
for (const [path, text] of Object.entries(files)) writeFileSync(join(work, path), text);
execFileSync('/usr/bin/zip', ['-q', join(work, 'fixture.zip'), ...Object.keys(files)], { cwd: work });
const context = await chromium.launchPersistentContext(join(work, 'profile'), { channel: 'chromium', headless: true,
  executablePath: process.env.EXTENSION_CHROME_PATH, ignoreDefaultArgs: ['--disable-extensions'],
  viewport: { width: 1600, height: 1000 }, acceptDownloads: true, args: ['--disable-extensions-except=' + extension, '--load-extension=' + extension] });
const external = [], engines = [], errors = [], failedPaths = [];
const deadline = setTimeout(() => context.close(), 180000);
try {
  await context.addInitScript(compileAvailable => {
    if (compileAvailable && location.hash) localStorage.setItem(`autocompile_enabled:${location.hash.slice(1).replaceAll('-', '').slice(0, 24)}`, 'false');
    globalThis.nativeCalls = 0;
    if (globalThis.chrome?.runtime?.connectNative) chrome.runtime.connectNative = () => { globalThis.nativeCalls++; throw Error('Offline editing must not call a native helper'); };
  }, compileAvailable);
  await context.route('**/*', route => {
    const url = route.request().url();
    if (/busytex|native-compiler|setup\.mjs|\.wasm(?:$|\?)/i.test(url) && !/\/core\.wasm(?:$|\?)/.test(url)) engines.push(new URL(url).pathname); // core.wasm is latex-core, not a compiler
    if (/^(https?|wss?):/.test(url)) { external.push(new URL(url).origin); return route.abort(); }
    return route.continue();
  });
  await context.setOffline(true);
  const page = await context.newPage(); page.setDefaultTimeout(15000);
  page.on('requestfailed', request => { failedPaths.push(new URL(request.url()).pathname); if (failedPaths.length > 12) failedPaths.shift(); });
  page.on('pageerror', error => errors.push(error.message.slice(0, 200)));
  const started = performance.now();
  await page.goto(root + '/extension/index.html');
  assert.equal(await page.locator('#tex-status').count(), 0);
  await page.waitForURL(root + '/recovery/project-workspace.html');
  await page.getByRole('button', { name: 'Blank project', exact: true }).click(); await page.getByRole('button', { name: 'Next', exact: true }).click(); await page.getByRole('textbox', { name: 'New local project name', exact: true }).fill('Blank offline project');
  await page.getByRole('button', { name: 'Create local project', exact: true }).click();
  const editor = page.getByRole('textbox', { name: /^Source Editor/ }); await editor.waitFor({ timeout: 45000 });
  const blankVisibleMs = performance.now() - started;
  assert((await editor.evaluate(node => node.cmView.view.state.doc.toString())).includes('Hello world.'));
  await page.goto(root + '/recovery/project-workspace.html');
  await page.getByRole('button', { name: 'Import files or a ZIP', exact: true }).click(); await page.getByLabel('Open source files or a ZIP project', { exact: true }).setInputFiles(join(work, 'fixture.zip')); for (let i = 0; i < 2; i++) await page.getByRole('button', { name: 'Next', exact: true }).click();
  await page.getByRole('textbox', { name: 'New local project name', exact: true }).fill('Imported offline project');
  const imported = performance.now();
  await page.getByRole('button', { name: 'Import local project', exact: true }).click();
  await editor.waitFor();
  const importedVisibleMs = performance.now() - imported;
  assert.equal(await editor.evaluate(node => node.cmView.view.state.doc.toString()), source);
  await page.reload(); await editor.waitFor();
  await page.locator('.textLayer span').filter({ hasText: 'Existing PDF fixture' }).first().waitFor();
  await page.getByRole('button', { name: /New file$/i }).click();
  await page.getByRole('textbox', { name: /^File name$/i }).fill('notes.tex');
  await page.getByRole('button', { name: 'Create', exact: true }).click();
  await page.getByRole('treeitem', { name: 'notes.tex', exact: true }).waitFor();
  await page.waitForFunction(() => document.querySelector('[aria-label^="Source Editor"]')?.cmView.view.state.doc.toString() === '');
  const notes = '\\documentclass{article}\n\\begin{document}\nLocal notes.\n% Türkçe 😀\n\\end{document}\n';
  await editor.evaluate((node, text) => node.cmView.view.dispatch({ changes: { from: 0, insert: text } }), notes);
  await page.waitForFunction(async text => (await overleafLocalProjects.read(location.hash.slice(1))).files.find(file => file.path === 'notes.tex')?.content === text, notes);
  await page.getByRole('treeitem', { name: 'notes.tex', exact: true }).click({ button: 'right' });
  await page.getByRole('menuitem', { name: 'Rename', exact: true }).click();
  await page.locator('.rename-input input').focus(); await page.locator('.rename-input input').press('Meta+A');
  await page.locator('.rename-input input').pressSequentially('renamed.tex'); await page.locator('.rename-input input').press('Enter');
  await page.getByRole('treeitem', { name: 'renamed.tex', exact: true }).waitFor();
  await page.getByRole('treeitem', { name: 'main.tex', exact: true }).click();
  await page.getByRole('button', { name: /New folder$/i }).click();
  await page.getByRole('dialog').getByRole('textbox').fill('chapters');
  await page.getByRole('dialog').getByRole('button', { name: 'Create', exact: true }).click();
  await page.getByRole('treeitem', { name: 'chapters', exact: true }).waitFor();
  await page.getByRole('treeitem', { name: 'renamed.tex', exact: true }).dragTo(page.getByRole('treeitem', { name: 'chapters', exact: true }));
  await page.waitForFunction(async () => (await overleafLocalProjects.read(location.hash.slice(1))).files.some(file => file.path === 'chapters/renamed.tex'));
  if (await page.getByRole('treeitem', { name: 'chapters', exact: true }).getAttribute('aria-expanded') !== 'true') await page.getByRole('treeitem', { name: 'chapters', exact: true }).click();
  await page.getByRole('treeitem', { name: 'renamed.tex', exact: true }).click({ button: 'right' });
  await page.getByRole('menuitem', { name: /Set as main document/i }).click();
  await page.waitForFunction(async () => (await overleafLocalProjects.read(location.hash.slice(1))).project.main === 'chapters/renamed.tex');
  await page.getByRole('treeitem', { name: 'main.tex', exact: true }).click({ button: 'right' });
  await page.getByRole('menuitem', { name: /Set as main document/i }).click();
  await page.waitForFunction(async () => (await overleafLocalProjects.read(location.hash.slice(1))).project.main === 'main.tex');
  await page.getByRole('treeitem', { name: 'renamed.tex', exact: true }).click({ button: 'right' });
  await page.getByRole('menuitem', { name: 'Delete', exact: true }).click();
  await page.getByRole('dialog').getByRole('button', { name: 'Delete', exact: true }).click();
  await page.waitForFunction(async () => !(await overleafLocalProjects.read(location.hash.slice(1))).files.some(file => file.path === 'chapters/renamed.tex'));
  await page.getByRole('button', { name: 'Local only options', exact: true }).click();
  await page.getByRole('menuitem', { name: 'Deleted files', exact: true }).click();
  await page.getByRole('dialog', { name: 'Restore deleted local files' }).getByRole('button', { name: 'Restore', exact: true }).click();
  await editor.waitFor();
  await page.waitForFunction(async text => (await overleafLocalProjects.read(location.hash.slice(1))).files.find(file => file.path === 'chapters/renamed.tex')?.content === text, notes);
  await page.getByRole('treeitem', { name: 'main.tex', exact: true }).click({ button: 'right' });
  await page.getByRole('menuitem', { name: 'Upload', exact: true }).click();
  const binary = Buffer.from([0, 255, 1, 2, 128, 10]);
  await page.evaluate(() => { const send = XMLHttpRequest.prototype.send; XMLHttpRequest.prototype.send = function(body) { if (body instanceof FormData) globalThis.uploadFields = [...body].map(([key, value]) => [key, value instanceof File ? { name: value.name, size: value.size } : value]); return send.call(this, body); }; });
  await page.getByRole('dialog').locator('input[type=file]').first().setInputFiles({ name: 'asset.bin', mimeType: 'application/octet-stream', buffer: binary });
  await page.getByRole('treeitem', { name: 'asset.bin', exact: true }).waitFor();
  assert.equal(await page.evaluate(async () => (await overleafLocalProjects.read(location.hash.slice(1))).files.find(file => file.path === 'asset.bin').data), binary.toString('base64'));

  await page.getByRole('button', { name: 'Settings', exact: true }).click();
  const settings = page.getByRole('dialog');
  await settings.getByRole('tab', { name: 'Editor', exact: true }).click(); // GH-09: Appearance is stacked under Editor
  await settings.locator('#fontSize').selectOption('16');
  await page.waitForFunction(async () => JSON.parse((await overleafLocalProjects.read(location.hash.slice(1))).project.native.meta.find(meta => meta.name === 'ol-userSettings').content).fontSize === 16);
  await page.keyboard.press('Escape');
  await page.reload(); await editor.waitFor();
  assert.equal(await page.evaluate(() => JSON.parse(document.querySelector('meta[name="ol-userSettings"]').content).fontSize), 16);
  const guards = await page.evaluate(async () => {
    const api = overleafLocalProjects, current = await api.read(location.hash.slice(1));
    const id = await api.local(current.project.native, 'Isolated storage guards', [{path:'main.tex',content:'original'}, {path:'notes.tex',content:'notes'}], 'main.tex', 'pdflatex', undefined, ['folder']);
    const read = () => api.read(id), expectRefusal = async (action, message) => { try { await action(); } catch (error) { if (!error.message.includes(message)) throw error; return; } throw Error('Expected refusal: ' + message); };
    let state = await read();
    await expectRefusal(() => api.change(state.project, state.files, {kind:'put',file:{path:'main.tex',content:'overwrite'}}), 'already exists');
    await expectRefusal(() => api.change(state.project, state.files, {kind:'relocate',from:'folder',to:'folder/child'}), 'outside this folder');
    await expectRefusal(() => api.change(state.project, state.files, {kind:'remove',from:'main.tex'}), 'another main');
    const original = state.files.find(file => file.path === 'main.tex');
    await api.save(original, 'accepted 😀');
    await expectRefusal(() => api.save(original, 'stale'), 'Another tab saved');
    await expectRefusal(() => api.change(state.project, state.files, {kind:'settings',name:'stale'}), 'Source changed');
    state = await read();
    await api.change(state.project, state.files, {kind:'settings',name:'updated'});
    await expectRefusal(() => api.change(state.project, state.files, {kind:'settings',name:'stale'}), 'Another tab changed');
    state = await read();
    const before = JSON.stringify(state), put = IDBObjectStore.prototype.put;
    IDBObjectStore.prototype.put = function(value, ...args) { if (this.name === 'projects' && value.id === id) { this.transaction.abort(); return; } return put.call(this,value,...args); };
    try { await expectRefusal(() => api.save(state.files.find(file => file.path === 'main.tex'), 'interrupted'), 'previously saved copy'); }
    finally { IDBObjectStore.prototype.put = put; }
    if (JSON.stringify(await read()) !== before) throw Error('Interrupted write failed atomic rollback');
    state = await read();
    let removed = await api.change(state.project, state.files, {kind:'remove',from:'notes.tex'});
    const deleted = removed.project.deleted.at(-1).id;
    let replaced = await api.change(removed.project, removed.files, {kind:'put',file:{path:'notes.tex',content:'replacement'}});
    await expectRefusal(() => api.change(replaced.project,replaced.files,{kind:'restore',id:deleted}), 'Rename the existing');
    if ((await read()).files.find(file => file.path === 'notes.tex').content !== 'replacement') throw Error('Restore overwrote a newer file');
    await expectRefusal(() => api.viewPdf(state.project, new Blob(['%PDF-1.4\nfixture'])), 'Another tab changed');
    return {duplicate:true,cycle:true,mainDelete:true,staleSource:true,staleSettings:true,atomicRollback:true,restoreConflict:true,stalePdf:true};
  });
  assert(Object.values(guards).every(Boolean));
  const snapshot = await page.evaluate(async () => overleafLocalProjects.read(location.hash.slice(1)));
  for (const [path, text] of Object.entries(files)) assert.equal(snapshot.files.find(file => file.path === path).content, text);
  await downloadProjectFile(page, 'Download as source (.zip)', join(work, 'export.zip'));
  for (const [path, text] of Object.entries(files)) assert.equal(execFileSync('/usr/bin/unzip', ['-p', join(work, 'export.zip'), path], { encoding: 'utf8' }), text);
  assert.deepEqual(execFileSync('/usr/bin/unzip', ['-p', join(work, 'export.zip'), 'asset.bin']), binary);
  assert.equal(await page.evaluate(() => globalThis.nativeCalls), 0);
  assert.deepEqual(external, []); if (!compileAvailable) assert.deepEqual(engines, []); else assert(engines.every(path => path.startsWith('/recovery/busytex'))); assert.deepEqual(errors, []);
  console.log(JSON.stringify({ blankVisibleMs, importedVisibleMs, exactSourcePdfAndBinary: true, nativeFileOperations: true, storageGuards: guards, noHelper: true, compilerBundled: compileAvailable, noCompiler: !compileAvailable }));
} catch (error) {
  const page = context.pages().at(-1);
  console.error(JSON.stringify({ stage: 'offline-editor', path: page ? new URL(page.url()).pathname : null, status: await page?.locator('#status, #local-status').allTextContents().catch(() => []), dialogs: await page?.getByRole('dialog').allTextContents().then(texts => texts.map(text => text.slice(0, 900))).catch(() => []), failedPaths, errors }));
  throw error;
} finally { clearTimeout(deadline); await context.close(); rmSync(work, { recursive: true, force: true }); }
