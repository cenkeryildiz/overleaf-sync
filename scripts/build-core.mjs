// Builds latex-core for WebAssembly and places core.wasm + core.mjs beside the browser modules that import them.
import { execFileSync } from 'node:child_process';
import { copyFileSync } from 'node:fs';
import { resolve } from 'node:path';
const root = resolve(import.meta.dirname, '..'), crate = resolve(root, 'runtime/core');
const target = process.env.CARGO_TARGET_DIR ?? resolve(crate, 'target');
execFileSync('cargo', ['build', '--release', '--target', 'wasm32-unknown-unknown', '--manifest-path', resolve(crate, 'Cargo.toml')], { stdio: 'inherit', env: { ...process.env, CARGO_TARGET_DIR: target } });
for (const dir of ['runtime/chrome-extension', 'runtime/browser-recovery']) {
  copyFileSync(resolve(target, 'wasm32-unknown-unknown/release/latex_core.wasm'), resolve(root, dir, 'core.wasm'));
  copyFileSync(resolve(crate, 'core.mjs'), resolve(root, dir, 'core.mjs'));
}
