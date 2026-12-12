// SPDX-License-Identifier: AGPL-3.0-only
import './browser-folder.mjs'; // "This Mac" folder picker for headless project creation
// AG-07: the authorship history in the project ZIP. Export, import, a ZIP without history, a malformed, an oversized and a hostile member, and the
// previous app opening the new ZIP. Real extension pages, offline, disposable profile and HOME, synthetic project.
//   PLAYWRIGHT_MODULE=<playwright> EXTENSION_CHROME_PATH=<Chromium> LATEX_EXTENSION_PATH=<built extension> LATEX_PREVIOUS_EXTENSION=<older build> node test/browser/history-zip.browser.mjs
import assert from 'node:assert/strict';
import { createRequire } from 'node:module';
import { createHash } from 'node:crypto';
import { execFileSync } from 'node:child_process';
import { mkdtempSync, mkdirSync, readFileSync, writeFileSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join, resolve } from 'node:path';
import { downloadProjectFile } from './offline-controls.mjs';
const { chromium } = createRequire(import.meta.url)(process.env.PLAYWRIGHT_MODULE || 'playwright');
const extension = resolve(process.env.LATEX_EXTENSION_PATH), previous = process.env.LATEX_PREVIOUS_EXTENSION && resolve(process.env.LATEX_PREVIOUS_EXTENSION);
const idOf = path => [...createHash('sha256').update(Buffer.from(JSON.parse(readFileSync(join(path, 'manifest.json'))).key, 'base64')).digest().subarray(0, 16)].map(b => String.fromCharCode(97 + (b >> 4), 97 + (b & 15))).join('');
const work = mkdtempSync(join(tmpdir(), 'llh-')), HISTORY = '.latex-local/history.json';
const main = '\\documentclass{article}\n\\begin{document}\nAlpha line. Türkçe ğüş 😀 𝔛\n\nBeta line.\n\\input{chapter}\n\\end{document}\n', chapter = 'Chapter text.\nSecond line.\n';
const zip = (name, files) => { const dir = join(work, name + '.d'); for (const [path, text] of Object.entries(files)) { mkdirSync(join(dir, path, '..'), { recursive: true }); writeFileSync(join(dir, path), text); } execFileSync('/usr/bin/zip', ['-q', '-r', join(work, name), '.'], { cwd: dir }); return join(work, name); };
let failed = 0, context; const passed = [], errors = [], external = [];
const check = async (name, run) => { try { await run(); passed.push(name); console.log('ok -', name); } catch (error) { failed++; console.log('FAIL -', name, '\n    ', String(error.stack ?? error.message).slice(0, 900).replaceAll('\n', '\n      ')); } };
const launch = path => chromium.launchPersistentContext(join(work, 'profile-' + createHash('sha1').update(path).digest('hex').slice(0, 6)), { channel: 'chromium', headless: true, executablePath: process.env.EXTENSION_CHROME_PATH, ignoreDefaultArgs: ['--disable-extensions'],
  env: { ...process.env, HOME: work }, acceptDownloads: true, viewport: { width: 1500, height: 900 }, args: ['--disable-extensions-except=' + path, '--load-extension=' + path] });
const open = async path => { context = await launch(path); await context.route('**/*', route => { if (/^(https?|wss?):/.test(route.request().url())) { external.push(route.request().url().slice(0, 80)); return route.abort(); } return route.continue(); }); await context.setOffline(true);
  const page = await context.newPage(); page.setDefaultTimeout(20000); page.on('pageerror', error => errors.push(error.message.slice(0, 200))); return page; };
const editor = page => page.getByRole('textbox', { name: /^Source Editor/ });
const shown = page => editor(page).evaluate(n => n.cmView.view.state.doc.toString());
const until = async (test, what, ms = 15000) => { const end = Date.now() + ms; for (;;) { if (await Promise.resolve(test()).catch(() => false)) return; if (Date.now() > end) throw Error('Timed out: ' + what); await new Promise(r => setTimeout(r, 60)); } };
const importZip = async (page, root, path, name) => { await page.goto(root + '/recovery/project-workspace.html'); await page.getByRole('button', { name: 'Import files or a ZIP', exact: true }).click(); await page.getByLabel('Open source files or a ZIP project', { exact: true }).setInputFiles(path); for (let i = 0; i < 2; i++) await page.getByRole('button', { name: 'Next', exact: true }).click();
  await page.getByRole('textbox', { name: 'New local project name', exact: true }).fill(name); await page.getByRole('button', { name: 'Import local project', exact: true }).click(); await editor(page).waitFor({ timeout: 60000 }); await page.waitForTimeout(500); };
// what the app stored for the open project, in a form that does not depend on this browser's keys: entries by content, authorship by path
const stored = page => page.evaluate(async () => {
  const id = location.hash.slice(1), { files } = await overleafLocalProjects.read(id), paths = new Map(files.map(f => [f.doc, f.path]));
  const db = await new Promise(resolve => { const r = indexedDB.open('overleaf-local-history'); r.onsuccess = () => resolve(r.result); });
  const all = store => new Promise(resolve => { db.transaction(store).objectStore(store).index('project').getAll(id).onsuccess = e => resolve(e.target.result); });
  const canon = v => Array.isArray(v) ? v.map(canon) : v && typeof v === 'object' ? Object.fromEntries(Object.keys(v).sort().map(k => [k, canon(v[k])])) : v;
  const entries = (await all('entries')).map(({ id, project, doc, ...rest }) => JSON.stringify(canon({ ...rest, file: paths.get(doc) }))).sort();
  const heads = (await all('heads')).map(h => ({ path: paths.get(h.doc), digest: h.digest, spans: h.spans })).sort((a, b) => a.path.localeCompare(b.path));
  db.close(); return { entries, heads, paths: files.map(f => f.path).sort() };
});
try {
  const fixture = zip('fixture.zip', { 'main.tex': main, 'chapter.tex': chapter }); let exported, before;
  const page = await open(extension), root = 'chrome-extension://' + idOf(extension);
  await check('export: the ZIP holds the history in one reserved member and the editor does not list it', async () => {
    await importZip(page, root, fixture, 'Source');
    const type = (find, text) => editor(page).evaluate((n, [find, text]) => { const v = n.cmView.view; v.dispatch({ changes: { from: v.state.doc.toString().indexOf(find), insert: text }, userEvent: 'input.type' }); }, [find, text]);
    await type('Alpha', 'Typed '); await type('Beta', 'More '); const want = main.replace('Alpha', 'Typed Alpha').replace('Beta', 'More Beta');
    await until(async () => (await page.evaluate(async () => (await overleafLocalProjects.read(location.hash.slice(1))).files.find(f => f.path === 'main.tex').content)) === want, 'saved'); await page.waitForTimeout(400);
    // an AI-approved stretch, as an approval records it: a head with AI spans for the saved text and an entry that names the agent
    await page.evaluate(async () => {
      const id = location.hash.slice(1), { files } = await overleafLocalProjects.read(id), f = files.find(f => f.path === 'main.tex'), at = f.content.indexOf('Beta line.'), n = 'Beta line.'.length;
      const db = await new Promise(resolve => { const r = indexedDB.open('overleaf-local-history'); r.onsuccess = () => resolve(r.result); });
      await new Promise(done => { const tx = db.transaction(['heads', 'entries'], 'readwrite'), heads = tx.objectStore('heads'); heads.get([id, f.doc]).onsuccess = e => { const head = e.target.result; heads.put({ ...head, spans: [[at, 'd'], [n, 'a:Claude Code'], [f.content.length - at - n, 'd']] });
        tx.objectStore('entries').add({ project: id, doc: f.doc, path: f.path, time: Date.now(), end: Date.now(), source: { kind: 'a', agent: 'Claude Code', approver: 'You' }, state: 'saved', changes: [{ at, del: 'Beta', ins: 'Beta' }] }); }; tx.oncomplete = done; }); db.close(); });
    await page.reload(); await editor(page).waitFor({ timeout: 60000 }); assert.equal(await shown(page), want);
    before = await stored(page); assert.ok(before.heads.some(h => h.spans.some(([, k]) => k === 'a:Claude Code')), 'AI span kept on open'); assert.ok(before.entries.length >= 4, String(before.entries.length));
    exported = join(work, 'exported.zip'); await downloadProjectFile(page, 'Download as source (.zip)', exported);
    const names = execFileSync('/usr/bin/unzip', ['-Z1', exported], { encoding: 'utf8' }).split('\n').filter(Boolean).sort(); assert.deepEqual(names, [HISTORY, 'chapter.tex', 'main.tex']);
    assert.equal(execFileSync('/usr/bin/unzip', ['-p', exported, 'main.tex'], { encoding: 'utf8' }), want); const history = JSON.parse(execFileSync('/usr/bin/unzip', ['-p', exported, HISTORY], { encoding: 'utf8' }));
    assert.equal(history.entries.length, before.entries.length); assert.ok(history.authorship.every(row => typeof row.path === 'string')); assert.ok(!JSON.stringify(history).includes(`"project"`));
    await page.getByRole('button', { name: 'File', exact: true }).click(); assert.equal(await page.getByText('history.json').count(), 0); await page.keyboard.press('Escape');
  });
  await check('import: every entry and the authorship of every file come back exactly, and the member is not a project file', async () => {
    await importZip(page, root, exported, 'Round trip'); const after = await stored(page);
    assert.deepEqual(after.paths, ['chapter.tex', 'main.tex']); assert.deepEqual(after.entries, before.entries); assert.deepEqual(after.heads, before.heads);
    await page.locator('.olx-menu-wrap:has(#local-history) > button').first().click(); await page.locator('#local-history').click(); await until(async () => await page.locator('.cm-line.olx-by-a').count() === 1, 'one AI-marked line'); assert.match(await page.locator('.olx-side').innerText(), /Claude Code, approved by you/);
    await page.reload(); await editor(page).waitFor({ timeout: 60000 }); assert.deepEqual(await stored(page), after); // opening again adds and changes nothing
  });
  await check('a ZIP without history gets the single "before history" entry per file', async () => {
    await importZip(page, root, fixture, 'Plain'); const s = await stored(page), entries = s.entries.map(e => JSON.parse(e));
    assert.deepEqual(entries.map(e => [e.file, e.source.kind, e.state]).sort(), [['chapter.tex', 'b', 'saved'], ['main.tex', 'b', 'saved']]); assert.deepEqual(s.heads.map(h => h.spans.map(([, k]) => k)), [['b'], ['b']]);
  });
  const hostile = { 'not JSON': 'not json {', 'oversized': '"' + 'a'.repeat(13 * 1024 * 1024) + '"', 'wrong shape': JSON.stringify({ entries: 'x', authorship: 1 }),
    'entries for other texts': JSON.stringify({ entries: [{ doc: 'x', path: '../../etc/passwd', time: 1, end: 1, source: { kind: 'a', agent: 'Evil' }, state: 'saved', changes: [] }, { path: 'main.tex', time: 1, end: 1, source: { kind: 'z' }, state: 'saved', changes: [] }],
      authorship: [{ doc: 'x', path: 'main.tex', digest: 'f'.repeat(64), spans: [[3, 'a:Evil']] }, { path: '/etc/passwd', digest: '0', spans: [] }] }) };
  for (const [what, member] of Object.entries(hostile)) await check(`a ${what} history member is ignored: the project imports, history starts fresh`, async () => {
    await importZip(page, root, zip('h-' + what.replaceAll(' ', '-') + '.zip', { 'main.tex': main, 'chapter.tex': chapter, [HISTORY]: member }), 'Hostile ' + what); assert.equal(await shown(page), main);
    const s = await stored(page); assert.deepEqual(s.paths, ['chapter.tex', 'main.tex']); const entries = s.entries.map(e => JSON.parse(e));
    assert.ok(entries.every(e => e.source.kind === 'b' && ['main.tex', 'chapter.tex'].includes(e.file)), s.entries.join('\n')); assert.ok(s.heads.every(h => h.spans.every(([, k]) => k === 'b')));
  });
  await context.close(); await new Promise(r => setTimeout(r, 300));
  if (previous) await check('the previous app opens a ZIP made by this one; the history member is either reserved (history-aware build) or an ordinary text file', async () => {
    const old = await open(previous), oldRoot = 'chrome-extension://' + idOf(previous); await importZip(old, oldRoot, exported, 'Old app');
    assert.equal(await shown(old), main.replace('Alpha', 'Typed Alpha').replace('Beta', 'More Beta'));
    const files = await old.evaluate(async () => (await overleafLocalProjects.read(location.hash.slice(1))).files.map(f => f.path).sort()); assert.deepEqual(files.filter(path => path !== HISTORY), ['chapter.tex', 'main.tex']);
    await old.reload(); await editor(old).waitFor({ timeout: 60000 });
  });
  await check('no page errors and no network requests', async () => { assert.deepEqual(errors, []); assert.deepEqual(external, []); });
} catch (error) { failed++; console.log('FAIL - stopped:', error.message.slice(0, 600)); }
finally { await context?.close().catch(() => {}); rmSync(work, { recursive: true, force: true }); }
console.log(`${passed.length} passed, ${failed} failed`); process.exit(failed ? 1 : 0);
