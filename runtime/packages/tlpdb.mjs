// SPDX-License-Identifier: AGPL-3.0-only
// TEX-PKG-01: TeX Live package database (texlive.tlpdb) -> package records, dependency closure and what the in-browser
// compiler can activate. The rules live in runtime/core/src/pkg/tlpdb.rs; the caller verifies the tlpdb's signature first (openpgp.mjs).
// A database stays inside the core instance behind an id (a few at most; `dropTlpdb` frees one). A Map this module did not parse
// (read back from storage) is sent over once on its first query, and again if the core evicted it.
// core.mjs sits beside the extension's packages/ folder when packaged and in chrome-extension/ in the repository.
const { call, run } = await import('../core.mjs').catch(() => import('../chrome-extension/core.mjs'));
const encoder = new TextEncoder(), decoder = new TextDecoder(), GONE = 'Package list is no longer loaded', ids = new WeakMap();
const json = bytes => JSON.parse(decoder.decode(bytes));

function query(db, op, args) {
  for (let again = true; ; again = false) {
    let id = ids.get(db);
    if (id === undefined) { id = call('pkg.tlpdb_load', null, encoder.encode(JSON.stringify([...db.values()]))).result.id; ids.set(db, id); }
    try { return call(op, { ...args, id }); } catch (error) { if (!again || error.message !== GONE) throw error; ids.delete(db); }
  }
}
/** Frees the core's copy of a database; the Map itself stays usable (it is sent over again on its next query). */
export function dropTlpdb(db) { const id = ids.get(db); if (id !== undefined) { ids.delete(db); run('pkg.tlpdb_drop', { id }); } }

/** Only declared, package-owned maps are activated; no updmap command is executed. */
export const fontMaps = pkg => run('pkg.tlpdb_font_maps', { pkg }).maps;

/** One entry per package: {name, revision, category, depends, runfiles (texmf-dist relative), size, sha512, license, shortdesc, executes}. `text`: the catalog as a string or UTF-8 bytes. */
export function parseTlpdb(text) {
  const { result, bytes } = call('pkg.tlpdb_parse', null, typeof text === 'string' ? encoder.encode(text) : text);
  const db = new Map(json(bytes).map(p => [p.name, p])); ids.set(db, result.id); return db;
}

/** Why the in-browser compiler cannot use this package, or null when it can. */
export const unsupported = pkg => run('pkg.tlpdb_unsupported', { pkg: pkg ?? null }).reason;

/** Packages to install for `names`: transitive dependencies not already present; cycles are visited once. */
export function closure(db, names, present) {
  names = [...names];
  const consulted = query(db, 'pkg.tlpdb_reach', { names }).result.names;   // `present` is a JS callback: ask it about every name the walk can meet
  const { install, blocked, bytes } = query(db, 'pkg.tlpdb_closure', { names, present: consulted.filter(name => present(name)) }).result;
  return { install: install.map(name => db.get(name)), blocked, bytes };
}

/** Basename -> package for TeX input files, to resolve "File `x.sty' not found" and \usepackage names. */
export const fileIndex = db => new Map(json(query(db, 'pkg.tlpdb_file_index', {}).bytes));
