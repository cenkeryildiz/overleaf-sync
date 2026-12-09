// SPDX-License-Identifier: AGPL-3.0-only
// Recovery source stays local until the native server proves the same version is durable.
(() => {
  'use strict';
  if (globalThis.overleafSessionCheckpoint) return;
  const recoveryPrefix = 'overleaf.recovery.v1.', markerPrefix = 'overleaf.checkpoint.v1.';
  const owned = new Map(), claiming = new Map(), unproven = new Set();
  let scope, timer, inflight;
  // Which copies this page owns and what the server's proof must say are decided by latex-core (shared with recovery-core.js).
  globalThis.overleafCoreReady ??= import('/recovery/core.mjs').then(core => { globalThis.overleafCore = core; }, error => { globalThis.overleafCoreFailed = error; console.error('LaTeX Local: the recovery core could not load', error); });
  const rc = (op, args) => { const core = globalThis.overleafCore; if (!core) { if (globalThis.overleafCoreFailed) throw Error('Recovery cannot start: this page could not load its WebAssembly core. Reload the page; edits are paused so nothing is lost'); throw Error('Recovery is still starting'); } return core.run('store.' + op, args); };
  const head = r => ({ schema: r?.schema, account: r?.account, project: r?.project, doc: r?.doc, writer: r?.writer, revision: r?.revision,
    base: { version: r?.base?.version, text: typeof r?.base?.text }, candidate: typeof r?.candidate, name: typeof r?.name, updatedAt: r?.updatedAt });
  const hex = bytes => [...new Uint8Array(bytes)].map(value => value.toString(16).padStart(2, '0')).join('');
  const marker = key => markerPrefix + key.slice(recoveryPrefix.length);
  const report = state => { try { dispatchEvent(new CustomEvent('overleaf-durability', { detail: { state } })); } catch { /* Display only. */ } };
  function live(expected = scope) {
    if (!expected || globalThis.overleafOfflineNative || location.pathname !== '/project/' + expected.project) return false;
    const node = document.querySelector('meta[name="ol-user_id"]');
    let account = node?.content;
    try { if (node?.dataset.type === 'json') account = JSON.parse(account); } catch { return false; }
    return account === expected.account;
  }
  function record(key, raw) {
    const value = JSON.parse(raw);
    rc('checkpoint_owned', { key, record: head(value), workspace: !!value?.workspace, scope: scope ?? null });
    return value;
  }
  function prepare(item) {
    if (item.hashing) return item.hashing;
    const raw = item.raw;
    item.hashing = (async () => {
      const value = record(item.key, raw), hash = hex(await crypto.subtle.digest('SHA-256', new TextEncoder().encode(value.candidate)));
      if (item.raw === raw) item.ready = { raw, id: value.doc, hash, revision: value.revision };
    })().catch(() => {}).finally(() => {
      item.hashing = undefined;
      if (item.raw !== raw) void prepare(item);
    });
    return item.hashing;
  }
  function schedule() {
    clearTimeout(timer);
    timer = setTimeout(() => { timer = undefined; void flush(); }, 30000);
  }
  function claim(key, retry) {
    if (claiming.has(key)) return;
    const locks = navigator.locks;
    // Without cross-tab locks only this page's fresh records may be cleaned; old markers stay recoverable.
    if (retry && !locks?.request) return;
    let entered;
    const acquired = new Promise(resolve => { entered = resolve; });
    claiming.set(key, acquired);
    const hold = lock => {
      if (!lock || !live()) { entered(); return; }
      try {
        const raw = localStorage.getItem(key);
        if (rc('checkpoint_orphan', { key, missing: raw === null, retry, scope }).remove) {
          localStorage.removeItem(marker(key)); entered(); return;
        }
        record(key, raw);
        const item = { key, raw };
        const held = new Promise(resolve => { item.release = resolve; });
        localStorage.setItem(marker(key), JSON.stringify({ key }));
        owned.set(key, item);
        void prepare(item); schedule(); entered();
        return held;
      } catch { entered(); }
    };
    if (locks?.request) void locks.request('overleaf-checkpoint:' + key, { ifAvailable: true }, hold).catch(() => entered());
    else void hold(true);
    void acquired.finally(() => claiming.delete(key));
  }
  function start(next) {
    if (!globalThis.overleafCore) { void globalThis.overleafCoreReady?.then(() => { if (globalThis.overleafCore) start(next); }); return; }
    let prefix;
    try {
      const decision = rc('checkpoint_start', { next: { account: next?.account, project: next?.project }, held: scope ?? null, live: live(next) });
      if (!decision.start) return;
      scope = { account: next.account, project: next.project }; prefix = decision.prefix;
    } catch { return; }
    try {
      for (let index = 0; index < localStorage.length; index++) {
        const name = localStorage.key(index); if (!name?.startsWith(prefix)) continue;
        const pending = JSON.parse(localStorage.getItem(name));
        const { claim: key } = rc('checkpoint_marker', { name, pending: { key: pending?.key }, owned: owned.has(pending?.key) });
        if (key) claim(key, true);
      }
    } catch { /* Unreadable markers never authorize source removal. */ }
  }
  function track(key, value) {
    try {
      if (!live()) return;
      const raw = localStorage.getItem(key); record(key, raw); unproven.add(key);
      const item = owned.get(key);
      if (item) { item.raw = raw; void prepare(item); schedule(); }
      else claim(key, false);
    } catch { /* Checkpoint failure must not weaken the synchronous recovery write. */ }
  }
  async function checkpoint(keepalive) {
    const expected = scope;
    if (!live(expected)) return;
    if (!keepalive) {
      await Promise.all(claiming.values());
      await Promise.all([...owned.values()].map(prepare));
    }
    const items = [...owned.values()];
    const picked = rc('checkpoint_select', { items: items.map(item => ({ id: item.ready?.id, hash: item.ready?.hash, ready: !!item.ready,
      current: !!item.ready && item.ready.raw === item.raw && localStorage.getItem(item.key) === item.ready.raw })) });
    const docs = picked.docs, captured = picked.captured.map(index => ({ item: items[index], ...items[index].ready }));
    if (!docs.length) return;
    const body = JSON.stringify({ op: 'checkpoint', docs });
    if (typeof AbortController !== 'function') return;
    const csrf = document.querySelector('meta[name="ol-csrfToken"]')?.content;
    let token = csrf; try { token = JSON.parse(csrf); } catch { /* Native metadata also permits raw strings. */ }
    const controller = new AbortController(), deadline = setTimeout(() => controller.abort(), 15000);
    try {
      const response = await fetch('/project/' + expected.project + '/participant-compile', { method: 'POST', credentials: 'same-origin', cache: 'no-store', redirect: 'error', keepalive, signal: controller.signal,
        headers: { 'Content-Type': 'application/json', 'X-CSRF-Token': token }, body });
      if (!response.ok) return;
      const proof = (await response.json()).checkpoint;
      if (controller.signal.aborted || !live(expected) || !rc('checkpoint_proof', { proof: proof ?? null, expected, docs }).valid) return;
      for (const { item, raw, revision } of captured) {
        if (item.raw !== raw || localStorage.getItem(item.key) !== raw || record(item.key, raw).revision !== revision) continue;
        localStorage.removeItem(item.key);
        if (localStorage.getItem(item.key) !== null) continue;
        localStorage.removeItem(marker(item.key)); owned.delete(item.key); unproven.delete(item.key); item.release?.();
      }
      // Server-durable only once every edit this page tracked was proven and removed.
      if (!unproven.size && captured.length) report('server');
    } finally { clearTimeout(deadline); }
  }
  function flush({ keepalive = false } = {}) {
    if (inflight) return inflight;
    clearTimeout(timer); timer = undefined;
    inflight = checkpoint(keepalive).catch(() => {}).finally(() => {
      inflight = undefined;
      if (owned.size && live()) schedule();
    });
    return inflight;
  }
  addEventListener('pagehide', () => { void flush({ keepalive: true }); });
  addEventListener('online', schedule);
  const leaving = event => {
    const target = event.target?.closest?.('a[href],form[action]');
    if (!target) return;
    try { if (/\/logout\/?$/.test(new URL(target.href || target.action, location.href).pathname)) void flush({ keepalive: true }); } catch { /* Not a sign-out navigation. */ }
  };
  document.addEventListener('click', leaving, true);
  document.addEventListener('submit', leaving, true);
  globalThis.overleafSessionCheckpoint = Object.freeze({ start, track, flush });
})();
