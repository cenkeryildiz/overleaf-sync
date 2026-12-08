// SPDX-License-Identifier: AGPL-3.0-only
import { downloadZip } from './client-zip.mjs';
// The history travels as one JSON member (see history.mjs and zip-worker.mjs); an older app imports it as an ordinary text file.
const HISTORY = '.latex-local/history.json';
// Same rules as lan-transfer.mjs (not importable here: this file ships in the standalone app): names that differ only in case or
// Unicode form are one file on a case-insensitive disk, and a file may not also be a folder of another file.
const key = path => path.normalize('NFC').toLowerCase();
// Native base64 where the browser has it; otherwise a plain loop (Uint8Array.from with a callback is several times slower).
const decode = text => {
  if (typeof Uint8Array.fromBase64 === 'function') return Uint8Array.fromBase64(text);
  const binary = atob(text), bytes = new Uint8Array(binary.length);
  for (let i = 0; i < bytes.length; i++) bytes[i] = binary.charCodeAt(i);
  return bytes;
};
export async function projectZip(files, history) {
  if (!Array.isArray(files) || files.length > 1000) throw Error('Invalid project export');
  const keys = new Set();
  for (const file of files) {
    if (typeof file.path !== 'string' || !file.path || file.path.length > 1024 || /[\\\x00-\x1f\x7f:]/.test(file.path) || !file.path.isWellFormed() ||
        !file.path.split('/').every(part => part && part !== '.' && part !== '..') || keys.has(key(file.path)) ||
        (typeof file.content === 'string') === (typeof file.data === 'string')) throw Error('Invalid project file');
    keys.add(key(file.path));
  }
  for (const name of keys) for (let i = name.indexOf('/'); i > 0; i = name.indexOf('/', i + 1)) if (keys.has(name.slice(0, i))) throw Error('Invalid project file');
  let size = 0;
  function* inputs() {
    for (const file of files) {
      const bytes = typeof file.content === 'string' ? new TextEncoder().encode(file.content) : decode(file.data);
      size += bytes.length;
      // Allow bounded unsaved recovery text beyond the saved workspace's64MiB limit.
      if (size > 80 * 1024 * 1024) throw Error('Export exceeds local limits. Export unsaved files separately.');
      yield { name: file.path, input: bytes };
    }
  }
  const extra = typeof history === 'string' && files.length < 1000 && !files.some(file => file.path === HISTORY) ? [{ name: HISTORY, input: history }] : [];
  return downloadZip((function* () { yield* inputs(); yield* extra; })()).blob();
}
