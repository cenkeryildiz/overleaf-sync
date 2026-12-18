// SPDX-License-Identifier: AGPL-3.0-only
import './browser-folder.mjs'; // "This Mac" folder picker for headless project creation (an OPFS stand-in folder)
// A file deleted from a folder project outside Chrome (plan, 12 Dec 2026): the red bar, Put it back, Remove from project, a deleted main
// document handing over, and the only .tex never removable. Synthetic project in a disposable profile; no helper, network or real folder.
//   PLAYWRIGHT_MODULE=<playwright> EXTENSION_CHROME_PATH=<Chromium> LATEX_EXTENSION_PATH=<built extension dir> node test/browser/local-disk-missing.browser.mjs
import assert from 'node:assert/strict';
import { createRequire } from 'node:module';
import { createHash } from 'node:crypto';
import { mkdtempSync, readFileSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
const { chromium } = createRequire(import.meta.url)(process.env.PLAYWRIGHT_MODULE || 'playwright');
const extension = process.env.LATEX_EXTENSION_PATH, manifest = JSON.parse(readFileSync(join(extension, 'manifest.json')));
const id = [...createHash('sha256').update(Buffer.from(manifest.key, 'base64')).digest().subarray(0, 16)].map(b => String.fromCharCode(97 + (b >> 4), 97 + (b & 15))).join('');
const work = mkdtempSync(join(tmpdir(), 'latex-disk-missing-')), errors = [];
const context = await chromium.launchPersistentContext(join(work, 'profile'), {
  headless: true, executablePath: process.env.EXTENSION_CHROME_PATH, ignoreDefaultArgs: ['--disable-extensions'],
  args: ['--disable-extensions-except=' + extension, '--load-extension=' + extension],
});
let page;
try {
  await context.addInitScript(() => { chrome.runtime.connectNative = () => { throw Error('Native services disabled in the synthetic filesystem check'); }; });
  page = await context.newPage(); page.on('pageerror', error => errors.push(error.message));
  await page.goto(`chrome-extension://${id}/recovery/project-workspace.html`);
  await page.getByRole('button', { name: 'New project', exact: true }).click();
  await page.getByRole('button', { name: 'Next', exact: true }).click();
  await page.getByRole('textbox', { name: 'New local project name', exact: true }).fill('Missing files');
  await page.getByRole('button', { name: 'Create local project', exact: true }).click();
  await page.waitForURL(/native-workspace\.html#/, { timeout: 30000 });
  const editor = page.locator('.cm-content[contenteditable="true"]').first(); await editor.waitFor({ timeout: 60000 });
  const project = new URL(page.url()).hash.slice(1);

  // The folder the stand-in picker made (OPFS) and the same project's store, read from the page.
  const folder = (name, action = 'read', text = '') => page.evaluate(async ([name, action, text]) => {
    const root = await navigator.storage.getDirectory(); let dir;
    for await (const [key, handle] of root.entries()) if (key.startsWith('picked-')) dir = await handle.getDirectoryHandle('Missing files');
    if (action === 'delete') return dir.removeEntry(name);
    try { return await (await (await dir.getFileHandle(name)).getFile()).text(); } catch (error) { if (error.name === 'NotFoundError') return null; throw error; }
  }, [name, action, text]);
  const state = () => page.evaluate(async id => { const { project, files } = await overleafLocalProjects.read(id); return { main: project.main, paths: files.map(f => f.path).sort() }; }, project);
  const add = path => page.evaluate(async ([id, path]) => { const { project, files } = await overleafLocalProjects.read(id);
    await overleafLocalProjects.change(project, files, { kind: 'put', file: { path, content: 'Chapter text.\n' } }); }, [project, path]);
  const bar = page.locator('.olx-disk-missing'), nudge = () => page.evaluate(() => dispatchEvent(new Event('focus')));
  const shows = async text => { await nudge(); await bar.waitFor({ timeout: 10000 }); assert.equal(await bar.getAttribute('role'), 'alert'); assert.match(await bar.textContent(), text); };
  const buttons = () => bar.getByRole('button').allTextContents();
  const gone = () => bar.waitFor({ state: 'detached', timeout: 10000 });
  const reloaded = async click => { await Promise.all([page.waitForEvent('load'), click]); await editor.waitFor({ timeout: 60000 }); };
  assert.equal(await bar.count(), 0, 'no bar while every file is in the folder');
  assert.deepEqual(await state(), { main: 'main.tex', paths: ['main.tex'] });
  const mainText = await folder('main.tex'); assert.match(mainText, /documentclass/);

  // The only .tex: removing it is refused, the bar stays, and Put it back restores the file with its text.
  await folder('main.tex', 'delete'); await shows(/main\.tex was deleted from the project folder\. This tab still has it\./);
  assert.deepEqual(await buttons(), ['Put it back', 'Remove from project']);
  // The refusal is shown in the status line, which an autocompile soon overwrites: record every text it takes.
  await page.evaluate(() => { globalThis.seen = []; new MutationObserver(() => seen.push(document.querySelector('#local-status').textContent)).observe(document.querySelector('#local-status'), { childList: true, characterData: true, subtree: true }); });
  await bar.getByRole('button', { name: 'Remove from project' }).click();
  await page.waitForFunction(() => seen.some(text => text.includes('needs a .tex main document')), null, { timeout: 10000 });
  assert.equal(await bar.count(), 1); assert.deepEqual(await state(), { main: 'main.tex', paths: ['main.tex'] });
  await bar.getByRole('button', { name: 'Put it back' }).click(); await gone();
  assert.equal(await folder('main.tex'), mainText);

  // A second file: put back writes it again; Remove from project drops it for good (the page reloads, the bar is gone).
  await add('chapter.tex'); assert.equal(await folder('chapter.tex'), 'Chapter text.\n');
  await folder('chapter.tex', 'delete'); await shows(/chapter\.tex was deleted/);
  await bar.getByRole('button', { name: 'Put it back' }).click(); await gone();
  assert.equal(await folder('chapter.tex'), 'Chapter text.\n');
  await folder('chapter.tex', 'delete'); await shows(/chapter\.tex was deleted/);
  await reloaded(bar.getByRole('button', { name: 'Remove from project' }).click());
  assert.deepEqual(await state(), { main: 'main.tex', paths: ['main.tex'] }); assert.equal(await folder('chapter.tex'), null); assert.equal(await bar.count(), 0);

  // Two files gone at once are named together with plural wording; a deleted main hands over to another .tex, found on load (no focus event).
  await add('chapter.tex'); await add('appendix.tex');
  await folder('chapter.tex', 'delete'); await folder('appendix.tex', 'delete'); await shows(/appendix\.tex, chapter\.tex were deleted|chapter\.tex, appendix\.tex were deleted/);
  assert.deepEqual(await buttons(), ['Put them back', 'Remove from project']);
  await bar.getByRole('button', { name: 'Put them back' }).click(); await gone();
  assert.equal(await folder('appendix.tex'), 'Chapter text.\n');
  await folder('main.tex', 'delete'); await page.reload(); await bar.waitFor({ timeout: 60000 });
  assert.match(await bar.textContent(), /main\.tex was deleted/);
  await reloaded(bar.getByRole('button', { name: 'Remove from project' }).click());
  const handed = await state(); assert.deepEqual(handed.paths, ['appendix.tex', 'chapter.tex']); assert.match(handed.main, /^(appendix|chapter)\.tex$/);
  assert.equal(await folder('main.tex'), null); assert.equal(await bar.count(), 0);
  console.log(JSON.stringify({ missingBar: 'ok', handedOverMain: handed.main, pageErrors: errors.length }));
  assert.deepEqual(errors, []);
} catch (error) {
  console.log('Status:', await page?.locator('#local-status').textContent().catch(() => ''), '| editors:', await page?.locator('.cm-content').count().catch(() => '?'), '| page errors:', errors);
  throw error;
} finally { await context.close(); rmSync(work, { recursive: true, force: true }); }
