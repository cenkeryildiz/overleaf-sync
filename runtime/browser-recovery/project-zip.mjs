// SPDX-License-Identifier: AGPL-3.0-only
import { downloadZip } from './client-zip.mjs';
import { run } from './core.mjs'; // latex-core decides what a project ZIP may contain (runtime/core/src/zip.rs); client-zip only writes it
// Native base64 where the browser has it; otherwise a plain loop (Uint8Array.from with a callback is several times slower).
const decode = text => {
  if (typeof Uint8Array.fromBase64 === 'function') return Uint8Array.fromBase64(text);
  const binary = atob(text), bytes = new Uint8Array(binary.length);
  for (let i = 0; i < bytes.length; i++) bytes[i] = binary.charCodeAt(i);
  return bytes;
};
// JSON cannot carry a lone surrogate: it travels repaired, with a flag the core refuses.
const wire = (path, file) => typeof path === 'string' ? { path: path.toWellFormed(), ill: !path.isWellFormed(), text: typeof file.content === 'string', data: typeof file.data === 'string' } : {};
export async function projectZip(files, history) {
  // The history travels as one JSON member (see history.mjs and zip-worker.mjs); an older app imports it as an ordinary text file.
  const { history: member } = run('zip.checkExport', { files: Array.isArray(files) ? files.map(file => wire(file?.path, file ?? {})) : null, history: typeof history === 'string' });
  const bytes = files.map(file => typeof file.content === 'string' ? new TextEncoder().encode(file.content) : decode(file.data));
  run('zip.checkExportSize', { sizes: bytes.map(b => b.length) });
  return downloadZip((function* () { for (const [i, file] of files.entries()) yield { name: file.path, input: bytes[i] }; if (member) yield { name: member, input: history }; })()).blob();
}
