// SPDX-License-Identifier: AGPL-3.0-only
// SIZE-02 (b): idle release of the PDF preview's pages/document and of the compiler worker.
import test from 'node:test';
import assert from 'node:assert/strict';
import vm from 'node:vm';
import { readFileSync } from 'node:fs';
import { releaseIdle, releasePdfViewer } from '../runtime/chrome-extension/pdf-release.mjs';

const anchors = ['this.linkService.setViewer(this.viewer),this.pdfCachingTransportFactory=be()}', 'const o=()=>{this.viewer.setDocument(e),this.linkService.setDocument(e)}'];
test('the viewer patch applies once to the pinned anchors and refuses an unknown viewer', () => {
  const source = 'A' + anchors[0] + 'B' + anchors[1] + 'C', patched = releasePdfViewer(source);
  assert(patched.includes('renderingQueue.onIdle=()=>(' + releaseIdle) && patched.includes('old.cleanup(!0)'));
  assert.equal(releasePdfViewer(patched), patched);
  assert.throws(() => releasePdfViewer('A' + anchors[0] + 'C'), /Unknown PDF viewer/);
  assert.throws(() => releasePdfViewer(source + anchors[0]), /Unknown PDF viewer/);
});

test('idle release destroys only cached pages outside the visible window and cleans up the document', async () => {
  const destroyed = [], cleaned = [], page = id => ({ id, destroy: () => destroyed.push(id) });
  const viewer = { _getVisiblePages: () => ({ ids: new Set([4, 5]) }), getCachedPageViews: () => new Set([2, 3, 4, 5, 6].map(page)),
    pdfDocument: { cleanup: keep => { cleaned.push(keep); return Promise.resolve(); } } };
  vm.runInNewContext(releaseIdle)(viewer);
  assert.deepEqual(destroyed, [2, 3, 6]); assert.deepEqual(cleaned, [true]);
  vm.runInNewContext(releaseIdle)({ ...viewer, pdfDocument: { cleanup: () => Promise.reject(Error('page is rendering')) } });   // a refused cleanup is not an error
  vm.runInNewContext(releaseIdle)({ ...viewer, pdfDocument: undefined });
});

async function compiler() {
  const timers = new Map(); let next = 1, now = 0; const events = [];
  const context = vm.createContext({ performance: { mark() {} }, atob, Uint8Array,
    setTimeout: (fn, ms) => { timers.set(next, { fn, at: now + ms }); return next++; }, clearTimeout: id => timers.delete(id) });
  const sdk = new vm.SyntheticModule(['BusyTexRunner', 'PdfLatex', 'XeLatex', 'LuaLatex'], function () {
    this.setExport('BusyTexRunner', class { constructor() { events.push('start'); } initialize() { return Promise.resolve(); } terminate() { events.push('terminate'); } });
    for (const name of ['PdfLatex', 'XeLatex', 'LuaLatex']) this.setExport(name, class { compile() { return Promise.resolve({ success: true, pdf: 1, synctex: 1, logs: [] }); } });
  }, { context });
  const parser = new vm.SyntheticModule(['navigation', 'forward', 'backward'], function () { for (const name of ['navigation', 'forward', 'backward']) this.setExport(name, () => null); }, { context });
  const module = new vm.SourceTextModule(readFileSync(new URL('../runtime/browser-recovery/project-compile.mjs', import.meta.url), 'utf8'), { context });
  await module.link(name => name.includes('synctex') ? parser : sdk); await module.evaluate();
  const advance = ms => { now += ms; for (const [id, timer] of [...timers]) if (timer.at <= now) { timers.delete(id); timer.fn(); } };
  return { ...module.namespace, events, timers, advance };
}

test('the compiler worker is terminated after the idle period and restarts for the next compile', async () => {
  const { LocalCompiler, COMPILER_IDLE_MS, events, timers, advance } = await compiler(), local = new LocalCompiler();
  const run = () => local.compile({ id: 'p', main: 'main.tex', compiler: 'pdflatex' }, [{ path: 'main.tex', content: 'x' }], () => {}, new AbortController().signal);
  await run(); assert.deepEqual(events, ['start']); assert.equal(timers.size, 1);
  advance(COMPILER_IDLE_MS - 1); assert.deepEqual(events, ['start']);
  await run(); advance(COMPILER_IDLE_MS - 1); assert.deepEqual(events, ['start'], 'a compile restarts the idle period');
  advance(1); assert.deepEqual(events, ['start', 'terminate']); assert.equal(local.runner, undefined);
  await run(); assert.deepEqual(events, ['start', 'terminate', 'start']);
  local.warm(); advance(COMPILER_IDLE_MS); assert.deepEqual(events.slice(-1), ['terminate'], 'a warm-up with no compile is released too');
});

test('the idle timer never fires during a compile and a stop leaves no timer', async () => {
  const { LocalCompiler, COMPILER_IDLE_MS, events, timers, advance } = await compiler(), local = new LocalCompiler();
  let release; const gate = new Promise(resolve => { release = resolve; });
  local.warm = () => { local.runner ||= { terminate: () => events.push('terminate') }; local.rest(); return gate; };
  const pending = local.compile({ id: 'p', main: 'main.tex', compiler: 'pdflatex' }, [{ path: 'main.tex', content: 'x' }], () => {}, new AbortController().signal);
  advance(COMPILER_IDLE_MS + 30000); assert.deepEqual(events, []);   // still below the two-minute compile deadline
  release(); await pending.catch(() => {}); local.stop(); assert.equal(timers.size, 0);
});
