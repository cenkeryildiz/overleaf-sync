// SPDX-License-Identifier: AGPL-3.0-only
// AG-01..AG-04 and AG-07 for a project nobody shares: the real agent helper (MCP over stdio, socket, native messaging) and the real
// editor, offline, in a disposable profile and home. Synthetic project only.
//   PLAYWRIGHT_MODULE=<playwright> EXTENSION_CHROME_PATH=<Chromium> LATEX_EXTENSION_PATH=<built extension> LATEX_AGENT_HELPER=<latex-local-agent>
//   [LATEX_PREVIOUS_EXTENSION=<older build>] node test/browser/agents.browser.mjs
import assert from 'node:assert/strict';
import { createRequire } from 'node:module';
import { createHash } from 'node:crypto';
import { spawn } from 'node:child_process';
import { createInterface } from 'node:readline';
import { mkdtempSync, mkdirSync, readFileSync, readdirSync, writeFileSync, rmSync } from 'node:fs';
import { join, resolve } from 'node:path';
const { chromium } = createRequire(import.meta.url)(process.env.PLAYWRIGHT_MODULE || 'playwright');
const extension = resolve(process.env.LATEX_EXTENSION_PATH), helper = resolve(process.env.LATEX_AGENT_HELPER), previous = process.env.LATEX_PREVIOUS_EXTENSION;
const id = [...createHash('sha256').update(Buffer.from(JSON.parse(readFileSync(join(extension, 'manifest.json'))).key, 'base64')).digest().subarray(0, 16)].map(b => String.fromCharCode(97 + (b >> 4), 97 + (b & 15))).join('');
const root = `chrome-extension://${id}`, work = mkdtempSync('/tmp/lla-'), sockets = join(work, 'Library/Application Support/LaTeX Local/agent'); // short: a socket path has at most 103 bytes
mkdirSync(join(work, 'profile/NativeMessagingHosts'), { recursive: true });
writeFileSync(join(work, 'profile/NativeMessagingHosts/com.cenker.latex_agent.json'), JSON.stringify({ name: 'com.cenker.latex_agent', description: 'test', path: helper, type: 'stdio', allowed_origins: [root + '/'] }));
const launch = path => chromium.launchPersistentContext(join(work, 'profile'), { channel: 'chromium', headless: true, executablePath: process.env.EXTENSION_CHROME_PATH, ignoreDefaultArgs: ['--disable-extensions'], env: { ...process.env, HOME: work },
  viewport: { width: 1500, height: 900 }, args: ['--disable-extensions-except=' + path, '--load-extension=' + path] });

function agent(name) {
  const child = spawn(helper, ['mcp'], { env: { HOME: work, PATH: '/usr/bin:/bin' }, stdio: ['pipe', 'pipe', 'inherit'] }), waits = new Map(); let next = 1;
  createInterface({ input: child.stdout }).on('line', line => { const m = JSON.parse(line); waits.get(m.id)?.(m); waits.delete(m.id); }); // anything but protocol messages throws here
  const request = (method, params) => new Promise((resolve, reject) => { const id = next++, clock = setTimeout(() => reject(Error(`${method} ${params?.name ?? ''}: no answer`)), 60000); waits.set(id, m => { clearTimeout(clock); resolve(m); }); child.stdin.write(JSON.stringify({ jsonrpc: '2.0', id, method, params }) + '\n'); });
  return { child, request, async call(tool, args = {}) { const { result, error } = await request('tools/call', { name: tool, arguments: args }); if (error) return { error: error.message };
    const [first, second] = result.content; if (result.isError) return { error: first.text }; if (first.type === 'image') return { image: first.data, text: second.text };
    try { return { value: JSON.parse(first.text), text: first.text }; } catch { return { value: first.text, text: first.text }; } }, start: () => request('initialize', { protocolVersion: '2025-06-18', clientInfo: { name } }) };
}
let failed = 0, context; const passed = [];
const check = async (name, run) => { try { await run(); passed.push(name); console.log('ok -', name); } catch (error) { failed++; console.log('FAIL -', name, '\n    ', String(error.message).slice(0, 700).replaceAll('\n', '\n      ')); } };
const errors = [], external = [];
const until = async (test, what, ms = 15000) => { const end = Date.now() + ms; for (;;) { if (await Promise.resolve(test()).catch(() => false)) return; if (Date.now() > end) throw Error('Timed out: ' + what); await new Promise(r => setTimeout(r, 60)); } };
const watch = page => { page.setDefaultTimeout(15000); page.on('pageerror', error => errors.push(error.message.slice(0, 200))); return page; };
const editor = page => page.getByRole('textbox', { name: /^Source Editor/ });
const shown = page => editor(page).evaluate(n => n.cmView.view.state.doc.toString());
const stored = (page, path = 'main.tex') => page.evaluate(async path => (await overleafLocalProjects.read(location.hash.slice(1))).files.find(f => f.path === path)?.content, path);
const type = (page, find, text, offset = 0) => editor(page).evaluate((n, [find, text, offset]) => { const v = n.cmView.view, at = v.state.doc.toString().indexOf(find) + offset; v.dispatch({ changes: { from: at, insert: text }, userEvent: 'input.type' }); }, [find, text, offset]);
const put = (page, text) => editor(page).evaluate((n, text) => n.cmView.view.dispatch({ changes: { from: 0, to: n.cmView.view.state.doc.length, insert: text } }), text);
const saved = (page, text, path) => until(async () => await stored(page, path) === text, 'saved text');
const settings = async page => { await page.locator('button[aria-label="Settings"], .ide-rail-tab-link:has-text("settings")').last().click(); await page.getByRole('tab', { name: 'This computer' }).click(); const s = page.getByRole('switch', { name: 'Agent access for this project' }); await s.waitFor(); return s; };
const turn = async (page, on) => { const s = await settings(page); await page.waitForTimeout(300); if ((await s.getAttribute('aria-checked') === 'true') !== on) await s.click(); await until(async () => (await s.getAttribute('aria-checked') === 'true') === on, 'switch'); await page.keyboard.press('Escape'); await page.waitForTimeout(400); };
const buttons = (page, word) => page.locator('.cm-editor .olx-suggest').getByRole('button', { name: new RegExp('^' + word) });
const panel = async page => { await page.locator('.olx-suggest-button').click(); await page.getByRole('menuitem', { name: 'Show all' }).click(); return page.locator('.olx-side'); };
const records = page => page.evaluate(() => new Promise(resolve => { const r = indexedDB.open('overleaf-local-history'); r.onsuccess = () => { const tx = r.result.transaction(['entries', 'heads', 'pending', 'suggestions']), out = {}; for (const s of ['entries', 'heads', 'pending', 'suggestions']) tx.objectStore(s).getAll().onsuccess = e => { out[s] = e.target.result; }; tx.oncomplete = () => { r.result.close(); resolve(out); }; }; }));
const base = '\\documentclass{article}\n\\begin{document}\nAlpha line. Türkçe ğüş 😀 𝔛\n\nBeta line.\n\nGamma line.\n\\end{document}\n';
const read = async (a, path = 'main.tex') => { const r = await a.call('read_file', { path }); assert.ok(r.text && !r.error, JSON.stringify(r)); return { version: r.text.match(/version (\w+)/)[1], body: r.text.slice(r.text.indexOf('\n') + 1).split('\n').map(l => l.slice(l.indexOf('\t') + 1)).join('\n') }; };
const suggest = async (a, edits, path = 'main.tex') => a.call('suggest_edit', { path, version: (await read(a, path)).version, edits: edits.map(([old_text, new_text, replace_all]) => ({ old_text, new_text, ...(replace_all ? { replace_all } : {}) })) });
const dead = setTimeout(() => { console.log('FAIL - time limit'); process.exit(3); }, 420000);
const one = agent('Claude Code'), two = agent('Codex');
try {
  context = await launch(extension);
  await context.route('**/*', route => { if (/^(https?|wss?):/.test(route.request().url())) { external.push(route.request().url().slice(0, 80)); return route.abort(); } return route.continue(); }); await context.setOffline(true);
  const page = watch(await context.newPage()); await one.start(); await two.start();
  await page.goto(root + '/extension/index.html'); await page.waitForURL(/project-workspace/);
  await page.getByRole('textbox', { name: 'New local project name', exact: true }).fill('Agents'); await page.getByRole('button', { name: 'Create local project', exact: true }).click();
  await editor(page).waitFor({ timeout: 60000 }); await page.locator('.textLayer span').filter({ hasText: 'Hello world.' }).first().waitFor({ timeout: 120000 });
  await page.locator('button.compile-dropdown-toggle').click(); await page.getByRole('menuitem', { name: 'Off', exact: true }).click();
  await put(page, base); await saved(page, base);

  await check('off: no socket, nothing readable, tools still listed', async () => {
    assert.equal((await one.request('tools/list')).result.tools.length, 14); assert.deepEqual((await one.call('list_projects')).value.projects, []); assert.match((await one.call('read_file', { path: 'main.tex' })).error, /turn on agent access/);
    let files = []; try { files = readdirSync(sockets); } catch {} assert.deepEqual(files, []);
  });
  await turn(page, true);
  await check('on: reads equal the editor, unsaved typing and supplementary characters included', async () => {
    await type(page, 'Alpha', 'Yeni 𝔜 '); const r = await read(one); assert.equal(r.body, await shown(page)); assert.equal((await one.call('list_projects')).value.projects[0].name, 'Agents');
    await saved(page, await shown(page)); const s = await one.call('search', { query: 'ğüş' }); assert.equal(s.value.matches[0].line, 3); assert.match((await one.call('search', { query: '(', regex: true })).error, /Invalid regular/);
  });
  await check('a runaway search pattern is stopped and the editor stays usable', async () => {
    await put(page, 'a'.repeat(40) + '!\n' + base); const t = Date.now(), r = await one.call('search', { query: '^(a+)+$', regex: true }); assert.match(r.error ?? '', /too long/); assert.ok(Date.now() - t < 6000); await put(page, base); await saved(page, base);
  });
  await check('long files come in parts that join to the whole', async () => {
    const long = Array.from({ length: 5000 }, (_, i) => `% line ${i} 😀`).join('\n'); await put(page, long); await saved(page, long); let from = 1, all = [];
    for (let i = 0; i < 10; i++) { const r = (await one.call('read_file', { path: 'main.tex', from_line: from })).text; all.push(...r.slice(r.indexOf('\n') + 1).split('\n').map(l => l.slice(l.indexOf('\t') + 1))); const more = r.split('\n')[0].match(/from_line (\d+)/); if (!more) break; from = Number(more[1]); }
    assert.equal(all.join('\n'), long); await put(page, base); await saved(page, base);
  });
  await check('bad requests are refused with nothing suggested', async () => {
    const { version } = await read(one), edit = (edits, extra = {}) => one.call('suggest_edit', { path: 'main.tex', version, edits, ...extra });
    assert.match((await edit([{ old_text: 'nope', new_text: 'x' }])).error, /not in the file/); assert.match((await edit([{ old_text: ' line.', new_text: 'x' }])).error, /more than once/); assert.match((await edit([{ old_text: 'Beta', new_text: 'B' }], { version: '0' })).error, /changed since/);
    assert.match((await edit([{ old_text: 'Beta line', new_text: 'x' }, { old_text: 'line.\n\nGamma', new_text: 'y' }])).error, /overlap/i);
    for (const path of ['../x.tex', '/etc/passwd', 'a\u0000b', 'a//b', 'C:\\x']) assert.ok((await one.call('suggest_create', { path, content: 'x' })).error, path);
    assert.match((await one.call('suggest_delete', { path: 'main.tex', version })).error, /main file/); assert.match((await one.call('suggest_create', { path: 'main.tex', content: '' })).error, /in use/); assert.ok((await one.call('run_shell')).error); assert.deepEqual((await one.call('list_suggestions')).value.suggestions, []);
  });
  await check('nothing changes before approval; approve, undo in one step, redo; reject; withdraw; own suggestions only', async () => {
    const r = await suggest(one, [['Beta line.', 'Beta by AI 😀.']]); assert.ok(r.value.suggestion, JSON.stringify(r)); await buttons(page, 'Approve').first().waitFor(); assert.equal(await shown(page), base); assert.equal(await stored(page), base);
    await buttons(page, 'Approve').first().click(); const after = base.replace('Beta line.', 'Beta by AI 😀.'); await saved(page, after); assert.equal(await shown(page), after);
    await editor(page).focus(); await page.keyboard.press('Meta+z'); await until(async () => await shown(page) === base, 'undo'); await page.keyboard.press('Meta+Shift+z'); await until(async () => await shown(page) === after, 'redo'); await saved(page, after); await put(page, base); await saved(page, base);
    const mine = await suggest(one, [['Gamma', 'G']]); assert.ok((await two.call('withdraw_suggestion', { suggestion: mine.value.suggestion })).error); assert.deepEqual((await two.call('list_suggestions')).value.suggestions, []);
    assert.equal((await one.call('withdraw_suggestion', { suggestion: mine.value.suggestion })).value.state, 'withdrawn'); await until(async () => await buttons(page, 'Approve').count() === 0, 'withdrawn from the text');
    await suggest(two, [['Gamma', 'G']]); await buttons(page, 'Reject').first().click(); await until(async () => await buttons(page, 'Approve').count() === 0, 'rejected'); assert.equal(await shown(page), base); assert.equal((await two.call('list_suggestions')).value.suggestions[0].state, 'rejected');
  });
  await check('typing before, beside and inside a suggestion; overlapping suggestions', async () => {
    await suggest(one, [['Beta line.', 'BETA']]); await type(page, 'Alpha', 'before '); await type(page, 'Beta line.', 'L', 0); await type(page, 'Beta line.', 'R', 10); await buttons(page, 'Approve').first().click();
    const want = base.replace('Alpha', 'before Alpha').replace('Beta line.', 'LBETAR'); await until(async () => await shown(page) === want, 'beside: ' + JSON.stringify(await shown(page))); await saved(page, want);
    await suggest(one, [['Gamma line.', 'GAMMA']]); await type(page, 'Gamma line', 'x', 3); await until(async () => await buttons(page, 'Approve').count() === 0, 'outdated'); assert.equal((await one.call('list_suggestions')).value.suggestions.at(-1).state, 'outdated');
    await put(page, base); await saved(page, base); await suggest(one, [['Beta line.', 'ONE']]); await suggest(two, [['line.\n\nGamma', 'TWO']]); await until(async () => await buttons(page, 'Approve').count() === 2, 'two shown'); await buttons(page, 'Approve').first().click(); await until(async () => await buttons(page, 'Approve').count() === 0, 'other outdated'); assert.equal(await shown(page), base.replace('Beta line.', 'ONE')); await put(page, base); await saved(page, base);
  });
  await check('200 suggestions, approve all, exact text', async () => {
    const many = Array.from({ length: 200 }, (_, i) => `word${String(i).padStart(3, '0')}x`).join('\n') + '\n'; await put(page, many); await saved(page, many); const { version } = await read(one);
    for (let i = 0; i < 200; i += 2) { const r = await one.call('suggest_edit', { path: 'main.tex', version, edits: [i, i + 1].map(n => ({ old_text: `word${String(n).padStart(3, '0')}x`, new_text: `w${n}${'é'.repeat(n % 3)}` })) }); assert.ok(r.value?.suggestion, JSON.stringify(r)); }
    await until(async () => (await page.locator('.olx-count').textContent()) === '200', 'count'); await page.locator('.olx-suggest-button').click(); await page.getByRole('menuitem', { name: 'Approve all' }).click();
    const want = Array.from({ length: 200 }, (_, i) => `w${i}${'é'.repeat(i % 3)}`).join('\n') + '\n'; await until(async () => await shown(page) === want, 'all applied', 40000); await saved(page, want); await put(page, base); await saved(page, base);
  });
  await check('files: create, edit unopened, rename, delete; History tells them apart', async () => {
    const approveAll = async () => { await page.locator('.olx-suggest-button').click(); await page.getByRole('menuitem', { name: 'Approve all' }).click(); await until(async () => !await page.locator('.olx-suggest-button').isVisible(), 'all approved'); };
    await one.call('suggest_create', { path: 'sections/two.tex', content: 'Second file.\nMore.\n' }); assert.equal(await stored(page, 'sections/two.tex'), undefined); const side = await panel(page); await side.getByRole('button', { name: /^Approve/ }).first().click(); await saved(page, 'Second file.\nMore.\n', 'sections/two.tex'); await page.keyboard.press('Escape');
    await suggest(one, [['Second', '2nd'], ['More.', 'Less 😀.']], 'sections/two.tex'); await approveAll(); await saved(page, '2nd file.\nLess 😀.\n', 'sections/two.tex');
    await one.call('suggest_rename', { path: 'sections/two.tex', to: 'sections/three.tex' }); await approveAll(); await saved(page, '2nd file.\nLess 😀.\n', 'sections/three.tex');
    const { version } = await read(one, 'sections/three.tex'); await one.call('suggest_delete', { path: 'sections/three.tex', version }); await approveAll(); await until(async () => await stored(page, 'sections/three.tex') === undefined, 'deleted');
    const entries = (await records(page)).entries.filter(e => e.path?.startsWith('sections/')); assert.deepEqual(entries.map(e => [e.event ?? 'edit', e.source.kind]), [['created', 'a'], ['edit', 'a'], ['renamed', 'a'], ['deleted', 'a']]);
  });
  await check('every character keeps its source while typing and approvals mix fast', async () => {
    await put(page, ''); await saved(page, ''); await put(page, '[0][1][2][3][4][5][6][7][8][9]\n'); await saved(page, '[0][1][2][3][4][5][6][7][8][9]\n');
    for (let i = 0; i < 10; i++) { await type(page, `[${i}]`, `t${i}`); const r = await suggest(one, [[`[${i}]`, `<AI${i}>`]]); assert.ok(r.value?.suggestion, JSON.stringify(r)); await buttons(page, 'Approve').first().waitFor(); await type(page, `[${i}]`, 'L'); await buttons(page, 'Approve').first().click(); await type(page, `<AI${i}>`, 'R', `<AI${i}>`.length); }
    const want = Array.from({ length: 10 }, (_, i) => `t${i}L<AI${i}>R`).join('') + '\n'; await until(async () => await shown(page) === want, JSON.stringify(await shown(page))); await saved(page, want); await page.waitForTimeout(500);
    const doc = await page.evaluate(async () => (await overleafLocalProjects.read(location.hash.slice(1))).files.find(f => f.path === 'main.tex').doc), head = (await records(page)).heads.find(h => h.doc === doc), keys = head.spans.flatMap(([n, k]) => Array(n).fill(k));
    const oracle = [...want].map(() => 'd'); for (const m of want.matchAll(/<AI\d>/g)) oracle.fill('a:Claude Code', m.index, m.index + m[0].length); assert.deepEqual(keys, oracle);
    await page.locator('#local-history').click(); await until(async () => await page.locator('.cm-line.olx-by-a').count() === 1, 'line mark'); await page.getByRole('button', { name: 'AI only' }).click(); await page.waitForTimeout(400); assert.ok((await page.locator('.olx-origin').evaluateAll(n => n.map(x => x.dataset.kind))).every(k => k === 'a')); await page.keyboard.press('Escape'); await until(async () => await page.locator('.cm-line.olx-by').count() === 0, 'marks gone');
    await put(page, base); await saved(page, base);
  });
  await check('compile, errors in two files, fix by approval, stale PDF, locate, one compile at a time', async () => {
    const plain = base.replace(' Türkçe ğüş 😀 𝔛', ''); await put(page, plain); await saved(page, plain); assert.equal((await one.call('compile')).value.success, true); const pdf = await one.call('view_pdf', { page: 1 }); assert.ok(Buffer.from(pdf.image, 'base64').subarray(1, 4).toString() === 'PNG'); assert.match(pdf.text, /Beta line/);
    const at = (await one.call('locate', { path: 'main.tex', line: 5 })).value; assert.deepEqual((await one.call('locate', { page: at.page, x: at.x + 10, y: at.y + 2 })).value, { path: 'main.tex', line: 5 });
    await one.call('suggest_create', { path: 'part.tex', content: 'Part \\wrongone here.\n' }); await page.locator('.olx-suggest-button').click(); await page.getByRole('menuitem', { name: 'Approve all' }).click(); await saved(page, 'Part \\wrongone here.\n', 'part.tex');
    const broken = plain.replace('Beta line.', '\\input{part}'); await put(page, broken); await saved(page, broken); assert.match((await one.call('view_pdf')).text, /older than the source/); assert.match((await one.call('locate', { path: 'main.tex', line: 5 })).error, /older/);
    let r = (await one.call('compile')).value; assert.equal(r.success, false); assert.deepEqual([r.errors[0].file, r.errors[0].line], ['part.tex', 1], JSON.stringify(r.errors));
    await suggest(one, [[' \\wrongone', '']], 'part.tex'); assert.equal((await one.call('compile')).value.success, false, 'not before approval'); await page.locator('.olx-suggest-button').click(); await page.getByRole('menuitem', { name: 'Approve all' }).click(); await saved(page, 'Part here.\n', 'part.tex');
    assert.deepEqual((await Promise.all([one.call('compile'), two.call('compile')])).map(x => x.value?.success), [true, true]); assert.match((await one.call('view_pdf')).text, /Part here/); await put(page, base); await saved(page, base);
  });
  await check('a second tab of the project cannot be confused with the first', async () => {
    const other = watch(await context.newPage()); await other.goto(page.url()); await editor(other).waitFor({ timeout: 60000 }); await turn(other, true); assert.match((await one.call('read_file', { path: 'main.tex' })).error ?? '', /Several|several tabs/); await other.close(); await until(() => readdirSync(sockets).length === 1, 'its socket is gone'); assert.ok((await read(one)).body);
  });
  await check('waiting suggestions survive a reload, agent access does not', async () => {
    await suggest(one, [['Gamma line.', 'GAMMA']]); await page.waitForTimeout(600); await page.reload(); await editor(page).waitFor({ timeout: 60000 }); await until(() => readdirSync(sockets).length === 0, 'socket gone'); assert.ok((await one.call('read_file', { path: 'main.tex' })).error);
    await buttons(page, 'Approve').first().waitFor(); await buttons(page, 'Approve').first().click(); const want = base.replace('Gamma line.', 'GAMMA'); await saved(page, want); await page.waitForTimeout(400); assert.equal((await records(page)).suggestions.length, 0); await put(page, base); await saved(page, base);
  });
  await check('a crash before the text was saved shows "not saved"; outside changes show unknown origin', async () => {
    await page.evaluate(async () => { const { project, files } = await overleafLocalProjects.read(location.hash.slice(1)), f = files.find(f => f.path === 'main.tex'), hex = async t => [...new Uint8Array(await crypto.subtle.digest('SHA-256', new TextEncoder().encode(t)))].map(b => b.toString(16).padStart(2, '0')).join('');
      const before = await hex(f.content), after = await hex(f.content + 'lost'); await new Promise(done => { const r = indexedDB.open('overleaf-local-history'); r.onsuccess = () => { const tx = r.result.transaction('pending', 'readwrite'); tx.objectStore('pending').add({ project: project.id, doc: f.doc, path: f.path, time: Date.now(), before, after, parts: [{ source: { kind: 'a', agent: 'X' }, changes: [{ at: 0, del: '', ins: 'lost' }] }], spans: [] }); tx.oncomplete = () => { r.result.close(); done(); }; }; }); });
    await page.reload(); await editor(page).waitFor({ timeout: 60000 }); let r = await records(page); assert.equal(r.pending.length, 0); assert.equal(r.entries.at(-1).state, 'not saved');
    await page.evaluate(async () => { const { files } = await overleafLocalProjects.read(location.hash.slice(1)), f = files.find(f => f.path === 'part.tex'); await overleafLocalProjects.save(f, 'changed elsewhere\n'); }); await page.reload(); await editor(page).waitFor({ timeout: 60000 }); r = await records(page); assert.equal(r.entries.at(-1).source.kind, 'u'); assert.equal(r.entries.at(-1).path, 'part.tex');
  });
  await check('history storage failure: text still saves, AI approval is refused, nothing is lost', async () => {
    await turn(page, true); await suggest(one, [['Gamma line.', 'GAMMA']]); await buttons(page, 'Approve').first().waitFor();
    await page.evaluate(() => { const real = IDBObjectStore.prototype.put; IDBObjectStore.prototype.put = function (...a) { if (this.name === 'pending') throw new DOMException('Synthetic quota failure', 'QuotaExceededError'); return real.apply(this, a); }; });
    await type(page, 'Alpha', 'Kept '); const kept = base.replace('Alpha', 'Kept Alpha'); await saved(page, kept); await buttons(page, 'Approve').first().click(); await page.waitForTimeout(800); assert.equal(await shown(page), kept); assert.match(await page.locator('#local-status').textContent(), /History is not being recorded/);
    await page.reload(); await editor(page).waitFor({ timeout: 60000 }); assert.equal(await stored(page), kept); await put(page, base); await saved(page, base);
  });
  await check('response time on a 200 KB file', async () => {
    await turn(page, true); const big = 'Some ordinary words in a line of text.\n'.repeat(5200) + 'UNIQUE\n'; await put(page, big); await saved(page, big); const times = []; let r; for (let i = 0; i < 20; i++) { const t = performance.now(); r = await one.call('read_file', { path: 'main.tex', from_line: 5190 }); times.push(performance.now() - t); } const { version } = { version: r.text.match(/version (\w+)/)[1] }, s = []; for (let i = 0; i < 20; i++) { const t = performance.now(); const x = await one.call('suggest_edit', { path: 'main.tex', version, edits: [{ old_text: 'UNIQUE', new_text: 'U' + i }] }); s.push(performance.now() - t); assert.ok(x.value, JSON.stringify(x)); await one.call('withdraw_suggestion', { suggestion: x.value.suggestion }); }
    const p95 = list => Math.round(list.sort((a, b) => a - b)[18]); console.log(`     read p95 ${p95(times)} ms, suggest p95 ${p95(s)} ms`); await put(page, base); await saved(page, base);
  });
  await check('turned off: socket gone, calls refused', async () => { await page.locator('.olx-agent-on').click(); await until(() => readdirSync(sockets).length === 0, 'socket'); assert.ok((await one.call('list_files')).error); });
  if (previous) await check('the previous app still opens the project with the same text', async () => {
    const url = page.url(); await context.close(); context = await launch(resolve(previous)); const old = watch(await context.newPage()); await old.goto(url); await editor(old).waitFor({ timeout: 60000 }); assert.equal(await shown(old), base);
  });
  await check('no page errors and no network requests', async () => { assert.deepEqual(errors, []); assert.deepEqual(external, []); });
} catch (error) { failed++; console.log('FAIL - stopped:', error.message.slice(0, 600)); }
finally { clearTimeout(dead); one.child.kill(); two.child.kill(); await context?.close().catch(() => {}); rmSync(work, { recursive: true, force: true }); }
console.log(`${passed.length} passed, ${failed} failed`); process.exit(failed ? 1 : 0);
