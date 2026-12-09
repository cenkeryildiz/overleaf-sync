import test from 'node:test';
import assert from 'node:assert/strict';
import { gzipSync } from 'node:zlib';
import { navigation, forward, backward } from '../runtime/browser-recovery/synctex-parser.mjs';
import { call, run } from '../runtime/browser-recovery/core.mjs';
// Synthetic SyncTeX: coordinates are written in PDF points and converted to scaled points; every box sits in the page's top vertical block.
const unit = 65781.76, sp = pt => Math.round(pt * unit), near = (a, b) => assert(Math.abs(a - b) < 0.01, `${a} is not ${b}`);
const head = ['SyncTeX Version:1', 'Input:1:./main.tex', 'Input:2:./child.tex', 'X Offset:0', 'Y Offset:0', 'Content:'];
const page = (n, ...boxes) => [`{${n}`, `[1,1:0,0:${sp(500)},${sp(500)},0`, ...boxes.flatMap(b => [`(${b.file ?? 1},${b.line}:${sp(b.x)},${sp(b.y + b.h)}:${sp(b.w)},${sp(b.h)},0`,
  ...(b.records ?? []).map(([type, line, x, width]) => `${type}${b.file ?? 1},${line}:${sp(x)},${sp(b.y + b.h)}${width === undefined ? '' : ':' + sp(width)}`), ')']), ']', `}${n}`];
const gz = lines => new Uint8Array(gzipSync([...lines, 'Postamble:'].join('\n')));
const files = (...paths) => paths.map(path => ({ path, doc: true }));
const open = (lines, ...paths) => navigation(gz(lines), { main: 'main.tex' }, files(...(paths.length ? paths : ['main.tex', 'child.tex'])));

test('every record kind is read; kerns serve backward search only; offsets apply to every geometry', async () => {
  const lines = [...head.slice(0, 3), 'X Offset:65782', 'Y Offset:131563', 'Content:', ...page(1, { line: 5, x: 100, y: 200, w: 300, h: 400, records: [['x', 5, 100]] }, { file: 2, line: 7, x: 150, y: 200, w: 20, h: 10, records: [['k', 7, 150, 20]] }), ...page(2)];
  const nav = await open(lines), count = call('synctex.load', { main: 'main.tex', known: ['main.tex', 'child.tex'] }, gz(lines)).result.count;
  assert.equal(count, 2);
  const node = forward(nav, 'main.tex', 5);
  assert.equal(node.type, 'x'); near(node.x, 100 + 65782 / unit); near(node.y, 200 + 131563 / unit); near(node.height, 400); assert.equal(node.page, 1);
  assert.equal(forward(nav, 'child.tex', 7), undefined);                     // the kern is not a forward target
  assert.equal(backward(nav, 2, 1, 1), undefined);                            // page 2 has no records
});

test('malformed lines are tolerated and counted; structural markers are found after leading text', () => {
  const lines = [...head, 'x1,5:1,2', '? {1', '(1,5:1,2:3,4,5', 'g1,6:7,8', ')', ' }1'];
  const loaded = call('synctex.load', { main: 'main.tex', known: ['main.tex'] }, gz(lines)).result;
  assert.equal(loaded.count, 1); assert.equal(loaded.skipped, 1);
  assert.equal(forward({ id: loaded.id }, 'main.tex', 6).line, 6);
});

test('exact project paths: same file name in two folders, other paths and pages are refused', async () => {
  const nav = await open([...head.slice(0, 1), 'Input:1:./one/child.tex', 'Input:2:/home/web_user/project_dir/two/child.tex', ...head.slice(3),
    ...page(1, { line: 5, x: 10, y: 20, w: 30, h: 10, records: [['h', 5, 10, 30]] }), ...page(2, { file: 2, line: 7, x: 5, y: 6, w: 10, h: 10, records: [['h', 7, 5, 10]] })], 'one/child.tex', 'two/child.tex');
  const node = forward(nav, 'one/child.tex', 5);
  near(node.x, 10); near(node.y, 20); near(node.width, 30); near(node.height, 10); assert.equal(node.page, 1);
  assert.equal(forward(nav, 'child.tex', 5), undefined);
  assert.deepEqual([backward(nav, 2, 7, 8).path, backward(nav, 2, 7, 8).line], ['two/child.tex', 7]); assert.equal(backward(nav, 3, 7, 8), undefined);
  assert.equal(forward(nav, 'one/child.tex', 0), undefined); assert.equal(forward(nav, 'one/child.tex', NaN), undefined); assert.equal(backward(nav, 1, NaN, 1), undefined);
});

test('forward search joins the records of one line, prefers the nearest line and keeps reading order on ties', async () => {
  const nav = await open([...head, ...page(1, { line: 5, x: 10, y: 20, w: 100, h: 10, records: [['g', 5, 10, 20], ['g', 5, 50, 10]] }, { line: 9, x: 10, y: 40, w: 100, h: 10, records: [['g', 9, 10, 20]] })]);
  const joined = forward(nav, 'main.tex', 5); near(joined.x, 10); near(joined.width, 50); near(joined.y, 20);
  assert.equal(forward(nav, 'main.tex', 7).line, 5); assert.equal(forward(nav, 'main.tex', 8).line, 9);
});

test('backward search resolves the clicked line first and the tied word by its own line', async () => {
  // The terminal glue and the last word can share an x, tagged two source lines apart.
  const box = records => ({ line: 12, x: 0, y: 0, w: 100, h: 10, records }), at = (nav, x = 90) => backward(nav, 1, x, 5);
  const before = ['g', 10, 50], end = ['g', 12, 100], word = ['g', 10, 100];
  for (const tied of [[before, end, word], [before, word, end]]) { const r = at(await open([...head, ...page(1, box(tied))])); assert.equal(r.line, 10); near(r.x, 100); }
  const r = at(await open([...head, ...page(1, box([before, end]))])); assert.equal(r.line, 10); near(r.x, 50);
  assert.equal(at(await open([...head, ...page(1, box([before, ['g', 11, 100]]))])).line, 11);
});

test('a box without records of its own (an included graphic) resolves to the line that built it', async () => {
  const nav = await open([...head, ...page(1, { line: 9, x: 10, y: 20, w: 100, h: 50 })]);
  assert.equal(backward(nav, 1, 50, 40).line, 9); assert.equal(forward(nav, 'main.tex', 9), undefined);
});

test('handles are bounded and explicit: old indexes are evicted, dropped ones refuse lookups', async () => {
  const lines = [...head, ...page(1, { line: 5, x: 10, y: 20, w: 100, h: 10, records: [['g', 5, 10]] })], navs = [];
  for (let i = 0; i < 6; i++) navs.push(await open(lines));
  assert.throws(() => forward(navs[0], 'main.tex', 5), /no longer loaded/); assert.equal(forward(navs[5], 'main.tex', 5).line, 5);
  run('synctex.drop', { id: navs[5].id }); assert.throws(() => backward(navs[5], 1, 1, 1), /no longer loaded/);
});

test('malformed, oversized and empty navigation data is refused', async () => {
  const project = { main: 'main.tex' };
  await assert.rejects(navigation([1, 2], project, []), /Invalid navigation/);
  await assert.rejects(navigation(new Uint8Array(8 * 1024 * 1024 + 1), project, []), /Invalid navigation/);
  await assert.rejects(navigation(new Uint8Array([1, 2, 3, 4]), project, []), /could not be read/);
  await assert.rejects(navigation(new Uint8Array(gzipSync('not SyncTeX')), project, []), /Unsupported navigation/);
  await assert.rejects(navigation(new Uint8Array(gzipSync('SyncTeX Version:1\n' + 'a'.repeat(32 * 1024 * 1024) + '\nContent:\n')), project, []), /exceeds limits/);
  await assert.rejects(open([...head, ...page(1, { line: 5, x: 1, y: 1, w: 1, h: 1, records: [['g', 5, 1]] })], 'other.tex'), /No project source locations/);
  assert.throws(() => call('synctex.forward', { id: 12345, path: 'a', line: 1 }), /no longer loaded/);
});
