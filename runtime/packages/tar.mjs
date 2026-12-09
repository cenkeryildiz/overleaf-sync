// SPDX-License-Identifier: AGPL-3.0-only
// TEX-PKG-02: bounded ustar/GNU/pax reader for TeX Live package archives. The rules (regular files only; links, devices,
// absolute paths, `..`, backslashes and NULs refused; file/byte limits) live in runtime/core/src/pkg/tar.rs; this only slices.
// core.mjs sits beside the extension's packages/ folder when packaged and in chrome-extension/ in the repository.
const { call } = await import('../core.mjs').catch(() => import('../chrome-extension/core.mjs'));

export function readTar(bytes, { maxFiles = 5000, maxBytes = 256 * 1024 * 1024 } = {}) {
  const { files } = call('pkg.tar_read', { maxFiles: Math.min(maxFiles, Number.MAX_SAFE_INTEGER), maxBytes: Math.min(maxBytes, Number.MAX_SAFE_INTEGER) }, bytes).result;
  return files.map(f => ({ path: f.path, data: bytes.slice(f.offset, f.offset + f.length) }));
}
