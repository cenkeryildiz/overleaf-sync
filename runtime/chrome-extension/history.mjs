// SPDX-License-Identifier: AGPL-3.0-only
// AG-07: who wrote what. Every change carries a source; this records what the app saw and never guesses.
// A separate database, so that an older app still opens the projects. Order for each save: pending record, text, entry.
// Span keys: d direct, a:<agent> AI, b before history, u unknown origin. Editing approved text is the person's own direct change.
import { splice, total, applyOps, checked, whole, validKey } from './authorship.mjs';
const DB = 'overleaf-local-history', GROUP_MS = 60_000, GROUP_CHANGES = 200, KEEP_DETAIL = 2000, MAX_DETAIL = 20_000;
const DIRECT = Object.freeze({ kind: 'd' }), UNKNOWN = Object.freeze({ kind: 'u' });
const keyOf = source => source.kind === 'a' ? `a:${source.agent}` : source.kind;
const sameSource = (a, b) => keyOf(a) === keyOf(b) && a.by === b.by && a.approver === b.approver;
/** A source as the shared log carries it, with the person who made the change (none: this one). */
export const sourceOf = (src, by) => src === 'd' ? { kind: 'd', ...(by ? { by } : {}) } : typeof src === 'string' && src.startsWith('a:') ? { kind: 'a', agent: src.slice(2), approver: by || 'You' } : { kind: 'u' };
const digest = async text => [...new Uint8Array(await crypto.subtle.digest('SHA-256', new TextEncoder().encode(text)))].map(b => b.toString(16).padStart(2, '0')).join('');
const cut = text => text.length > MAX_DETAIL ? text.slice(0, MAX_DETAIL).toWellFormed() + '…' : text;
/** One replacement that turns `before` into `after`; used only where nothing better is known. */
export function difference(before, after) {
  let from = 0, end = 0; const most = Math.min(before.length, after.length);
  while (from < most && before[from] === after[from]) from++;
  while (end < most - from && before.at(-1 - end) === after.at(-1 - end)) end++;
  return { at: from, del: before.slice(from, before.length - end), ins: after.slice(from, after.length - end) };
}

// Export in a ZIP: one JSON member (also in zip-worker.mjs and project-zip.mjs). Import trusts none of it: whatever does not fit is left out.
const MAX_ENTRIES = 20_000, MAX_JSON = 4_000_000, STATES = ['saved', 'not saved', 'uncertain'], EVENTS = ['created', 'renamed', 'deleted', 'restored', 'imported'];
const word = (value, max = 200) => typeof value === 'string' && value.length <= max && !/[\p{Cc}\p{Cf}]/u.test(value);
const safe = value => word(value, 1024) && !/[\\:]/.test(value) && value.split('/').every(part => part && part !== '.' && part !== '..'); // as the importer's project paths
const when = value => Number.isFinite(value) && value >= 0 && value <= 8.64e15;
function cleanSource(s) {
  if (!s || !['d', 'a', 'b', 'u'].includes(s.kind) || (s.kind === 'a' && !(typeof s.agent === 'string' && validKey('a:' + s.agent)))) return null;
  const out = { kind: s.kind, ...(s.kind === 'a' && { agent: s.agent }) };
  for (const key of ['by', 'approver']) if (s[key] !== undefined) { if (!word(s[key])) return null; out[key] = s[key]; }
  return out;
}
function cleanEntry(e, doc) {
  const source = cleanSource(e?.source);
  if (!source || !safe(e.path) || !STATES.includes(e.state) || !when(e.time) || !when(e.end) || !Array.isArray(e.changes) || e.changes.length > 1000
    || (e.event !== undefined && !EVENTS.includes(e.event)) || (e.to !== undefined && !safe(e.to))
    || !e.changes.every(c => c && Number.isSafeInteger(c.at) && c.at >= 0 && typeof c.del === 'string' && typeof c.ins === 'string' && c.del.length <= MAX_DETAIL + 1 && c.ins.length <= MAX_DETAIL + 1)) return null;
  return { doc, path: e.path, time: e.time, end: e.end, source, state: e.state, changes: e.changes.map(({ at, del, ins }) => ({ at, del, ins })),
    ...(e.event && { event: e.event }), ...(e.to !== undefined && { to: e.to }), ...(e.compacted === true && { compacted: true }) };
}
/** What of an exported history fits the files of this project (docs, paths, texts): `{ entries, heads }`. Pure; never throws. */
export async function clean(data, files) {
  const byPath = new Map(files.filter(file => file.doc && typeof file.content === 'string').map(file => [file.path, file])), docs = new Map(), heads = [];
  if (!Array.isArray(data?.entries) || !Array.isArray(data.authorship)) return { entries: [], heads };
  for (const row of data.authorship.slice(0, 1000)) {
    const file = row && typeof row.path === 'string' ? byPath.get(row.path) : null, spans = file && checked(row.spans, file.content.length);
    if (spans && row.digest === await digest(file.content) && !heads.some(head => head.doc === file.doc)) { heads.push({ doc: file.doc, digest: row.digest, spans }); docs.set(row.doc, file.doc); }
  }
  const entries = data.entries.slice(0, MAX_ENTRIES).map(e => cleanEntry(e, docs.get(e?.doc) ?? byPath.get(e?.path)?.doc)).filter(Boolean);
  return { entries, heads };
}
/** Writes the part of an exported history that fits the project just created; any failure leaves the project with a fresh history. */
export async function restore(project, files, data) {
  try {
    const { entries, heads } = await clean(data, files); if (!entries.length && !heads.length) return false;
    const db = await open();
    try {
      await new Promise((resolve, reject) => {
        const tx = db.transaction(['entries', 'heads'], 'readwrite'); tx.oncomplete = resolve; tx.onabort = tx.onerror = () => reject(tx.error);
        for (const entry of entries) tx.objectStore('entries').put({ project, ...entry });
        for (const head of heads) tx.objectStore('heads').put({ project, ...head });
      });
    } finally { db.close(); }
    return true;
  } catch { return false; }
}
/** GH-08: removes the recorded history of one project (this computer's copy is being removed). Returns false when the history could not be reached. */
export async function erase(project) {
  try {
    const db = await open();
    try {
      await new Promise((resolve, reject) => {
        const stores = ['entries', 'pending', 'heads', 'suggestions'], tx = db.transaction(stores, 'readwrite'); tx.oncomplete = resolve; tx.onabort = tx.onerror = () => reject(tx.error);
        for (const name of stores) { const store = tx.objectStore(name), keys = store.index('project').getAllKeys(project); keys.onsuccess = () => { for (const key of keys.result) store.delete(key); }; }
      });
    } finally { db.close(); }
    return true;
  } catch { return false; }
}
/** Joins typing that continues the previous change. */
export function join(changes, next) {
  const last = changes.at(-1);
  if (last && !next.del && next.at === last.at + last.ins.length) last.ins += next.ins;
  else if (last && !next.ins && next.del.length <= last.ins.length && next.at + next.del.length === last.at + last.ins.length) last.ins = last.ins.slice(0, last.ins.length - next.del.length);
  else changes.push({ ...next });
}

function open() {
  return new Promise((resolve, reject) => {
    const request = indexedDB.open(DB, 1);
    request.onupgradeneeded = () => {
      const db = request.result;
      db.createObjectStore('entries', { keyPath: 'id', autoIncrement: true }).createIndex('project', 'project');
      db.createObjectStore('pending', { keyPath: 'id', autoIncrement: true }).createIndex('project', 'project');
      db.createObjectStore('heads', { keyPath: ['project', 'doc'] }).createIndex('project', 'project');
      db.createObjectStore('suggestions', { keyPath: 'id' }).createIndex('project', 'project');
    };
    request.onerror = request.onblocked = () => reject(Error('History storage did not open'));
    request.onsuccess = () => { request.result.onversionchange = () => request.result.close(); resolve(request.result); };
  });
}

/** A joined session's records: this tab's memory only, like its source. The same few calls as an IndexedDB transaction. */
function memory() {
  const stores = new Map([['entries', new Map()], ['pending', new Map()], ['heads', new Map()], ['suggestions', new Map()]]); let next = 1;
  return { clear: () => stores.forEach(store => store.clear()), objectStore(name) {
    const store = stores.get(name), put = value => {
      if (['entries', 'pending'].includes(name)) value.id ??= next++;
      const key = name === 'heads' ? value.doc : value.id; store.set(key, value); if (name === 'entries' && store.size > KEEP_DETAIL) store.delete(store.keys().next().value);
      return { result: key };
    };
    return { put, add: put, delete: key => { store.delete(key); }, index: () => ({ getAll: () => ({ result: [...store.values()] }), openCursor: () => ({}) }) };
  } };
}

/** History of one project in this tab. `active()` gives the open document's id and its editor view. */
export class History {
  #db; #project; #heads = new Map(); #drained = new Map(); #last = new Map(); #entry = null; #field; #source = DIRECT; #mark; #memory = null; #log = new Map();
  available = false; cm = null; extensions = []; onChange = () => {};
  constructor(project, active, { joined = false } = {}) { this.#project = project; if (joined) this.#memory = memory(); this.active = active; addEventListener('UNSTABLE_editor:extensions', event => this.#attach(event.detail)); }

  #run(stores, mode, work) {
    if (this.#memory) { const result = work(this.#memory); return Promise.resolve(result?.result ?? result); }
    return new Promise((resolve, reject) => {
      const tx = this.#db.transaction(stores, mode); let result;
      tx.oncomplete = () => resolve(result?.result ?? result); tx.onabort = tx.onerror = () => reject(tx.error ?? Error('History storage failed'));
      result = work(tx);
    });
  }
  all(store) { return this.#run([store], 'readonly', tx => tx.objectStore(store).index('project').getAll(this.#project)); }
  put(store, value) { return this.#run([store], 'readwrite', tx => tx.objectStore(store).put(value)); }
  remove(store, key) { return this.#run([store], 'readwrite', tx => tx.objectStore(store).delete(key)); }
  #fail(error) { if (this.available) console.warn('[history] not recording:', error.message); this.available = false; this.onChange(); }

  /** Compares what was recorded with the saved text. Must finish before the editor opens a document. */
  async open(files) {
    try {
      if (!this.#memory) this.#db = await open();
      const [heads, pending] = await Promise.all([this.all('heads'), this.all('pending')]), known = new Map(heads.map(head => [head.doc, head])), first = !heads.length && !pending.length;
      const docs = new Map(files.filter(file => file.doc).map(file => [file.doc, file])), digests = new Map();
      for (const file of docs.values()) digests.set(file.doc, await digest(file.content));
      const put = [], entry = (record, source, state, changes) => put.push(['entries', { project: this.#project, doc: record.doc, path: record.path, time: record.time ?? Date.now(), end: record.time ?? Date.now(), source, state, changes }]);
      // shortcut: a pending record of another open tab of this project is settled here too; that tab's later save is refused by the store.
      for (const item of pending) {
        const now = digests.get(item.doc);
        if (now === item.after) { for (const part of item.parts) entry(item, part.source, 'saved', part.changes); known.set(item.doc, { project: this.#project, doc: item.doc, digest: item.after, spans: item.spans }); put.push(['heads', known.get(item.doc)]); }
        else for (const part of item.parts) entry(item, part.source, now === item.before ? 'not saved' : 'uncertain', part.changes);
      }
      for (const file of docs.values()) {
        let head = known.get(file.doc);
        if (!head || head.digest !== digests.get(file.doc) || total(head.spans) !== file.content.length) {
          const source = first ? { kind: 'b' } : UNKNOWN;
          head = { project: this.#project, doc: file.doc, digest: digests.get(file.doc), spans: file.content ? [[file.content.length, source.kind]] : [] };
          put.push(['heads', head]); if (file.content) entry(file, source, 'saved', []);
        }
        this.#heads.set(file.doc, head);
      }
      await this.#run(['entries', 'pending', 'heads'], 'readwrite', tx => { for (const [store, value] of put) tx.objectStore(store).put(value); for (const item of pending) tx.objectStore('pending').delete(item.id); });
      await this.#compact();
      this.available = true;
    } catch (error) { this.#fail(error); }
  }
  /** Old entries keep their time, person and source; only their text detail goes. The spans are never shortened. */
  #compact() {
    return this.#run(['entries'], 'readwrite', tx => {
      const store = tx.objectStore('entries'); let seen = 0;
      store.index('project').openCursor(this.#project, 'prev').onsuccess = event => {
        const cursor = event.target.result; if (!cursor) return;
        if (++seen > KEEP_DETAIL) { if (cursor.value.compacted) return; cursor.update({ ...cursor.value, changes: [], compacted: true }); }
        cursor.continue();
      };
    });
  }

  // ---- following the editor: a state field, so a change is known before anything can save it
  #attach({ CodeMirror, extensions }) {
    this.cm = CodeMirror; const history = this, { StateField, StateEffect, ViewPlugin, Decoration, EditorView } = CodeMirror;
    this.#field ??= StateField.define({
      create: () => ({ token: {}, seq: 0, list: [] }),
      update(value, tr) {
        if (!tr.docChanged) return value;
        const drained = history.#drained.get(value.token) ?? 0, list = value.list.filter(item => item.seq > drained), found = [];
        tr.changes.iterChanges((from, to, _a, _b, inserted) => found.push({ at: from, del: tr.startState.sliceDoc(from, to), ins: inserted.toString() }));
        const seq = value.seq + 1; for (const change of found.reverse()) list.push({ ...change, source: history.#source, seq }); // from the end: earlier positions stay valid
        return { token: value.token, seq, list };
      },
    });
    this.#mark ??= StateEffect.define();
    const mark = this.#mark;
    this.marks ??= StateField.define({
      create: () => Decoration.none,
      update(value, tr) { value = value.map(tr.changes); for (const effect of tr.effects) if (effect.is(mark)) value = effect.value; return value; },
      provide: field => EditorView.decorations.from(field),
    });
    const field = this.#field;
    extensions.push(field, this.marks, ViewPlugin.define(view => {
      const doc = history.active()?.doc, keep = state => { const value = state.field(field, false); if (doc && value) history.#last.set(doc, value); };
      keep(view.state); queueMicrotask(() => history.refresh());
      return { update(update) { keep(update.state); } };
    }), ...this.extensions.map(make => make(CodeMirror)));
  }
  /** Changes made inside `work` (synchronously) carry this source. */
  attribute(source, work) { const before = this.#source; this.#source = source; try { return work(); } finally { this.#source = before; } }

  #now(doc) {
    const active = this.active(), value = (active?.doc === doc && this.#field ? active.view?.state.field(this.#field, false) : null) ?? this.#last.get(doc);
    return value ? { value, list: value.list.filter(item => item.seq > (this.#drained.get(value.token) ?? 0)) } : { list: [] };
  }
  /** Takes the changes that lead to `text`. Call it in the same turn in which `text` was read. */
  capture(doc, text, before) {
    const { value, list } = this.#now(doc), head = this.#heads.get(doc);
    if (value) this.#drained.set(value.token, value.seq);
    let spans = head?.spans ?? []; const parts = [];
    const add = (change, source) => { if (parts.length && sameSource(parts.at(-1).source, source)) join(parts.at(-1).changes, change); else parts.push({ source, changes: [{ ...change }] }); };
    for (const { at, del, ins, source } of list) { spans = splice(spans, at, del.length, ins.length, keyOf(source)); add({ at, del, ins }, source); }
    if (total(spans) !== text.length) { // not everything was seen here: say so instead of guessing
      const change = difference(before, text); spans = splice(total(head?.spans ?? []) === before.length ? head.spans : before ? [[before.length, 'u']] : [], change.at, change.del.length, change.ins.length, 'u');
      parts.length = 0; if (change.del || change.ins) add(change, UNKNOWN);
    }
    this.#heads.set(doc, { project: this.#project, doc, digest: head?.digest, spans });
    return { spans, parts };
  }
  // ---- shared sessions: the ordered log, not the editor, says who wrote what
  /** The source of the edit the editor sends now: everything typed here since its last edit. Remote changes do not count. */
  outgoing(doc) {
    const { value, list } = this.#now(doc); if (value) this.#drained.set(value.token, value.seq);
    const agent = list.find(item => item.source.kind === 'a'); return agent ? keyOf(agent.source) : 'd'; // approval sends an AI change alone
  }
  spans(doc) { return this.#heads.get(doc)?.spans ?? null; }
  adopt(doc, spans, length) { this.#heads.set(doc, { project: this.#project, doc, spans: checked(spans, length) ?? whole(length, spans ? 'u' : 'b') }); this.refresh(); }
  /** One committed log entry. The owner records it with the save that follows; a participant records it in memory at once. */
  logged(file, entry) {
    const head = this.#heads.get(file.doc), source = sourceOf(entry.src, entry.own ? undefined : entry.by), changes = entry.ops.map(c => ({ at: c.p, del: c.d ?? '', ins: c.i ?? '' }));
    const spans = applyOps(head?.spans ?? [], entry.ops, keyOf(source)); this.#heads.set(file.doc, { project: this.#project, doc: file.doc, digest: head?.digest, spans });
    if (this.#memory) { if (this.available) void this.#settle(undefined, file, Date.now(), { spans, parts: [{ source, changes }] }, 'shared').catch(error => this.#fail(error)); return; }
    const parts = this.#log.get(file.doc) ?? this.#log.set(file.doc, []).get(file.doc);
    if (parts.length && sameSource(parts.at(-1).source, source)) for (const change of changes) join(parts.at(-1).changes, change); else parts.push({ source, changes });
  }
  /** What the log recorded up to `text`, for the save of that text. */
  takeLogged(doc) { const parts = this.#log.get(doc) ?? []; this.#log.delete(doc); return { spans: this.#heads.get(doc)?.spans ?? [], parts }; }
  /** The same checked against the texts; anything that does not add up is unknown, never guessed. */
  fitted(doc, taken, before, text) {
    if (total(taken.spans) === text.length) return taken;
    const change = difference(before, text), spans = splice(whole(before.length, 'u'), change.at, change.del.length, change.ins.length, 'u');
    this.#heads.set(doc, { project: this.#project, doc, digest: this.#heads.get(doc)?.digest, spans });
    return { spans, parts: change.del || change.ins ? [{ source: UNKNOWN, changes: [change] }] : [] };
  }
  /** Sharing stopped: changes already taken from the log are not counted again. */
  endShared() { for (const value of this.#last.values()) this.#drained.set(value.token, value.seq); this.#log.clear(); }
  /** A joined session ended: nothing of it stays. */
  forget() { if (!this.#memory) return; this.available = false; this.#memory.clear(); this.#heads.clear(); this.#last.clear(); this.#log.clear(); this.onChange(); }
  /** The same for a change made to a file that no editor has open. */
  explicit(doc, changes, source) {
    let spans = this.#heads.get(doc)?.spans ?? [];
    for (const change of changes) spans = splice(spans, change.at, change.del.length, change.ins.length, keyOf(source));
    return { spans, parts: [{ source, changes: changes.map(change => ({ ...change })) }] };
  }
  /** Runs `save` between the pending record and the entry. A history failure never stops the person's text from being saved. */
  async save(file, text, taken, save) {
    if (!this.available) return save();
    const time = Date.now(); let id, after;
    try {
      const before = await digest(file.content); after = await digest(text);
      id = await this.put('pending', { project: this.#project, doc: file.doc, path: file.path, time, before, after, parts: taken.parts.map(part => ({ source: part.source, changes: part.changes.map(change => ({ at: change.at, del: cut(change.del), ins: cut(change.ins) })) })), spans: taken.spans });
    } catch (error) { this.#fail(error); return save(); }
    let saved;
    try { saved = await save(); }
    catch (error) { await this.#settle(id, file, time, taken, null).catch(problem => this.#fail(problem)); throw error; }
    await this.#settle(id, saved ?? file, time, taken, after).catch(problem => this.#fail(problem));
    return saved;
  }
  async #settle(id, file, time, taken, after) {
    const write = [];
    for (const part of taken.parts) {
      const last = this.#entry, changes = part.changes.map(change => ({ at: change.at, del: cut(change.del), ins: cut(change.ins) }));
      if (after && part.source.kind === 'd' && last?.source.kind === 'd' && sameSource(last.source, part.source) && last.state === 'saved' && last.doc === file.doc && !last.event && time - last.end < GROUP_MS && last.changes.length < GROUP_CHANGES) {
        for (const change of changes) join(last.changes, change); last.end = time; if (!write.includes(last)) write.push(last);
      } else { const entry = { project: this.#project, doc: file.doc, path: file.path, time, end: time, source: part.source, state: after ? 'saved' : 'not saved', changes }; write.push(entry); this.#entry = entry; }
    }
    const head = after && { project: this.#project, doc: file.doc, digest: after, spans: taken.spans };
    const requests = [];
    await this.#run(['entries', 'pending', 'heads'], 'readwrite', tx => {
      if (id !== undefined) tx.objectStore('pending').delete(id); if (head) tx.objectStore('heads').put(head);
      for (const entry of write) requests.push([entry, tx.objectStore('entries').put(entry)]);
    });
    for (const [entry, request] of requests) entry.id = request.result;
    this.onChange();
  }
  /** A file that now exists with this text, and file actions without text. */
  async event(event, source, file, detail = {}) {
    if (file.doc && event !== 'deleted' && typeof detail.content === 'string') this.#heads.set(file.doc, { project: this.#project, doc: file.doc, digest: await digest(detail.content), spans: detail.content ? [[detail.content.length, keyOf(source)]] : [] });
    if (!this.available) return;
    const time = Date.now(), { content, ...rest } = detail;
    try {
      await this.#run(['entries', 'heads'], 'readwrite', tx => {
        tx.objectStore('entries').add({ project: this.#project, doc: file.doc, path: file.path, time, end: time, source, state: 'saved', event, ...rest, changes: typeof content === 'string' && content ? [{ at: 0, del: '', ins: cut(content) }] : [] });
        if (typeof content === 'string' && file.doc) tx.objectStore('heads').put(this.#heads.get(file.doc));
      });
      this.#entry = null; this.onChange();
    } catch (error) { this.#fail(error); }
  }
  async entries() { return (await this.all('entries')).sort((a, b) => b.end - a.end || b.id - a.id); }
  /** For export: the same records, without keys of this browser's storage. `files` (path, doc, text) ties each file's spans to the exact text exported. */
  async dump(files = []) {
    try {
      if (!this.available) return null;
      const authorship = [], byDoc = new Map(files.filter(file => file.doc && typeof file.content === 'string').map(file => [file.doc, file]));
      for (const [doc, head] of this.#heads) {
        const file = byDoc.get(doc), now = file && await digest(file.content);
        if (file && total(head.spans) === file.content.length && (!head.digest || head.digest === now)) authorship.push({ doc, path: file.path, digest: now, spans: head.spans });
      }
      return { entries: (await this.entries()).map(({ id, project, ...entry }) => entry), authorship };
    } catch { return null; }
  }
  /** The JSON member of a project ZIP, or null when there is no history or it is too large even without text detail (the authorship stays). */
  async pack(files) {
    const data = await this.dump(files); if (!data) return null;
    data.entries = data.entries.slice(0, MAX_ENTRIES); let text = JSON.stringify(data);
    if (text.length > MAX_JSON) { for (const entry of data.entries) { entry.changes = []; entry.compacted = true; } text = JSON.stringify(data); }
    return text.length <= MAX_JSON ? text : null;
  }

  // ---- per-line marks, only while History is open
  shown = false;
  refresh() {
    const active = this.active(); if (!active?.view || !this.cm || !this.marks || active.view.state.field(this.marks, false) === undefined) return;
    const { Decoration } = this.cm, { view } = active, found = [];
    if (this.shown && this.available) {
      let spans = this.#heads.get(active.doc)?.spans ?? [], at = 0; const lines = new Map();
      const typed = this.#now(active.doc).list, local = typed.filter(item => item.source.kind !== 'remote'); // the log already holds remote changes
      if (local.length && local.length < typed.length) spans = []; // mixed order: no marks until the owner answers
      else for (const item of local) spans = splice(spans, item.at, item.del.length, item.ins.length, keyOf(item.source));
      if (total(spans) === view.state.doc.length) for (const [length, key] of spans) {
        const kind = key[0];
        if (kind !== 'd' && kind !== 'b') for (let line = view.state.doc.lineAt(at); line.from < at + length; line = view.state.doc.line(line.number + 1)) { const set = lines.get(line.from) ?? new Set(); lines.set(line.from, set.add(kind)); if (line.number === view.state.doc.lines) break; }
        at += length;
      }
      for (const [from, set] of [...lines].sort((a, b) => a[0] - b[0])) { const kind = set.has('u') ? 'u' : 'a'; found.push(Decoration.line({ class: `olx-by olx-by-${kind}`, attributes: { title: { u: 'Unknown origin', a: 'AI' }[kind] } }).range(from)); }
    }
    view.dispatch({ effects: this.#mark.of(Decoration.set(found)) });
  }
}
