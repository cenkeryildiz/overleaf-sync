// SPDX-License-Identifier: AGPL-3.0-only
// The package store's decisions about what to remove or re-mark must be made inside the transaction that writes them: another tab (or an install that
// finishes meanwhile) can change the records between a read and a later write. A small in-memory IndexedDB stands in for the browser's: readwrite
// transactions run one at a time, a transaction ends when no request is pending after its callbacks and the promise work they start.
import test from 'node:test';
import assert from 'node:assert/strict';

/** `before(mode)` runs when a readwrite transaction is created, to change the data as another tab would. */
function fakeIndexedDB() {
  const stores = { catalog: new Map(), packages: new Map() }, keyPaths = { catalog: null, packages: 'name' }, fake = { stores, before: null };
  let lock = Promise.resolve();
  const tick = () => new Promise(resolve => setTimeout(resolve, 0));
  const db = { createObjectStore: (name, { keyPath } = {}) => { stores[name] ??= new Map(); keyPaths[name] = keyPath ?? null; },
    transaction(name, mode = 'readonly') {
      if (mode === 'readwrite') fake.before?.(mode);
      const tx = {}, queue = []; let started = false;
      const request = work => { const r = {}; if (started && !queue.length && tx.finished) throw Error('TransactionInactiveError'); queue.push(() => { r.result = work(); r.onsuccess?.(); }); return r; };
      const store = { get: key => request(() => structuredClone(stores[name].get(key))), getAll: () => request(() => [...stores[name].values()].map(v => structuredClone(v))),
        put: (value, key) => request(() => { stores[name].set(keyPaths[name] ? value[keyPaths[name]] : key, structuredClone(value)); }), delete: key => request(() => { stores[name].delete(key); }) };
      tx.objectStore = () => store;
      const run = async () => { started = true; while (queue.length) { queue.shift()(); await tick(); } tx.finished = true; tx.oncomplete?.(); };
      const turn = mode === 'readwrite' ? lock.then(() => new Promise(resolve => { setTimeout(async () => { await run(); resolve(); }, 0); })) : (async () => { await tick(); await run(); })();
      if (mode === 'readwrite') lock = turn;
      return tx;
    } };
  fake.indexedDB = { open: () => { const r = {}; setTimeout(() => { r.result = db; if (!fake.upgraded) { fake.upgraded = true; r.onupgradeneeded?.(); } r.onsuccess?.(); }, 0); return r; } };
  return fake;
}

const fake = fakeIndexedDB(); globalThis.indexedDB = fake.indexedDB;
globalThis.fetch = async () => ({ text: async () => '' }); // the compiler bundles' file lists
const record = (name, depends = [], extra = {}) => ({ name, revision: 1, category: 'Package', depends, runfiles: [], size: 100, sha512: 'a'.repeat(128), license: 'lppl1.3c', shortdesc: '', executes: [], ...extra });
const installed = (name, keep, revision = 1, installedAt = 1) => ({ name, keep, current: { name, revision, size: 100, files: [], installedAt }, previous: null });
fake.stores.catalog.set('current', { fetchedAt: 1, mirror: 'https://m.example/tlnet', packages: [record('P'), record('X', ['P'])], bundled: [] });
const { evict, setKeep, activate, installed: listInstalled } = await import('../runtime/packages/store.mjs');
const reset = rows => { fake.stores.packages.clear(); for (const row of rows) fake.stores.packages.set(row.name, row); fake.before = null; };
const names = () => [...fake.stores.packages.keys()].sort();

test('evict: a package that an offline package needs is kept even when that package was installed after the list of cached packages was read', async () => {
  reset([installed('P', 'cache')]);
  fake.before = () => { fake.before = null; fake.stores.packages.set('X', installed('X', 'offline', 1, 2)); }; // another tab finishes installing X (which needs P)
  assert.deepEqual(await evict({ all: true }), [], 'P stays: X needs it');
  assert.deepEqual(names(), ['P', 'X']);
});

test('evict: Clear cache removes cached packages that nothing else needs, oldest first, and leaves offline ones', async () => {
  reset([installed('P', 'cache', 1, 1), installed('Q', 'cache', 1, 2), installed('X', 'offline', 1, 3)]);
  fake.stores.catalog.get('current').packages.push(record('Q'));
  assert.deepEqual(await evict({ all: true }), ['Q'], 'P is needed by the offline X');
  assert.deepEqual(names(), ['P', 'X']);
});

test('setKeep: a package that another tab updated meanwhile is not put back to its old revision', async () => {
  reset([installed('P', 'cache', 1)]);
  fake.before = () => { fake.before = null; fake.stores.packages.set('P', installed('P', 'cache', 2)); }; // another tab installs revision 2
  await setKeep('P', 'offline');
  const [row] = await listInstalled(); assert.deepEqual([row.keep, row.revision], ['offline', 2]);
});

test('activate: a package that another tab marked Offline during the download stays Offline, and the revision it replaces is the one stored now', async () => {
  reset([installed('P', 'cache', 1)]);
  fake.before = () => { fake.before = null; fake.stores.packages.set('P', installed('P', 'offline', 2)); }; // another tab installed revision 2 and kept it offline
  await activate([{ name: 'P', revision: 3, size: 100, files: [] }], 'cache');
  const row = fake.stores.packages.get('P'); assert.deepEqual([row.keep, row.current.revision, row.previous.revision], ['offline', 3, 2]);
});
