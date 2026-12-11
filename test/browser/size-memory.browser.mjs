// SPDX-License-Identifier: AGPL-3.0-only
import './browser-folder.mjs'; // "This Mac" folder picker for headless project creation
// SIZE-02 (b) before/after memory protocol (reusable by the Data File Viewer PDF viewer): the same synthetic fixtures, the same
// machine and the same sampling for the old and the new package. Output: one JSON line. Synthetic projects only, no network.
// Environment: PLAYWRIGHT_MODULE, LATEX_EXTENSION_PATH (the package under test), EXTENSION_CHROME_PATH,
// SIZE_PAGES (default 120), SIZE_COMPILES (default 6), SIZE_IDLE_MS (default 75000), SIZE_SAMPLE_MS (default 500), SIZE_DPR (device pixel ratio, default 1; 2 is a Retina display).
import assert from 'node:assert/strict';
import { createRequire } from 'node:module';
import { createHash } from 'node:crypto';
import { mkdtempSync, readFileSync, rmSync } from 'node:fs';
import { execFile } from 'node:child_process';
import { promisify } from 'node:util';
import { tmpdir } from 'node:os';
import { join, resolve } from 'node:path';
const { chromium } = createRequire(import.meta.url)(process.env.PLAYWRIGHT_MODULE || 'playwright');
const extension = resolve(process.env.LATEX_EXTENSION_PATH || '/Users/macc/Downloads/LaTeX_Local_Chrome_Extension');
const pages = Number(process.env.SIZE_PAGES || 120), compiles = Number(process.env.SIZE_COMPILES || 6), idleMs = Number(process.env.SIZE_IDLE_MS ?? 75000), sampleMs = Number(process.env.SIZE_SAMPLE_MS || 500);
const manifest = JSON.parse(readFileSync(join(extension, 'manifest.json')));
const id = [...createHash('sha256').update(Buffer.from(manifest.key, 'base64')).digest().subarray(0, 16)].map(byte => String.fromCharCode(97 + (byte >> 4), 97 + (byte & 15))).join('');
const run = promisify(execFile);
const root = `chrome-extension://${id}`, work = mkdtempSync(join(tmpdir(), 'latex-size-memory-'));
const marker = '--user-data-dir=' + join(work, 'profile');
// Memory of the launched browser and every descendant, in MiB. rss: resident set (ps), as in the SIZE-01 baseline; shared pages can be counted in several
// processes and macOS compresses idle pages out of it, so it can fall without any release. footprint: macOS phys_footprint (dirty + compressed), which does not.
// Asynchronous: footprint of a browser tree takes seconds, and a blocking call starves Playwright's own event loop (the editor then never opens within its timeout).
async function memoryMiB() {
  const rows = (await run('/bin/ps', ['-axo', 'pid=,ppid=,rss=,command='], { maxBuffer: 32 << 20 })).stdout.trim().split('\n')
    .map(line => { const [pid, ppid, rss, ...command] = line.trim().split(/\s+/); return [Number(pid), Number(ppid), Number(rss), command.join(' ')]; });
  const top = rows.find(([, ppid, , command]) => command.includes(marker) && !rows.some(([pid, , , parent]) => pid === ppid && parent.includes(marker)));
  if (!top) return null;
  const tree = new Set([top[0]]); let grew = true;
  while (grew) { grew = false; for (const [pid, ppid] of rows) if (tree.has(ppid) && !tree.has(pid)) { tree.add(pid); grew = true; } }
  const rss = Math.round(rows.filter(([pid]) => tree.has(pid)).reduce((sum, [, , rss]) => sum + rss, 0) / 1024);
  const text = (await run('/usr/bin/footprint', [...tree].map(String), { maxBuffer: 64 << 20 }).catch(error => error)).stdout ?? '';   // footprint exits non-zero for a process that just ended
  const unit = { KB: 1 / 1024, MB: 1, GB: 1024 };
  const fp = Math.round([...text.matchAll(/Footprint:\s+([\d.]+)\s+(KB|MB|GB)/g)].reduce((sum, m) => sum + Number(m[1]) * unit[m[2]], 0));
  return { mib: rss, fp };
}
const samples = []; let phase = 'startup', sampling = false;
const sampler = setInterval(async () => { if (sampling) return; sampling = true; const at = phase; try { const m = await memoryMiB(); if (m) samples.push({ phase: at, ...m }); } catch {} finally { sampling = false; } }, sampleMs);
const stat = (list, key) => { const v = list.map(s => s[key]).sort((a, b) => a - b); return v.length ? { n: v.length, median: v[v.length >> 1], peak: v.at(-1), last: v.length ? list.at(-1)[key] : 0 } : null; };
const stats = list => ({ rss: stat(list, 'mib'), footprint: stat(list, 'fp') });
const median = list => [...list].sort((a, b) => a - b)[list.length >> 1];

const context = await chromium.launchPersistentContext(join(work, 'profile'), { channel: 'chromium', headless: true,
  executablePath: process.env.EXTENSION_CHROME_PATH, ignoreDefaultArgs: ['--disable-extensions'], viewport: { width: 1600, height: 1000 }, deviceScaleFactor: Number(process.env.SIZE_DPR || 1),
  args: ['--disable-extensions-except=' + extension, '--load-extension=' + extension] });
const external = [], metrics = { pages };
const deadline = setTimeout(() => context.close(), 600000);
try {
  await context.route('**/*', route => { const url = route.request().url(); if (/^(https?|wss?):/.test(url)) { external.push(new URL(url).origin); return route.abort(); } return route.continue(); });
  await context.setOffline(true);
  let page = await context.newPage(); page.setDefaultTimeout(60000);
  const errors = []; page.on('pageerror', error => errors.push(error.message.slice(0, 200)));
  const visible = text => page.locator('.textLayer span').filter({ hasText: text }).first().waitFor({ timeout: 180000 });
  // Autocompile answers an edit by itself; with it off the editor offers a Recompile button instead.
  const recompile = async () => { const button = page.getByRole('button', { name: 'Recompile', exact: true }); if (await button.count()) await button.click({ timeout: 2000 }).catch(() => {}); };
  // An edit that lands while the previous compile is still being saved is refused by the editor ("already running"): repeat it, changed by a comment so autocompile fires again, then fail.
  const compiled = async (edit, text) => {
    for (let attempt = 0; ; attempt++) {
      await edit(attempt); await recompile();
      try { await page.locator('.textLayer span').filter({ hasText: text }).first().waitFor({ timeout: 60000 }); return; } catch (error) { if (attempt >= 3) throw error; }
    }
  };
  phase = 'cold-first-pdf';
  await page.goto(root + '/extension/index.html'); await page.waitForURL(root + '/recovery/project-workspace.html');
  await page.getByRole('button', { name: 'Blank project', exact: true }).click(); await page.getByRole('button', { name: 'Next', exact: true }).click(); await page.getByRole('textbox', { name: 'New local project name', exact: true }).fill('Size fixture');
  const initial = performance.now();
  await page.getByRole('button', { name: 'Create local project', exact: true }).click();
  const editor = page.getByRole('textbox', { name: /^Source Editor/ }); await editor.waitFor({ timeout: 60000 });
  await visible('Hello world.'); metrics.coldFirstPdfMs = Math.round(performance.now() - initial);
  const replace = text => editor.evaluate((node, text) => node.cmView.view.dispatch({ changes: { from: 0, to: node.cmView.view.state.doc.length, insert: text } }), text);
  const original = await page.evaluate(() => overleafLocalProjects.read(location.hash.slice(1)).then(state => state.files.find(file => file.path === 'main.tex').content));
  const warmStart = performance.now();
  await replace(original.replace('Hello world.', 'Warm marker.')); await recompile(); await visible('Warm marker.');
  metrics.warmVisibleMs = Math.round(performance.now() - warmStart);

  phase = 'large-project';
  // One source line per paragraph (SyncTeX maps a loop's expansion to the loop's last line, so no \loop).
  const sentence = 'Synthetic words fill the page so that every page holds real text, glyphs and a formula. ';
  const body = n => '\\documentclass{article}\n\\usepackage{amsmath}\n\\begin{document}\n' + Array.from({ length: pages }, (_, k) =>
    `\\section*{Page ${k + 1} (run ${n})}\n${sentence.repeat(36)}\n\\[ \\sum_{j=1}^{${k + 1}} j = \\frac{${k + 1}(${k + 1}+1)}{2} \\]\n\\clearpage\n`).join('') + '\\end{document}\n';
  const workspace = await page.evaluate(async resources => {
    const api = overleafLocalProjects, current = await api.read(location.hash.slice(1));
    return api.local(current.project.native, 'Size fixture large', resources, 'main.tex');
  }, [{ path: 'main.tex', content: body(0) }]);
  const big = performance.now();
  await page.goto(root + '/recovery/native-workspace.html#' + workspace); await page.reload();
  const editor2 = page.getByRole('textbox', { name: /^Source Editor/ }); await editor2.waitFor({ timeout: 60000 });
  await page.waitForFunction(n => document.querySelectorAll('.pdfViewer .page').length >= n && document.querySelector('.pdfViewer .page[data-page-number="1"][data-loaded="true"]'), pages, { timeout: 300000 })
    .catch(async error => { throw Error(error.message + ' ' + JSON.stringify(await page.evaluate(() => ({ status: document.querySelector('#local-status')?.textContent, pages: document.querySelectorAll('.pdfViewer .page').length })))); });
  metrics.largeFirstPdfMs = Math.round(performance.now() - big);
  const count = await page.evaluate(() => document.querySelectorAll('.pdfViewer .page').length); metrics.renderedPages = count;
  assert(count >= pages, 'Expected ' + pages + ' pages, saw ' + count);

  // Scroll end to end one page at a time; each step waits until the page in view has finished rendering.
  phase = 'scroll';
  const scrollTo = n => page.evaluate(n => new Promise(resolve => {
    const target = document.querySelector(`.pdfViewer .page[data-page-number="${n}"]`), box = target.closest('.pdfViewer').parentElement, start = performance.now();
    box.scrollTop = target.offsetTop - 8;
    const poll = () => { if (target.dataset.loaded === 'true' && target.querySelector('canvas')?.width > 0 && target.querySelector('.textLayer span')) resolve(Math.round(performance.now() - start)); else requestAnimationFrame(poll); };
    poll();
  }), n);
  const forward = [];
  for (let n = 1; n <= pages; n++) forward.push(await scrollTo(n));
  metrics.scrollForwardMedianMs = median(forward);
  phase = 'scroll-back';
  // Twelve distinct pages, more than the cached window holds: each was rendered during the scroll above, so each is shown again from scratch.
  const jumps = [];
  for (const n of [5, 35, 65, 95, 20, 50, 80, 110, 15, 45, 75, 105].map(k => Math.min(k, pages))) jumps.push({ page: n, ms: await scrollTo(n) });
  metrics.rerenderMs = jumps; metrics.rerenderMedianMs = median(jumps.map(j => j.ms));
  const live = await page.evaluate(() => ({ canvases: [...document.querySelectorAll('.pdfViewer canvas')].filter(c => c.width > 0).length, pixels: [...document.querySelectorAll('.pdfViewer canvas')].reduce((n, c) => n + c.width * c.height, 0) }));
  metrics.liveCanvases = live;

  phase = 'repeated-compiles';
  const durations = [];
  for (let n = 1; n <= compiles; n++) {
    const started = performance.now();
    await compiled(attempt => replace(body(n) + '%'.repeat(attempt)), `(run ${n})`);
    durations.push(Math.round(performance.now() - started));
  }
  metrics.compileMs = durations;
  phase = 'navigation-after';
  // Reverse SyncTeX still works after release: a double click on page 2's paragraph (source line 9) puts the cursor there.
  await scrollTo(2);
  const word = await page.locator('.pdfViewer .page[data-page-number="2"] .textLayer span').filter({ hasText: 'Synthetic' }).first().evaluate(node => {
    const text = node.firstChild, at = text.textContent.indexOf('words'), range = new Range(); range.setStart(text, at); range.setEnd(text, at + 5);
    const box = range.getBoundingClientRect(); return { x: box.x + box.width / 2, y: box.y + box.height / 2 };
  });
  await page.mouse.dblclick(word.x, word.y);
  await page.waitForFunction(() => { const view = document.querySelector('[aria-label^="Source Editor"]')?.cmView.view; return view?.state.doc.lineAt(view.state.selection.main.head).number === 9; }, null, { timeout: 15000 })
    .catch(async error => { await page.evaluate(async () => { try { const st = await overleafLocalProjects.read(location.hash.slice(1)), c = await import('/recovery/project-compile.mjs'), nav = await c.navigation(st.project.synctex, st.project, st.files); globalThis.__nav = { n: nav.length, pages: [...new Set(nav.map(x => x.page))].length, p2: nav.filter(x => x.page === 2).length, b: c.backward(nav, 2, 150, 150) }; } catch (e) { globalThis.__nav = String(e); } }); throw Error(error.message + ' ' + JSON.stringify(await page.evaluate(() => { const v = document.querySelector('[aria-label^="Source Editor"]')?.cmView.view; return { sel: v?.state.selection.main.toJSON(), line: v && v.state.doc.lineAt(v.state.selection.main.head).number, status: document.querySelector('#local-status')?.textContent, spans: document.querySelectorAll('.pdfViewer .page[data-page-number="2"] .textLayer span').length, nav: globalThis.__nav }; }))); });
  metrics.navigationAfter = true;
  phase = 'idle';
  if (idleMs) await page.waitForTimeout(idleMs);
  // The compiler may have been released while idle: a new compile must still work, and its latency (from the first keystroke) is reported.
  phase = 'scroll-after-idle';
  // Pages cached around the last views (the top of the document, where navigation clicked, and page 105) are released while idle: time to show them again.
  const afterIdle = [];
  for (const n of [3, 2, 1, 105, 104, 106].map(k => Math.min(k, pages))) afterIdle.push({ page: n, ms: await scrollTo(n) });
  metrics.rerenderAfterIdleMs = afterIdle; metrics.rerenderAfterIdleMedianMs = median(afterIdle.map(j => j.ms));
  phase = 'compile-after-idle';
  const after = performance.now();
  await editor2.press('End'); await editor2.pressSequentially(' ');   // a real keystroke first, as typing is what precedes an autocompile
  await compiled(attempt => replace(body(99) + '%'.repeat(attempt)), '(run 99)');
  metrics.compileAfterIdleMs = Math.round(performance.now() - after);
  phase = 'done';
  clearInterval(sampler);
  const byPhase = {}; for (const name of new Set(samples.map(s => s.phase))) byPhase[name] = stats(samples.filter(s => s.phase === name));
  metrics.rss = { all: stats(samples), byPhase };
  metrics.rss.idleSeries = samples.filter(s => s.phase === 'idle').map(s => [s.mib, s.fp]);   // [rss, footprint] about every 2 s: shows when memory is given back
  assert.deepEqual(external, []); assert.deepEqual(errors, []);
  console.log(JSON.stringify(metrics));
} finally { clearInterval(sampler); clearTimeout(deadline); await context.close().catch(() => {}); rmSync(work, { recursive: true, force: true, maxRetries: 10, retryDelay: 500 }); }
