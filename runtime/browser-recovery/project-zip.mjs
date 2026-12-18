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
// A text file's byte order mark is kept beside its text as `bom` (local-disk-core.mjs bytesOf, the folder projects' mechanism); written back first.
const text = file => { const body = new TextEncoder().encode(file.content); if (!file.bom) return body; const all = new Uint8Array(body.length + 3); all.set([239, 187, 191]); all.set(body, 3); return all; };
// `review` (optional): the project's saved review log as one more JSON member, for a backup copy; an import ignores it.
export async function projectZip(files, history, review) {
  // The history travels as one JSON member (see history.mjs and zip-worker.mjs); an older app imports it as an ordinary text file.
  const { history: member, review: reviewMember } = run('zip.checkExport', { files: Array.isArray(files) ? files.map(file => wire(file?.path, file ?? {})) : null, history: typeof history === 'string', review: typeof review === 'string' });
  const bytes = files.map(file => typeof file.content === 'string' ? text(file) : decode(file.data));
  run('zip.checkExportSize', { sizes: bytes.map(b => b.length) });
  return downloadZip((function* () { for (const [i, file] of files.entries()) yield { name: file.path, input: bytes[i] }; if (member) yield { name: member, input: history }; if (reviewMember) yield { name: reviewMember, input: review }; })()).blob();
}
