// SPDX-License-Identifier: AGPL-3.0-only
// Source <-> PDF navigation. Parsing, the index and the lookups live in latex-core (runtime/core/src/synctex.rs, a port of
// LaTeX Workshop 10.20.0 synctexjs, MIT, notice kept there); this module only hands bytes over and returns the lookups' results.
import { call, run } from './core.mjs';
// The parsed index stays inside the WebAssembly instance behind its id; it is released when the handle is collected.
const release = new FinalizationRegistry(id => { try { run('synctex.drop', { id }); } catch { /* instance gone */ } });
/** Loads gzip-compressed SyncTeX into a navigation handle for forward() and backward(); rejects malformed or oversized data. */
export async function navigation(bytes, project, files) {
  if (!(bytes instanceof Uint8Array)) throw Error('Invalid navigation data');
  const { id } = call('synctex.load', { main: project.main, known: files.filter(file => file.doc).map(file => file.path) }, bytes).result;
  const handle = Object.freeze({ id }); release.register(handle, id); return handle;
}
/** The PDF region of a source line, or undefined. */
export const forward = (nav, path, line) => run('synctex.forward', { id: nav.id, path, line }) ?? undefined;
/** The source line at a PDF point (page from 1, x/y in PDF points from the page's top-left), or undefined. */
export const backward = (nav, page, x, y) => run('synctex.backward', { id: nav.id, page, x, y }) ?? undefined;
