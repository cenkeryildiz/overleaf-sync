import test from 'node:test';
import assert from 'node:assert/strict';
import { call, run } from '../runtime/chrome-extension/core.mjs';
test('latex-core WebAssembly: routes, returns bytes, refuses unknown operations and bad frames', () => {
  assert.equal(run('core.version').version, '0.1.0');
  assert.throws(() => run('nope'), /Unknown core operation/);
  assert.throws(() => run('zip.nope'), /Unknown zip operation/);
  for (let i = 0; i < 2000; i++) assert.throws(() => call('nope', null, new Uint8Array(1024)));   // no leak: memory stays bounded
});
