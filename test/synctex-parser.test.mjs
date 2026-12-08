import test from 'node:test';
import assert from 'node:assert/strict';
import { parseSyncTex } from '../runtime/browser-recovery/synctex-parser.mjs';
const unit = 65781.76, head = 'SyncTeX Version:1\nInput:1:/p/main.tex\nInput:2:/p/child.tex\nX Offset:65782\nY Offset:131563\nContent:';
test('every record kind is parsed, and plain element lines skip the structural patterns', () => {
  const data = parseSyncTex([head, '{1', '[1,1:0,0:6578176,6578176,0', '(1,5:100,200:300,400,50', 'x1,5:100,200', 'k2,7:150,200:20', ')', ']', '}1', '{2', '}2'].join('\n'));
  assert.equal(data.numberPages, 2); assert.deepEqual(Object.keys(data.pages), ['1', '2']);
  assert.equal(data.offset.x, 65782 / unit); assert.equal(data.offset.y, 131563 / unit);
  assert.equal(data.hBlocks.length, 1); assert.equal(data.hBlocks[0].line, 5);
  assert.deepEqual(Object.keys(data.blockNumberLine).sort(), ['/p/child.tex', '/p/main.tex']);
  const [x] = data.blockNumberLine['/p/main.tex'][5][1], [k] = data.blockNumberLine['/p/child.tex'][7][1];
  assert.equal(x.type, 'x'); assert.equal(x.parent, data.hBlocks[0]); assert.equal(k.width, 20 / unit);
});
test('structural markers are still found after leading text, and malformed lines are tolerated as before', () => {
  const logs = [], log = console.log; console.log = text => logs.push(text);
  try {
    const data = parseSyncTex([head, 'x1,5:1,2', '? {1', '(1,5:1,2:3,4,5', 'g1,6:7,8', ')', ' }1'].join('\n'));
    assert.equal(data.numberPages, 1); assert.equal(Object.keys(data.pages).length, 1);
    assert.equal(data.blockNumberLine['/p/main.tex'][6][1].length, 1);
    assert.equal(logs.length, 1); assert.match(logs[0], /parse error at line 6/);
  } finally { console.log = log; }
  assert.equal(parseSyncTex(undefined).numberPages, 0);
});
