// SPDX-License-Identifier: AGPL-3.0-only
// Local data adapter: the existing CE+ UI and OT document remain the editor.
import { projectZip } from './project-zip.mjs';
import { LocalCompiler, fingerprint, navigation, forward, backward } from './project-compile.mjs';
// LAN sharing (standalone only): `lan` is the owner's running room or the participant's session; both offer join/edit/cursor.
const lanEvents = {}, joined = globalThis.overleafStandalone && /^#(join|room)=/.test(location.hash) ? await (await import('/extension/lan-ui.mjs')).joinForm(location.hash.slice(1), lanEvents) : null;
await globalThis.overleafDiskReady;
const { hasBom, bytesOf } = await import('/extension/local-disk-core.mjs'); // a text file's byte order mark travels as `bom` beside its text
await globalThis.overleafCoreReady;   // latex-core decides what the local store and recovery copies accept
const api = joined?.api ?? globalThis.overleafLocalProjects;
let lan = joined?.shared ?? null, savedCopyAt = null, removedShown = false; // savedCopyAt: when this tab last saved a permitted copy (shown if the owner removes the guest)
let showGitHub = () => {}; // the toolbar chip once this project is linked to GitHub (set below)
// Spell check (dead-end audit, 13 Dec 2026): learned words for this browser, like Overleaf's per-user dictionary; the language per project
const WORDS = 'latex-local-learned-words', language = id => `latex-local-spell-language:${id}`;
const learnedWords = () => { try { const list = JSON.parse(localStorage.getItem(WORDS) || '[]'); return Array.isArray(list) ? list.filter(w => typeof w === 'string') : []; } catch { return []; } };
const report = state => dispatchEvent(new CustomEvent('overleaf-durability', { detail: { state } }));
const status = (text, error = false) => { const node = document.querySelector('#local-status'); node.textContent = globalThis.overleafLocalDisk?.status(text) ?? text; node.title = node.textContent; node.dataset.error = error; };
{
  // Offline controls live in the native toolbar; server-only Share and History are hidden here.
  const ui = globalThis.overleafOfflineToolbar, bar = document.querySelector('#local-bar');
  const chip = ui.button({ className: 'olx-chip', iconName: 'cloud_off', label: 'Local only', ariaLabel: 'Local only options' }); chip.dataset.tone = 'local';
  const head = document.createElement('div'); head.className = 'olx-menu-head';
  const dot = document.createElement('span'); dot.className = 'olx-dot'; dot.dataset.state = 'disconnected';
  const text = document.createElement('div'); text.innerHTML = joined ? '<strong>Shared session</strong><small>This project exists only in this tab and ends when the owner stops sharing.</small>' : globalThis.overleafStandalone ? '<strong>Working on this device</strong><small>Source and compiled PDFs stay in this extension. Export a ZIP to transfer your project.</small>' : '<strong>Working in this browser</strong><small>Edits and compiled PDFs are saved on this device. Collaboration, history and sharing need a connection.</small>';
  if (globalThis.overleafLocalDisk?.has(location.hash.slice(1))) text.innerHTML = '<strong>Saved to your project folder</strong><small>Source edits update the original files on this Mac. Browser recovery is also kept.</small>';
  head.append(dot, text);
  const { list } = ui.menu(chip, [
    { header: head }, 'divider',
    { id: 'local-history', icon: 'history', label: 'History', description: 'Every saved version of this project: compare and restore' }, // shown once History loads (user, 12 Dec 2026: no toolbar button)
    ...(globalThis.overleafStandalone && !joined ? [{ id: 'local-github', icon: 'cloud_upload', label: 'Save to GitHub', description: 'Save this project to its GitHub repository now' }] : []),
    { id: 'local-projects', icon: 'folder_open', label: 'Saved projects', description: 'Switch to another project stored in this browser' },
    { id: 'local-copies', icon: 'history', label: 'Recovery copies', description: 'Compare this file with an earlier recovery copy' },
    ...(globalThis.overleafStandalone ? [{ id: 'local-deleted', icon: 'restore', label: 'Deleted files', description: 'Restore files deleted from this local project' }] : []),
    { id: 'local-export', icon: 'data_object', label: 'Recovery copy (.json)', description: 'Download every file with its saved versions' },
    ...(joined ? [{ id: 'local-savecopy', icon: 'save', label: 'Save a copy on this device', description: 'Only when the owner allows copies' }] : []),
  ]);
  list.querySelector('#local-history').hidden = true;
  // User, 13 Dec 2026: a project saved to GitHub is not "Local only", and its saving is automatic (a manual save stays in Settings > GitHub)
  showGitHub = () => {
    chip.querySelector('.olx-icon').textContent = 'cloud_done'; chip.querySelector('.olx-button-label').textContent = 'GitHub'; chip.dataset.tone = 'connected';
    chip.setAttribute('aria-label', 'GitHub options'); chip.title = 'GitHub options';
    text.innerHTML = globalThis.overleafLocalDisk?.has(location.hash.slice(1)) ? '<strong>Saved to GitHub</strong><small>Saves to its private repository automatically while you work. A temporary copy is kept on this Mac until GitHub has every edit.</small>' : '<strong>Saved to GitHub</strong><small>Saves to its private repository automatically while you work.</small>';
    const item = list.querySelector('#local-github'); if (item) item.hidden = true;
  };
  const wrap = document.createElement('div'); wrap.className = 'olx-menu-wrap'; wrap.append(chip, list);
  const separator = document.createElement('span'); separator.className = 'olx-separator';
  // Project ZIP and PDF downloads live in the editor's File menu (its ZIP link is routed to exportZip below).
  bar.append(ui.button({ id: 'local-review', label: 'Review on server', ariaLabel: 'Review on server', iconName: 'cloud_sync' }), ...(globalThis.overleafStandalone && (!joined || joined.room) ? [ui.button({ id: 'local-share', label: 'Share', ariaLabel: 'Share on this network', iconName: 'share' })] : []), separator, wrap);
  bar.querySelector('#local-status').after(ui.durability());
  ui.mount(bar, { hideLabels: ['Share', 'History'] });
  if (globalThis.overleafStandalone) document.querySelector('#local-review').hidden = true;
}
let project, files, active, pending = Promise.resolve(), failure, nav, controller, outputDigest, history, suggestions, compileRun;
const compiler = new LocalCompiler(), editors = new Map();
// TEX-PKG: installed packages (store.mjs) join each compile as files; their manifest is part of the source key, so a PDF
// made with other package versions is not shown as current. A failed compile that names missing files offers Install.
// RUST-1 R1 (user, 13 Dec 2026): once a TeX installation is chosen in Settings, own compiles run on this Mac's TeX through the helper, which is
// several times faster than the in-browser engine; null (use the browser engine) when it is not chosen, lacks this engine, or the helper is gone.
// User, 13 Dec 2026 ("compilation bugs after some time"): no compile step may wait forever; a stalled one ends the compile with its name, shown even for an automatic compile
const within = (promise, what, seconds = 30) => { let timer; return Promise.race([promise, new Promise((_, reject) => { timer = setTimeout(() => reject(Object.assign(Error(`${what} did not answer within ${seconds} s. Your text is kept; compile again, or reload the page if it keeps happening.`), { stuck: true })), seconds * 1000); })]).finally(() => clearTimeout(timer)); };
let macTeX = null;
async function macCompile(list, draft) {
  try { if (!globalThis.overleafStandalone || joined || localStorage.getItem('latex-local-mac-tex') !== '1') return null; } catch { return null; }
  macTeX ??= (await import('/extension/lan-compile.mjs')).texHost();
  const info = await macTeX.status().catch(() => null);
  if (!info?.directory || !info.engines?.includes(project.compiler)) return null;
  status('Compiling with this Mac’s TeX…');
  const files = list.map(file => { let bytes = typeof file.content === 'string' ? new TextEncoder().encode(file.content) : Uint8Array.from(atob(file.data), c => c.charCodeAt(0));
    if (draft && file.path === project.main) bytes = new TextEncoder().encode('\\PassOptionsToPackage{draft}{graphicx}\\PassOptionsToPackage{draft}{graphics}' + file.content); // same as the browser engine
    return { path: file.path, bytes }; });
  try { const result = await macTeX.compile(files, project.main, project.compiler); return { ...result, success: true }; }
  catch (error) { if (error.log) throw Object.assign(Error(error.message), { log: error.log, latex: true }); macTeX = null; return null; } // a LaTeX error is shown; a missing helper falls back
}
const packageSet = () => import('/extension/packages/store.mjs').then(m => m.compileSet()).catch(() => ({ files: [], manifest: [] }));
const packageHint = log => import('/extension/packages-ui.mjs').then(m => m.compileHint(log)).catch(() => {});
// Unchanged when nothing is installed, so PDFs saved before this feature stay current.
const sourceKey = (list, packages) => fingerprint(project, packages.manifest.length ? [...list, { path: '.texmf/manifest', content: JSON.stringify(packages.manifest) }] : list);   // stays a 64-hex digest (project-store checks it)
let compileLog = 'Compiled locally.\n';
// Native CE+ reuses one editor view for every document: read each document's own text, never another file's.
const textOf = editor => editor?.container.doc?.getSnapshot?.() ?? (editor && editor === active ? editor.facade.getValue() : undefined);
let gitTouch = () => {}, gitCompiled = () => {}; // GH-03: set when the linked-project saver (github-sync.mjs) starts; called on every change that could differ from GitHub
async function flush() {
  for (const editor of editors.values()) editor.container.flush();
  let writing;
  do { writing = pending; await writing; } while (writing !== pending);
  if (failure) throw failure;
}
function outputFiles() {
  if (!project.pdf && !globalThis.overleafStandalone) return [];
  const build = project.pdfImported ? project.pdfDigest : project.outputDigest || project.digest;
  return [...(project.pdf ? ['output.pdf'] : []), ...(project.synctex ? ['output.synctex.gz'] : []), 'output.log'].map(path => ({ path,
    type: path === 'output.pdf' ? 'pdf' : path === 'output.log' ? 'log' : 'synctex.gz', build,
    url: `/recovery/native-output/${project.id}/${build}/${path}`, ...(path === 'output.pdf' ? { size: project.pdf.size, ranges: [], createdAt: new Date() } : {}) }));
}
/** The word under a source caret and which occurrence of it on that line it is (0-based), or undefined. */
function caretWord(text, line, column) {
  const source = text?.split('\n')[line - 1]; if (source === undefined || !Number.isSafeInteger(column)) return;
  const words = [...source.replace(/(?<!\\)%.*/, '').replace(/\\(?:begin|end)\s*\{[^}]*\}/g, m => ' '.repeat(m.length)).matchAll(/\\?[\p{L}\p{N}]+/gu)].filter(m => !m[0].startsWith('\\'));   // never a command name
  const at = words.find(m => m.index <= column && column <= m.index + m[0].length); if (!at || at[0].length < 2) return;
  return { word: at[0], occurrence: words.filter(m => m[0] === at[0] && m.index < at.index).length };
}
// Source → PDF: besides the viewer's yellow line highlight, mark the caret's word itself. The region is the one returned
// to the viewer (PDF points); the mark lives in that page, so it scrolls and zooms with it, and fades like the highlight.
let marking = 0;
function markWord(target, node) {
  document.querySelectorAll('.olx-caret-word').forEach(n => n.remove()); const run = ++marking;
  if (!target) return;
  const place = (tries = 0) => {
    if (run !== marking) return;
    const page = document.querySelector(`.pdfViewer .page[data-page-number="${node.page}"]`), layer = page?.querySelector('.textLayer');
    const points = Number(page?.style.width.match(/\*\s*([\d.]+)px/)?.[1]), scale = points > 0 && page.getBoundingClientRect().width / points;   // pdf.js: width = scale × page points
    if (!layer?.querySelector('span') || !scale) { if (tries < 30) setTimeout(() => place(tries + 1), 100); return; }   // page still rendering
    const origin = page.getBoundingClientRect(), slack = 2 * scale, found = [];
    const area = { left: origin.left + node.x * scale - slack, top: origin.top + node.y * scale - slack, right: origin.left + (node.x + node.width) * scale + slack, bottom: origin.top + (node.y + node.height) * scale + slack };
    for (const span of layer.querySelectorAll('span')) {
      const text = span.firstChild; if (text?.nodeType !== 3) continue;
      for (const m of text.textContent.matchAll(/[\p{L}\p{N}]+/gu)) if (m[0] === target.word) {
        const range = new Range(); range.setStart(text, m.index); range.setEnd(text, m.index + m[0].length); const r = range.getBoundingClientRect();
        if (r.left + r.width / 2 >= area.left && r.left + r.width / 2 <= area.right && r.top + r.height / 2 >= area.top && r.top + r.height / 2 <= area.bottom) found.push(r);
      }
    }
    if (!found.length) return;   // e.g. the word was typeset by a macro or inside math
    found.sort((a, b) => Math.abs(a.top - b.top) > 2 ? a.top - b.top : a.left - b.left);
    const rect = found[target.occurrence]; if (!rect) return;   // no substitute when this occurrence was not typeset
    const mark = document.createElement('div'); mark.className = 'olx-caret-word';
    Object.assign(mark.style, { position: 'absolute', zIndex: 3, left: rect.left - origin.left - 1 + 'px', top: rect.top - origin.top - 1 + 'px', width: rect.width + 2 + 'px', height: rect.height + 2 + 'px',
      background: 'rgba(255, 110, 0, 0.35)', outline: '2px solid rgb(225, 75, 0)', borderRadius: '2px', pointerEvents: 'none', transition: 'opacity 1s' });
    page.append(mark);
    setTimeout(() => { mark.style.opacity = '0'; setTimeout(() => mark.remove(), 1100); }, 1100);   // the viewer's highlight shows for ~1.1 s, then fades over 1 s
  };
  place();
}
function download(bytes, name, type = 'application/octet-stream') {
  const url = URL.createObjectURL(new Blob([bytes], { type })), link = document.createElement('a'); link.href = url; link.download = name; link.click(); setTimeout(() => URL.revokeObjectURL(url), 1000);
}
try {
  const stored = await api.read(location.hash.slice(1)); project = stored.project; files = new Map(stored.files.map(file => [file.path, file]));
  navigator.locks?.request('latex-local-open:' + project.id, () => new Promise(() => {})); // held while this tab is open: the projects page never deletes an open temporary copy
  // Stable local UUID namespace keeps native preferences across reloads without using a shared project's ID.
  const clientProject = project.id.replaceAll('-', '').slice(0, 24);
  let sourceOf;
  if (globalThis.overleafStandalone) { // AG-07: history must know the saved text before an editor opens it; a joined session keeps its history in memory
    const { History, sourceOf: named } = await import('/extension/history.mjs'); sourceOf = named;
    history = new History(project.id, () => active && { doc: active.container.doc_id, facade: active.facade, view: active.facade.view }, { joined: !!joined });
    await history.open([...files.values()]);
  }
  if (!project.native?.scripts?.length || !project.native?.meta?.length) throw Error('Prepare this project again while connected to save the native editor');
  for (const item of project.native.meta) {
    if (!/^ol-[\w-]+$/.test(item.name) || /csrf|token|session|analytics/i.test(item.name) || typeof item.content !== 'string') throw Error('Invalid saved editor metadata');
    if (item.type === 'boolean' && typeof item.present !== 'boolean') throw Error('Prepare this project again to save native settings');
    const meta = document.createElement('meta'); meta.name = item.name; if (item.type !== 'boolean' || item.present) meta.content = item.content; if (item.type) meta.dataset.type = item.type; document.head.append(meta);
  }
  const setMeta = (name, value, type) => {
    let node = document.querySelector(`meta[name="${name}"]`); if (!node) { node = document.createElement('meta'); node.name = name; document.head.append(node); }
    if (type === 'boolean') { if (value) node.setAttribute('content', ''); else node.removeAttribute('content'); }
    else node.content = type === 'json' ? JSON.stringify(value) : String(value);
    if (type) node.dataset.type = type;
  };
  if (globalThis.overleafStandalone) try { const caps = JSON.parse(document.querySelector('meta[name="ol-capabilities"]')?.content || '[]'); setMeta('ol-capabilities', caps.filter(c => c !== 'chat'), 'json'); } catch { /* left as saved */ } // no chat service here; also for projects saved with it
  if (globalThis.overleafStandalone) setMeta('ol-learnedWords', learnedWords(), 'json'); // spell check's "Add to dictionary" words, kept in this browser (dead-end audit, 13 Dec 2026)
  setMeta('ol-project_id', clientProject); setMeta('ol-user_id', project.account); setMeta('ol-csrfToken', 'local-only');
  for (const name of ['ol-shouldLoadHotjar', 'ol-customerIoEnabled', 'ol-showAiFeatures', 'ol-hasTrackChangesFeature']) setMeta(name, false, 'boolean');
  setMeta('ol-wsUrl', '', 'string'); setMeta('ol-useShareJsHash', false, 'boolean'); setMeta('ol-otMigrationStage', 0, 'number');
  setMeta('ol-baseAssetPath', globalThis.overleafStandalone ? '/' : '/recovery/');
  try { const settings = JSON.parse(document.querySelector('meta[name="ol-userSettings"]')?.content || '{}'); if (typeof settings.overallTheme === 'string') globalThis.overleafOfflineToolbar.theme(settings.overallTheme); } catch { /* theme is cosmetic */ }
  const user = JSON.parse(document.querySelector('meta[name="ol-user"]')?.content || '{}');
  const folder = name => ({ _id: crypto.randomUUID().replaceAll('-', '').slice(0, 24), name, docs: [], folders: [], fileRefs: [] });
  const root = folder(''), assets = new Map(), folders = new Map([[root._id, { node: root, path: '' }]]);
  const ensureFolder = path => {
    let parent = root, prefix = '';
    for (const part of path.split('/').filter(Boolean)) {
      prefix = prefix ? prefix + '/' + part : part;
      let child = parent.folders.find(f => f.name === part);
      if (!child) { child = folder(part); parent.folders.push(child); folders.set(child._id, { node: child, path: prefix }); }
      parent = child;
    }
    return parent;
  };
  for (const path of project.folders || []) ensureFolder(path);
  for (const file of files.values()) {
    const parts = file.path.split('/'), name = parts.pop(), parent = ensureFolder(parts.join('/'));
    if (file.doc) parent.docs.push({ _id: file.doc, name });
    else { const id = crypto.randomUUID().replaceAll('-', '').slice(0, 24); parent.fileRefs.push({ _id: id, name, hash: '' }); assets.set(id, file); }
  }
  const cursors = new Map(); // session-name -> last caret, for getConnectedUsers
  const events = new Map(), broadcast = (name, ...args) => { for (const listener of [...(events.get(name) || [])]) listener(...args); };
  const socket = { connected: false, connecting: false, sessionid: crypto.randomUUID(), transports: [],
    connect() { this.connected = true; setTimeout(() => {
      broadcast('connect'); broadcast('joinProjectResponse', { protocolVersion: 2, publicId: this.sessionid, permissionsLevel: 'owner',
        project: { _id: clientProject, name: project.name || document.querySelector('meta[name="ol-projectName"]')?.content || project.main,
          rootDoc_id: files.get(project.main)?.doc, rootFolder: [structuredClone(root)], compiler: project.compiler, spellCheckLanguage: (() => { try { return localStorage.getItem(language(project.id)) ?? ''; } catch { return ''; } })(),
          features: {}, tokens: {}, members: [], invites: [], owner: { ...user, _id: project.account },
          publicAccesLevel: 'private', trackChangesState: false } });
    }, 100); }, disconnect() { this.connected = false; broadcast('disconnect'); } };
  const transport = { socket, on(name, listener) { if (!events.has(name)) events.set(name, new Set()); events.get(name).add(listener); return this; },
    removeListener(name, listener) { events.get(name)?.delete(listener); return this; },
    connect() { socket.connect(); }, disconnect() { socket.disconnect(); },
    emit(name, ...args) {
      const callback = typeof args.at(-1) === 'function' ? args.pop() : () => {};
      if (name === 'joinDoc') {
        const file = [...files.values()].find(file => file.doc === args[0]);
        if (!file) { callback(Error('Local source is missing')); return; }
        const reply = (text, version) => callback(null, text.split('\n').map(line => unescape(encodeURIComponent(line))), version, [], { changes: [], comments: [] }, 'sharejs-text-ot', { canSkipLeaveDoc: false });
        if (lan) Promise.resolve(lan.join(file.path)).then(state => { if (joined && state) history?.adopt(file.doc, state.spans, state.text.length); return state; }).then(state => state ? reply(state.text, state.v) : reply(file.content, file.revision), error => callback(error));
        else reply(file.content, file.revision);
      } else if (name === 'applyOtUpdate') {
        const [doc, update] = args;
        const editor = editors.get(doc), version = editor?.container.doc?.getVersion(), text = textOf(editor), known = [...files.values()].find(file => file.doc === doc);
        const taken = !lan && known && typeof text === 'string' ? history?.capture(doc, text, known.content) : undefined; // who wrote it, read in the same turn as the text
        const src = lan ? history?.outgoing(doc) ?? 'd' : undefined;
        pending = pending.then(async () => {
          if (failure) throw failure;
          const file = [...files.values()].find(file => file.doc === doc), gone = () => ![...files.values()].some(file => file.doc === doc);
          if (lan && !file) { callback(null); return; } // the file was deleted in the shared session: nothing to save
          if (!editor || !file || (!lan && update.v !== version) || typeof text !== 'string') throw Error('Local source version changed');
          // Shared: the owner's log orders and transforms the edit; the acknowledgement carries the version it was applied at.
          const applied = lan ? await lan.edit(file.path, { ...update, src }).catch(error => { if (gone()) return null; throw error; }) : update.v;
          if (applied === null) { callback(null); return; }
          if (lan) persist(file.path, joined ? textOf(editors.get(doc)) : lan.text(file.path)); // saved after the acknowledgement; shared text is authoritative
          else { const next = await (taken ? history.save(file, text, taken, () => api.save(file, text)) : api.save(file, text)); files.set(next.path, next); void suggestions?.saved(doc, text); }
          nav = undefined; callback(null); if (applied !== null) broadcast('otUpdateApplied', { doc, v: applied }); // null: an explicit reconciliation dropped or replaced it
          status('Saved in this browser. PDF may be from an earlier compilation.'); report('device');
        }).catch(error => {
          failure = error; if (lan) console.warn('[lan] edit failed:', error.message); status(error.message + ' Export your work before closing.', true); report('visible');
          // Keep the unsaved OT operation pending; an error acknowledgement opens a modal that blocks export.
          socket.disconnect();
        });
      } else if (name === 'leaveDoc') void pending.then(() => callback(failure || null));
      else if (name === 'clientTracking.updatePosition') { const file = [...files.values()].find(file => file.doc === args[0]?.doc_id); if (lan && file && Number.isSafeInteger(args[0].row) && Number.isSafeInteger(args[0].column)) lan.cursor({ path: file.path, row: args[0].row, column: args[0].column }); callback(null, []); }
      else if (name === 'clientTracking.getConnectedUsers') callback(null, [...cursors.values()].map(c => ({ client_id: c.id, user_id: c.user_id, email: '', first_name: c.name, last_name: '', cursorData: { doc_id: c.doc_id, row: c.row, column: c.column } })));
      else if (['clientTracking.setCursor', 'getConnectedUsers'].includes(name)) callback(null, []);
      else callback(Error('This action requires a connection. Local files are retained.'));
      return this;
    } };
  globalThis.io = { version: '0.9-local', connect: () => transport };
  // ---- LAN sharing glue: the native editor's own client transforms; the owner's log (lan-host.mjs) orders every edit.
  const hue = name => [...new TextEncoder().encode('lan:' + name)].reduce((h, b) => (h * 31 + b) >>> 0, 7).toString(16).padStart(8, '0').repeat(3);
  const persist = (path, text) => {
    const taken = !joined && history && files.get(path)?.doc ? history.takeLogged(files.get(path).doc) : null; // keep the local copy equal to the shared text (the owner's copy is the real one; a participant's is memory only)
    pending = pending.then(async () => {
      const file = files.get(path); if (!file || failure || (file.content === text && !taken?.parts.length)) return;
      const next = await (taken ? history.save(file, text, history.fitted(file.doc, taken, file.content, text), () => api.save(file, text)) : api.save(file, text)); files.set(next.path, next); nav = undefined; gitTouch(); void suggestions?.saved(file.doc, text);
    }).catch(error => { failure = error; status(error.message + ' Export your work before closing.', true); report('visible'); socket.disconnect(); });
  };
  lanEvents.onRemote = (path, { op, v, by }) => {
    const doc = files.get(path)?.doc; if (!doc) return;
    const deliver = () => broadcast('otUpdateApplied', { doc, op, v, meta: { source: 'lan:' + by, user_id: hue(by), ts: Date.now() } });
    history ? history.attribute({ kind: 'remote' }, deliver) : deliver();
    if (joined) setTimeout(() => { const text = textOf(editors.get(doc)); if (typeof text === 'string') persist(path, text); }, 0); else persist(path, lan?.text(path));
  };
  lanEvents.onEntry = (path, entry) => { // before the save of the same text
    const file = files.get(path); if (!file?.doc || !history) return;
    history.logged(file, entry); if (active?.container.doc_id !== file.doc) suggestions?.remote(file.doc, entry.ops);
  };
  lanEvents.onCursor = ({ name, path, row, column }) => {
    const doc = files.get(path)?.doc; if (!doc) return;
    const entry = { id: 'lan:' + name, user_id: hue(name), name, doc_id: doc, row, column }; cursors.set(name, entry);
    broadcast('clientTracking.clientUpdated', { ...entry, email: '' });
  };
  lanEvents.onPeers = names => {
    for (const name of [...cursors.keys()]) if (!names.includes(name)) { broadcast('clientTracking.clientDisconnected', 'lan:' + name); cursors.delete(name); }
    // A known peer makes the editor publish its caret at once; until then it only does so every five minutes.
    for (const name of names) if (!cursors.has(name)) lanEvents.onCursor({ name, path: project.main, row: 0, column: 0 });
  };
  // S2-05: a lost connection locks editing behind a notice; unsent edits stay in this tab's memory until a rejoin reconciles them.
  let notice = null;
  const node = (tag, props) => Object.assign(document.createElement(tag), props);
  const lock = (text, ...controls) => { notice?.remove(); notice = node('div', { className: 'lan-join' }); notice.setAttribute('role', 'alert'); notice.append(node('div', { className: 'lan-panel' })); notice.firstChild.append(node('p', { textContent: text }), ...controls); document.body.append(notice); };
  const unlock = () => { notice?.remove(); notice = null; };
  lanEvents.onLost = (reason, { retrying }) => {
    lanEvents.onAccess?.();
    status(reason, true);
    if (retrying) return lock(reason + '. Reconnecting... Your unsent edits are kept in this tab.');
    const link = node('input', { ariaLabel: 'New join link (empty: the same room)', placeholder: 'New join link (empty: the same room)', autocomplete: 'off', spellcheck: false });
    const code = node('input', { ariaLabel: 'Passcode (empty: the same room)', placeholder: 'Passcode (empty: the same room)', autocomplete: 'off', spellcheck: false }), note = node('p', { role: 'status' });
    const rejoin = node('button', { type: 'button', textContent: 'Rejoin', onclick: async () => {
      note.textContent = 'Connecting...'; const passcode = code.value; code.value = '';
      try { await lan.rejoin({ link: link.value.trim() || undefined, passcode: passcode || undefined }); } catch (error) { note.textContent = error.message; }
    } });
    lock(reason + '. Your unsent edits are kept in this tab until you rejoin or leave.', link, code, rejoin, node('button', { type: 'button', textContent: 'Leave', onclick: () => lan?.leave() }), note);
  };
  lanEvents.onResumed = async conflicts => {
    unlock(); status('Reconnected to the shared project.');
    if (!conflicts.length) return;
    const { reconcile } = await import('/extension/lan-guest.mjs');
    for (const path of conflicts) {
      const file = files.get(path), doc = file?.doc && editors.get(file.doc)?.container.doc;
      if (!doc) { lan?.drop?.(path) ?? lan?.forget(path); continue; } // drop: a deletion made while away may now reach the tree
      const deliver = (op, v) => broadcast('otUpdateApplied', op ? { doc: file.doc, op, v, meta: { source: 'lan:' + (lan?.ownerName ?? 'Owner'), user_id: hue(lan?.ownerName ?? 'Owner'), ts: Date.now() } } : { doc: file.doc, v }); // no op: the acknowledgement shape used for applyOtUpdate
      for (let choice = 'auto', note = ''; lan;) { // the owner's version is never replaced; only this tab's unsent edits are kept or dropped
        try { if (await reconcile(lan, path, doc, deliver, choice)) break; } catch (error) { note = error.message + '. '; }
        choice = await new Promise(resolve => lock(`${note}The owner changed or deleted ${path} while you were away, and your copy has edits the owner's does not. The owner's version is kept either way; where the copies differ beyond your unsent edits, yours is also kept as a new file.`,
          node('button', { type: 'button', textContent: 'Apply my edits on top', onclick: () => resolve('keep') }),
          node('button', { type: 'button', textContent: 'Discard my unsent edits', onclick: () => resolve('discard') })));
        unlock();
      }
    }
  };
  lanEvents.onEnd = async reason => {
    unlock(); lan = null; lanEvents.onAccess?.(); history?.forget(); socket.disconnect(); status(reason, true);
    const ui = await import('/extension/lan-ui.mjs');
    if (removedShown) return;
    if (ui.REMOVED.test(reason)) { // the guest was removed (LAN or internet room): a full-page notice replaces the editor
      removedShown = true; document.querySelectorAll('.lan-join[role=alert]').forEach(card => card.remove());
      const room = joined?.room, owner = room ? room.members.find(member => member.key === room.ownerKey)?.name ?? 'the owner' : joined?.shared.ownerName ?? 'the owner';
      return void ui.removedNotice({ project: project.name || document.querySelector('meta[name="ol-projectName"]')?.content || project.main, owner, copyAt: savedCopyAt, onBack: () => location.assign('/recovery/project-workspace.html') });
    }
    const done = document.createElement('div'); done.setAttribute('role', 'alert'); done.className = 'lan-join';
    const box = document.createElement('p'); box.textContent = reason + '. Editing is locked; any edits not yet acknowledged were not delivered to the owner.';
    done.append(box); document.body.append(done);
  };
  lanEvents.onStopped = () => { lan = null; history?.endShared(); cursors.clear(); status('Sharing stopped. Your project is unchanged on this device.'); };
  if (globalThis.overleafStandalone) { // stage 3 LAN-COMPILE-01: rows under Settings > Network sharing
    import('/extension/lan-compile-ui.mjs').then(m => m.mount({ lan: () => lan, joined: !!joined, events: lanEvents })).catch(error => console.warn('[group] unavailable:', error.message));
  }
  document.querySelector('#local-share')?.addEventListener('click', async () => {
    const button = document.querySelector('#local-share');
    if (joined?.room) { joined.room.showPanel(); return; }
    if (lan?.panel) { lan.panel.hidden = !lan.panel.hidden; if (!lan.panel.hidden) lan.panel.querySelector('.lan-btn')?.focus(); return; }
    button.disabled = true;
    try {
      await flush();
      if ([...editors.values()].some(editor => editor.container.doc?.hasBufferedOps())) throw Error('Finish typing, then share again');
      const source = {
        tree: () => ({ main: project.main, folders: project.folders || [], docs: [...files.values()].filter(file => file.doc).map(file => file.path),
          files: [...files.values()].map(file => ({ path: file.path, bytes: file.doc ? new TextEncoder().encode(file.content) : Uint8Array.from(atob(file.data), char => char.charCodeAt(0)) })) }),
        text(path) { // the owner's open editor is the truth for its document; others come from the saved file
          const file = files.get(path); if (!file?.doc) return null;
          const doc = editors.get(file.doc)?.container.doc;
          return { ...(doc ? { text: doc.getSnapshot(), version: doc.getVersion() } : { text: file.content, version: file.revision }), spans: history?.spans(file.doc) ?? null };
        },
        id: project.id, persist, apply: (op, by, src) => fsApply({ ...op, source: sourceOf(src, by === lan?.name ? undefined : by) }),
      };
      const internet = await import('/extension/p2p-ui.mjs'), choice = await internet.shareChoice();
      if (!choice) return;
      const host = choice.mode === 'lan' ? await (await import('/extension/lan-ui.mjs')).shareFlow({ source, events: lanEvents, name: choice.name })
        : await internet.internetShare({ source, events: lanEvents, name: choice.name });
      for (const file of files.values()) if (file.doc && editors.get(file.doc)?.container.doc) host.join(file.path); // freeze open documents' state before any edit
      lan = host; status(choice.mode === 'lan' ? 'Sharing on this network.' : 'Sharing over the internet. PDFs compile on this computer.'); lanEvents.onSharing?.();
    } catch (error) { status(error.message, true); }
    finally { button.disabled = false; }
  });
  globalThis.overleafNetworkSocket ??= globalThis.WebSocket; // stage 4 room finder only (p2p-signal.mjs: configured broker URLs); the editor keeps no socket
  globalThis.WebSocket = class {
    static CONNECTING = 0; static OPEN = 1; static CLOSING = 2; static CLOSED = 3;
    constructor() { throw Error('Live connections require Connected mode'); }
  };
  navigator.sendBeacon = () => false;
  const NativeWorker = globalThis.Worker;
  globalThis.Worker = class extends NativeWorker {
    constructor(input, options) {
      const url = new URL(input, location.href);
      if (url.origin !== location.origin) throw Error('Offline workers require prepared local resources');
      if (!globalThis.overleafStandalone && url.pathname.startsWith('/js/')) url.pathname = '/recovery' + url.pathname;
      super(url, options);
    }
  };
  globalThis.overleafOfflineNative = Object.freeze({ account: project.account, project: project.project, clientProject, workspace: project.id,
    get savingHeld() { return !!failure; },
    file: doc => [...files.values()].find(file => file.doc === doc),
    attach(facade, container) { active = { facade, container }; editors.set(container.doc_id, active); } });
  if (globalThis.overleafStandalone) { // DOCEXEC-01: nothing research-related loads or connects until the person asks for it
    const research = () => import('/extension/cells-ui.mjs');
    const current = () => { const file = active && [...files.values()].find(item => item.doc === active.container.doc_id); return file && { path: file.path }; };
    const context = { project: () => project.id, clientProject: () => clientProject, shared: () => !!lan || !!joined, file: current, view: () => document.querySelector('.cm-content')?.cmView?.view,
      text: path => { const file = files.get(path); return file?.doc ? textOf(editors.get(file.doc)) ?? file.content : undefined; }, exists: path => files.has(path),
      sources: () => [...files.values()].map(file => ({ path: file.path, content: file.doc ? textOf(editors.get(file.doc)) ?? file.content : undefined })), compileLog: () => compileLog, compiling: () => !!controller,
      // GH-02 (github-ui.mjs): pending edits are saved first, then everything a GitHub snapshot holds is read in one turn; a copy is always a NEW project.
      snapshot: async () => {
        await flush(); const list = resources(), imported = !!project.pdfImported;
        return { main: project.main, compiler: project.compiler, folders: project.folders || [], files: list.map(({ path, content, data, bom }) => content !== undefined ? { path, content, bom } : { path, data }),
          history: await history?.pack(list) ?? null,
          pdf: project.pdf ? { blob: project.pdf, imported, source: imported ? project.pdfDigest : project.outputDigest, stale: !imported && project.outputDigest !== await sourceKey(list, await packageSet()) } : null };
      },
      copy: (name, pulled) => import('/extension/github-snapshot.mjs').then(m => m.openCopy(globalThis.overleafLocalProjects, project.native, name, pulled)),
      // AG-02 (agent.mjs): what an agent may be told about this project. Agents in shared sessions stay refused until AG-05.
      info: () => ({ id: project.id, name: project.name || document.querySelector('meta[name="ol-projectName"]')?.content || project.main, main: project.main, compiler: project.compiler, shared: !!lan || !!joined }),
      list: () => [...files.values()].map(file => ({ path: file.path, kind: file.doc ? 'text' : 'binary', revision: file.revision,
        size: file.doc ? new TextEncoder().encode(textOf(editors.get(file.doc)) ?? file.content).length : Math.floor(file.data.length * 3 / 4) - (file.data.endsWith('==') ? 2 : file.data.endsWith('=') ? 1 : 0) })),
      cursor: () => {
        const file = current(), view = context.view(); if (!file || !view) return;
        const { from, to, head } = view.state.selection.main, at = view.state.doc.lineAt(head), start = view.state.doc.lineAt(from).number, end = view.state.doc.lineAt(to).number;
        return { path: file.path, line: at.number, column: head - at.from + 1, ...(from === to ? {} : { selection: { from_line: start, to_line: end, ...(to - from <= 20000 ? { text: view.state.sliceDoc(from, to) } : { note: 'Long selection: read these lines with read_file' }) } }) };
      } };
    // AG-02/AG-03/AG-07: on/off, suggestions and History. Nothing here loads until it is used or a suggestion waits from before.
    const shareWatch = new Set(), onSharing = [];
    if (history) {
      document.head.append(Object.assign(document.createElement('link'), { rel: 'stylesheet', href: '/extension/agent-ui.css' }));
      const ui = globalThis.overleafOfflineToolbar, place = document.querySelector('#local-share') ?? document.querySelector('#local-bar .olx-separator'), chips = document.querySelector('#local-bar .olx-menu-wrap');
      const opener = document.querySelector('#local-history'); opener.hidden = false;
      opener.onclick = () => import('/extension/history-ui.mjs').then(m => m.toggleHistory(history, context)).catch(error => status(error.message, true));
      const capsule = document.createElement('div'); capsule.className = 'olx-glass olx-capsule'; capsule.setAttribute('role', 'group'); capsule.setAttribute('aria-label', 'Project'); // one capsule around the bar's buttons
      const members = ['#local-review', '#local-share', '#local-bar .olx-separator'].map(selector => document.querySelector(selector)).filter(Boolean); members[0].before(capsule); capsule.append(...members, chips);
      let loading; const policy = await import('/extension/core.mjs'), access = texReady => ({ savingHeld: !!failure, joined: !!joined, connected: lan?.state === 'live', grant: lan?.grant ?? null, internet: !!joined?.room, texReady });
      Object.assign(context, {
        status,
        // AG-05: who may use agents is latex-core policy.agentBlocked (the owner; an internet participant; a LAN participant with TeX on this computer; participants only with copy permission)
        blockedNow: () => policy.run('policy.agentBlocked', access(true)).reason,
        blocked: async () => { const first = policy.run('policy.agentBlocked', access()); return first.needTex ? policy.run('policy.agentBlocked', access(await (await import('/extension/lan-compile-ui.mjs')).texReady())).reason : first.reason; },
        // A participant's unopened files are kept current only when asked for; the owner's are always current.
        refresh: async path => {
          if (!joined || !lan) return;
          const paths = path === undefined ? [...files.values()].filter(file => file.doc).map(file => file.path) : [path];
          for (let at = 0; at < paths.length; at += 20) await Promise.all(paths.slice(at, at + 20).map(async name => {
            const file = files.get(name); if (!file?.doc || editors.get(file.doc)?.container.doc) return;
            const state = await lan.join(name), now = files.get(name); if (!now || editors.get(now.doc)?.container.doc) return;
            history.adopt(now.doc, state.spans, state.text.length); if (now.content !== state.text) files.set(name, await api.save(now, state.text));
          }));
        },
        settled: async doc => { // an approved change is sent alone, so that its mark covers exactly its own text
          if (!lan) return;
          for (let wait = 0; editors.get(doc)?.container.doc?.hasBufferedOps(); wait++) { if (wait > 50) throw Error('Finish typing, then approve again'); editors.get(doc).container.flush(); await new Promise(resolve => setTimeout(resolve, 100)); }
        },
        flush: async doc => { if (lan) return editors.get(doc)?.container.flush(); await flush(); }, // alone: until the text is stored; sharing: send it now, never wait for the owner
        savingHeld: () => !!failure, file: doc => doc === undefined ? current() : [...files.values()].find(file => file.doc === doc), named: path => files.get(path), // file(): the open file for Run cell (cells-ui); file(doc): that file for suggestions
        taken: path => files.has(path) || [...folders.values()].some(folder => folder.path === path), live: doc => !!editors.get(doc)?.container.doc,
        chip: node => chips.before(node), toolbar: node => place.before(node), onShared: listener => shareWatch.add(listener),
        fs: ({ source, file, ...op }) => lan ? lan.fs({ ...op, src: `a:${source.agent}`, ...(op.kind === 'put' ? { bytes: new TextEncoder().encode(file.content) } : {}) }) : fsApply({ ...op, file, source }),
        saveClosed: (path, before, text, take, record, src) => {
          if (lan) return (async () => { // shared: the same ordered log as everyone's edits
            const state = await lan.join(path); if (!state || state.text !== before) throw Error('The file changed. Review the suggestion again.');
            await lan.edit(path, { v: state.v, src, op: record.flatMap(change => [...(change.del ? [{ p: change.at, d: change.del }] : []), ...(change.ins ? [{ p: change.at, i: change.ins }] : [])]) });
            if (joined) { const now = files.get(path); if (now?.content === before) files.set(path, await api.save(now, text)); } else persist(path, lan.text(path));
            status('Saved in the shared project.');
          })();
          // a file no editor holds: the same save queue as typing, refused when the text is no longer the one shown
          const job = pending.then(async () => {
            const file = files.get(path); if (failure) throw failure;
            if (!file?.doc || file.content !== before || editors.get(file.doc)?.container.doc) throw Error('The file changed. Review the suggestion again.');
            const next = await history.save(file, text, take(file.doc), () => api.save(file, text)); files.set(next.path, next); nav = undefined;
            status('Saved in this browser. PDF may be from an earlier compilation.'); report('device');
          });
          pending = job.catch(() => {}); return job;
        },
        // GH-06 (github-merge.mjs): changes brought in from GitHub, on the paths an approved agent change takes: an existing text file through its
        // editor or the save queue (one edit spanning what differs, from latex-core ot.diff; attributed to an unknown author), anything else as a file put or removal.
        applyIncoming: async ops => {
          const { diff } = await import('/extension/lan-ot.mjs');
          for (const op of ops) {
            if (op.kind !== 'text') { await fsChange(op.kind === 'remove' ? { kind: 'remove', from: op.from } : { kind: 'put', path: op.path, bytes: op.bytes, doc: op.doc }); continue; }
            const file = files.get(op.path), before = context.text(op.path), after = op.text;
            if (!file?.doc || typeof before !== 'string' || typeof after !== 'string') throw Error(`${op.path} is no longer a text file here. Nothing more was changed`);
            if (before === after) continue;
            const parts = diff(before, after), change = { at: parts[0].p, del: parts.find(c => c.d !== undefined)?.d ?? '', ins: parts.find(c => c.i !== undefined)?.i ?? '' };
            if (active?.container.doc_id === file.doc) active.facade.cmChange([{ from: change.at, to: change.at + change.del.length, insert: change.ins }]);
            else if (editors.get(file.doc)?.container.doc) throw Error(`Close ${op.path} in the other editor, then try again`);
            else await context.saveClosed(op.path, before, after, doc => history.explicit(doc, [change], { kind: 'u' }), [change], 'u');
          }
        },
        compile: async signal => { // the editor's own Recompile, so the PDF pane follows; joins a compile that is already running
          let run = controller && compileRun;
          if (!run) {
            const before = compileRun; let direct; dispatchEvent(new Event('pdf:recompile'));
            for (let wait = 0; compileRun === before && wait < 20; wait++) { signal.throwIfAborted(); await new Promise(resolve => setTimeout(resolve, 100)); }
            if (compileRun === before) direct = await localFetch(`/project/${clientProject}/compile`, { method: 'POST', body: '{}' }); // e.g. the PDF pane is closed
            if (compileRun === before) throw Error((await direct.json()).error ?? 'The compile did not start');
            run = compileRun;
            const stop = () => controller?.abort(); signal.addEventListener('abort', stop); run.then(() => signal.removeEventListener('abort', stop));
          }
          return Promise.race([run, new Promise((_, reject) => signal.addEventListener('abort', () => reject(Error('Canceled')), { once: true }))]);
        },
        pdf: async () => project.pdf && !project.pdfImported ? { blob: project.pdf, stale: await (async () => { await flush(); return project.outputDigest !== await sourceKey([...files.values()], await packageSet()); })() } : null,
        locate: async ({ path, line, page, x, y }) => {
          await flush();
          if (!project.synctex || project.pdfImported || project.outputDigest !== await sourceKey([...files.values()], await packageSet())) throw Error('The PDF is older than the source. Compile first.');
          nav ??= await navigation(project.synctex, project, [...files.values()]); outputDigest = project.outputDigest;
          if (path === undefined) { const node = backward(nav, page, x, y); return node && { path: node.path, line: node.line }; }
          const node = forward(nav, path, line); return node && { page: node.page, x: node.x, y: node.y, width: node.width, height: node.height, line: node.line };
        },
        suggestions: () => loading ??= import('/extension/suggestions.mjs').then(async m => { suggestions = m.createSuggestions(context, history); await suggestions.load(); return suggestions; }),
      });
      lanEvents.onAccess = () => { for (const listener of shareWatch) void listener(); };
      onSharing.push(lanEvents.onAccess);
      lanEvents.onFork = (paths, forked = []) => import('/extension/copy-merge.mjs').then(m => m.offerFork(context, forked)).catch(error => console.warn('[copy] fork card unavailable:', error.message)); // S4-06: this group's text after a room split
      if (joined) import('/extension/copy-merge.mjs').then(m => m.offer(context, joined)).catch(error => console.warn('[copy] merge-back unavailable:', error.message)); // SU-11: offline changes of a copy of this room
      if (history.available) history.all('suggestions').then(waiting => { if (waiting.length) return context.suggestions(); }).catch(() => {});
    }
    const inFile = pattern => event => event.target instanceof Element && !!event.target.closest('.cm-editor') && pattern.test(current()?.path ?? '');
    const inCode = inFile(/\.(?:py|r)$/i), inCells = inFile(/\.(?:py|r|ipynb)$/i);   // .ipynb: right-click converts; it never runs
    addEventListener('contextmenu', event => { if (inCells(event)) { event.preventDefault(); research().then(m => m.cellMenu(context, event)); } }, true);
    addEventListener('keydown', event => { if (event.key === 'Enter' && (event.metaKey || event.ctrlKey) && !event.shiftKey && !event.altKey && inCode(event)) { event.preventDefault(); event.stopPropagation(); research().then(m => m.runCell(context)); } }, true);
    // User, 13 Dec 2026: compile-menu options the local compiler cannot honour are hidden: Syntax checks (needs chktex, not shipped) and
    // Compile error handling (BusyTeX always halts on the first error): the two groups after the one holding "[draft]", each ended by a divider.
    addEventListener('click', () => requestAnimationFrame(() => {
      const fast = [...document.querySelectorAll('.subdued')].find(node => node.textContent === '[draft]')?.closest('li');
      if (!fast || fast.dataset.olxTrimmed) return;
      const items = [...fast.parentElement.children], divider = li => !!li.querySelector('hr') || li.getAttribute('role') === 'separator';
      let at = items.indexOf(fast); while (at < items.length && !divider(items[at])) at++;
      for (let groups = 0, i = at + 1; i < items.length && groups < 2; i++) { items[i].hidden = true; if (divider(items[i])) groups++; }
      fast.dataset.olxTrimmed = '1';
    }), true);
    // Dead-end audit (13 Dec 2026): editor entries that lead to server pages or features that do not exist in the standalone app are hidden
    if (globalThis.overleafStandalone) addEventListener('click', () => requestAnimationFrame(() => {
      for (const link of document.querySelectorAll('a[href="/user/settings"]')) (link.closest('li') ?? link).hidden = true; // Settings > Account settings
      const halt = document.getElementById('setting-stopOnFirstError'); if (halt) (halt.closest('.ide-setting') ?? halt.parentElement).hidden = true; // BusyTeX always stops at the first error
      for (const item of document.querySelectorAll('[role=menuitem], .dropdown-item')) if (item.textContent.trim() === 'Open PDF in separate tab') (item.closest('li') ?? item).hidden = true;
    }), true);
    // File > Show version history opens the server's history view; the standalone app's History is the chip menu's
    if (globalThis.overleafStandalone) addEventListener('click', event => {
      const item = event.target.closest?.('[role=menuitem], .dropdown-item'); if (item?.textContent.trim() !== 'Show version history') return;
      event.preventDefault(); event.stopPropagation(); document.querySelector('#local-history')?.click();
    }, true);
    addEventListener('click', () => requestAnimationFrame(() => { if (document.querySelector('.ide-settings-tab-nav') && !document.getElementById('ide-settings-tabs-tab-this-computer')) import('/extension/settings-dialog.mjs').then(m => m.install(context)); /* GH-09: the dialog by topic, search and scope tags */ }), true);
    lanEvents.onSharing = () => { for (const listener of onSharing) listener(); return research().then(m => m.revoke(project.id)); };
    // GH-03 (github-sync.mjs): a project linked to GitHub is saved in the background (default every five minutes). It starts quietly and never holds up editing or compiling.
    if (!joined) Promise.all([import('/extension/github-sync.mjs'), import('/extension/lan-compile.mjs')]).then(async ([m, c]) => {
      const host = c.texHost(), view = () => lan ? lan.publishView ?? { me: 'host', coordinator: 'host', roles: { host: 'copy' }, succession: [] } : null; // a LAN host is always the coordinator
      const sync = await m.githubSync({ host, project: project.id, store: api, snapshot: context.snapshot, apply: context.applyIncoming, room: view }).start();
      // GH-05 (github-people.mjs): the internet room this computer owns, for removals that cover both the room and GitHub
      const room = () => lan?.internetRoom ? { members: lan.internetRoom.members, remove: key => lan.internetRoom.remove(key) } : null;
      Object.assign(context, { host, sync, room }); gitTouch = () => sync.touch(); gitCompiled = () => sync.compiled().catch(() => {}); if (sync.linked) showGitHub();
      const people = () => import('/extension/github-people.mjs').then(p => p.revokeStale(host, project.id, room())).catch(error => console.warn('[github] access check:', error.message));
      { const before = lanEvents.onMembers; lanEvents.onMembers = (...a) => { const r = before?.(...a); people(); return r; }; } // a linked member removed or limited to live work loses repository access
      for (const name of ['onRole', 'onMembers', 'onStopped', 'onSharing']) { const before = lanEvents[name]; lanEvents[name] = (...a) => { const r = before?.(...a); sync.roomChanged(); return r; }; } // who saves may have changed
      addEventListener('pagehide', () => { sync.final().catch(() => {}); }); // best effort only: the queue is already stored
    }).catch(error => console.warn('[github] saving unavailable:', error.message));
    // Local only menu > Save to GitHub (user, 12 Dec 2026): a linked project saves now; otherwise Settings > GitHub opens to link it.
    document.querySelector('#local-github')?.addEventListener('click', async () => {
      if (!context.sync?.linked) {
        document.querySelector('button[aria-label="Settings"]')?.click();
        for (let tries = 0; tries < 40; tries++) { const tab = document.getElementById('ide-settings-tabs-tab-github'); if (tab) { tab.click(); return; } await new Promise(r => setTimeout(r, 50)); }
        return status('Open Settings > GitHub to link this project to a repository.', true);
      }
      status('Saving to GitHub…');
      try { const r = await context.sync.saveNow(); if (!r?.ok) throw Error(r?.message || 'GitHub did not accept the save'); status(r.unchanged ? 'Nothing changed: GitHub already has this version.' : 'Saved to GitHub.'); }
      catch (error) { status(error.message, true); }
    });
    // transport for research-ui.mjs (math check, analyses); the helper is reached only when that UI runs something
    globalThis.overleafResearchRun = (job, options) => research().then(m => m.researchRun(context, job, options));
  }
  // Native reference completion reads the current snapshot through history-shaped endpoints, even offline.
  let snapshotVersion = 0, snapshotFiles = new Map();
  const snapshot = async () => {
    await flush();
    const result = new Map();
    for (const file of files.values()) {
      if (typeof file.content === 'string') result.set(file.path, { content: file.content });
      else {
        const bytes = Uint8Array.from(atob(file.data), char => char.charCodeAt(0));
        const hash = [...new Uint8Array(await crypto.subtle.digest('SHA-1', bytes))].map(byte => byte.toString(16).padStart(2, '0')).join('');
        result.set(file.path, { hash, byteLength: bytes.length });
      }
    }
    return result;
  };
  const originalFetch = globalThis.fetch.bind(globalThis);
  const MIRROR_ORIGINS = new Set(["https://ftp.fau.de", "https://mirror.init7.net", "https://ftp.snt.utwente.nl", "https://ctan.mirror.garr.it", "https://mirrors.mit.edu", "https://ctan.math.illinois.edu", "https://mirror.aarnet.edu.au", "https://mirrors.tuna.tsinghua.edu.cn"]);
  const change = async action => {
    if (!joined) await flush(); // a participant's copy is memory only, and its pending edits may wait on the owner, who waits on this change
    const saved = await api.change(project, [...files.values()], action);
    project = saved.project; files = new Map(saved.files.map(file => [file.path, file])); nav = undefined;
    status('Saved in this browser. PDF may be from an earlier compilation.'); report('device');
    return saved;
  };
  const entity = (kind, id) => {
    for (const parent of folders.values()) {
      const list = parent.node[{ doc: 'docs', file: 'fileRefs', folder: 'folders' }[kind]];
      const node = list?.find(node => node._id === id);
      if (node) return { node, parent, list, path: parent.path ? parent.path + '/' + node.name : node.name };
    }
    throw Error('Local file or folder is missing');
  };
  const split = path => { const at = path.lastIndexOf('/'); return [path.slice(0, Math.max(0, at)), path.slice(at + 1)]; };
  const folderAt = path => [...folders.values()].find(folder => folder.path === path);
  const toBase64 = bytes => { let text = ''; for (let i = 0; i < bytes.length; i += 0x8000) text += String.fromCharCode(...bytes.subarray(i, i + 0x8000)); return btoa(text); };
  /** One file-tree change by project path ({kind:'folder'|'doc', path} | {kind:'put', path, file|bytes, doc} | {kind:'relocate', from, to} | {kind:'remove', from}):
   * saved through the project API and shown in the native tree. Local edits, the sharing owner (lan-host source.apply) and a
   * participant replaying an owner-accepted change (lan-guest onFs) all come through here. */
  const fsApply = async op => { gitTouch(); try { return await fsApplyOp(op); } finally { gitTouch(); } }; // before and after: a save that starts in between must not clear the change
  const fsApplyOp = async op => {
    const origin = op.source ?? (op.src !== undefined || lan ? sourceOf?.(op.src, op.by === lan?.name ? undefined : op.by) : undefined) ?? { kind: 'd' };
    if (op.kind === 'folder' || op.kind === 'doc') {
      if (!joined) await flush();
      const [dir, name] = split(op.path), parent = folderAt(dir);
      if (!parent || !name) throw Error('Invalid local parent or name');
      const next = await api.add(project, op.kind, op.path); project = next.project; nav = undefined;
      let entity;
      if (next.file) { files.set(op.path, next.file); await history?.event('created', origin, next.file, { content: '' }); entity = { _id: next.file.doc, name }; parent.node.docs.push(entity); }
      else { entity = folder(name); parent.node.folders.push(entity); folders.set(entity._id, { node: entity, path: op.path }); }
      broadcast(next.file ? 'reciveNewDoc' : 'reciveNewFolder', parent.node._id, structuredClone(entity));
      return entity;
    }
    if (op.kind === 'put') {
      const resource = op.file ?? (op.doc ? { path: op.path, content: new TextDecoder('utf-8', { fatal: true }).decode(op.bytes), ...(hasBom(op.bytes) ? { bom: true } : {}) } : { path: op.path, data: toBase64(op.bytes) });
      await change({ kind: 'put', file: resource });
      const saved = files.get(resource.path), parts = saved.path.split('/'), name = parts.pop(), previousFolders = new Set(folders.keys());
      const folder = ensureFolder(parts.join('/'));
      // Nested upload folders must reach both the adapter and the native tree.
      for (const [id, entry] of folders) if (!previousFolders.has(id)) {
        const parentPath = entry.path.split('/').slice(0, -1).join('/'), parentFolder = [...folders.values()].find(folder => folder.path === parentPath);
        broadcast('reciveNewFolder', parentFolder.node._id, { ...entry.node, folders: [], docs: [], fileRefs: [] });
      }
      const node = { _id: saved.doc || crypto.randomUUID().replaceAll('-', '').slice(0, 24), name };
      folder[saved.doc ? 'docs' : 'fileRefs'].push(node);
      if (!saved.doc) assets.set(node._id, saved);
      await history?.event(origin.kind === 'a' ? 'created' : 'imported', origin, saved, saved.doc ? { content: saved.content } : {});
      broadcast(saved.doc ? 'reciveNewDoc' : 'reciveNewFile', folder._id, structuredClone(node));
      return { entity_id: node._id, entity_type: saved.doc ? 'doc' : 'file' };
    }
    if (op.kind === 'main') { await change({ kind: 'settings', main: op.path }); broadcast('rootDocUpdated', files.get(project.main).doc); return {}; }
    if (op.kind !== 'relocate' && op.kind !== 'remove') throw Error('Invalid local project action');
    const from = op.from, remove = op.kind === 'remove', [dir, base] = split(from), within = folderAt(dir);
    const kind = ['doc', 'file', 'folder'].find(kind => within?.node[{ doc: 'docs', file: 'fileRefs', folder: 'folders' }[kind]].some(node => node.name === base));
    if (!kind) throw Error('Local file or folder is missing');
    const item = entity(kind, within.node[{ doc: 'docs', file: 'fileRefs', folder: 'folders' }[kind]].find(node => node.name === base)._id);
    const [toDir, name] = remove ? [dir, base] : split(op.to), parent = remove ? item.parent : folderAt(toDir);
    if (!parent || !name) throw Error('Invalid local destination');
    const to = op.to;
    const gone = [...files.values()].find(file => file.path === from);
    await change(remove ? { kind: 'remove', from } : { kind: 'relocate', from, to });
    await history?.event(remove ? 'deleted' : 'renamed', origin, { path: from, doc: gone?.doc }, remove ? {} : { to });
    item.list.splice(item.list.indexOf(item.node), 1);
    if (!remove) { item.node.name = name; parent.node[{ doc: 'docs', file: 'fileRefs', folder: 'folders' }[kind]].push(item.node); }
    const inside = path => path === from || path.startsWith(from + '/');
    for (const [id, folder] of folders) if (inside(folder.path)) { if (remove) folders.delete(id); else folder.path = to + folder.path.slice(from.length); }
    for (const [id, file] of assets) if (inside(file.path)) { if (remove) assets.delete(id); else assets.set(id, files.get(to + file.path.slice(from.length))); }
    if (remove) for (const [id, editor] of editors) if (![...files.values()].some(file => file.doc === id)) { editors.delete(id); if (active === editor) active = undefined; }
    if (remove) broadcast('removeEntity', item.node._id);
    else {
      if (parent !== item.parent) broadcast('reciveEntityMove', item.node._id, parent.node._id);
      if (name !== base) broadcast('reciveEntityRename', item.node._id, name);
    }
    broadcast('rootDocUpdated', files.get(project.main).doc);
  };
  lanEvents.onFs = fsApply;
  // While sharing, the owner's room checks and orders every change (lan-host.mjs); a participant's change returns once applied here.
  const fsChange = op => lan ? lan.fs(op) : fsApply(op);
  const localFetch = async (input, init) => {
    const url = new URL(typeof input === 'string' || input instanceof URL ? input : input.url, location.href);
    const method = init?.method || (input instanceof Request ? input.method : 'GET');
    // TEX-PKG: GET to the TeX Live mirrors (store.mjs MIRRORS, manifest host_permissions) is the one exception; checked against the signed list.
    if (method === 'GET' && MIRROR_ORIGINS.has(url.origin)) return originalFetch(input, init);
    if (url.origin !== location.origin) return new Response('External requests disabled in Local only mode', { status: 503 });
    if (globalThis.overleafStandalone && url.pathname.startsWith(`/recovery/native-output/${project.id}/`) && url.pathname.endsWith('/output.log')) return new Response(compileLog, { headers: { 'Content-Type': 'text/plain' } });
    if (joined && url.pathname.startsWith(`/recovery/native-output/${project.id}/${project.outputDigest}/`)) { // shared session: the PDF lives in this tab only
      const bytes = url.pathname.endsWith('/output.pdf') ? project.pdf : url.pathname.endsWith('/output.synctex.gz') && project.synctex ? new Blob([project.synctex]) : null;
      if (!bytes) return new Response('Local output unavailable', { status: 404 });
      const range = new Headers(init?.headers ?? (input instanceof Request ? input.headers : undefined)).get('Range')?.match(/^bytes=(\d+)-(\d*)$/);
      const start = range ? Number(range[1]) : 0, end = range ? Math.min(bytes.size - 1, range[2] ? Number(range[2]) : bytes.size - 1) : bytes.size - 1;
      if (range && start > end) return new Response(null, { status: 416 });
      return new Response(bytes.slice(start, end + 1), { status: range ? 206 : 200, headers: { 'Content-Type': 'application/pdf', 'Cache-Control': 'no-store', 'Accept-Ranges': 'bytes', 'Content-Length': String(end - start + 1), ...(range ? { 'Content-Range': `bytes ${start}-${end}/${bytes.size}` } : {}) } });
    }
    if (url.pathname === `/editingSession/${clientProject}` && method === 'PUT') return new Response(null, { status: 204 });
    const editing = url.pathname.match(new RegExp(`^/project/${clientProject}/(doc|file|folder)/([a-f0-9]{24})(?:/(rename|move))?$`));
    if (globalThis.overleafStandalone && editing && (method === 'DELETE' || method === 'POST')) {
      try {
        const item = entity(editing[1], editing[2]), from = item.path;
        const body = method === 'DELETE' ? {} : JSON.parse(init?.body ?? await input.clone().text());
        const parent = editing[3] === 'move' ? folders.get(body.folder_id) : item.parent;
        const name = editing[3] === 'rename' ? body.name : item.node.name;
        if (!parent || typeof name !== 'string' || name.includes('/')) throw Error('Invalid local destination');
        await fsChange(method === 'DELETE' ? { kind: 'remove', from } : { kind: 'relocate', from, to: parent.path ? parent.path + '/' + name : name });
        return new Response(null, { status: 204 });
      } catch (error) { return Response.json({ message: error.message }, { status: 409 }); }
    }
    if (globalThis.overleafStandalone && url.pathname === `/project/${clientProject}/settings` && method === 'POST') {
      try {
        const body = JSON.parse(init?.body ?? await input.clone().text()), main = body.rootDocId === undefined ? undefined : [...files.values()].find(file => file.doc === body.rootDocId)?.path;
        if (body.rootDocId !== undefined && !main) throw Error('Choose an existing text main document');
        if (lan && main !== undefined) await fsChange({ kind: 'main', path: main }); // shared: the owner orders set-main with the other tree changes
        if (!lan || body.compiler !== undefined || body.name !== undefined) await change({ kind: 'settings', main: lan ? undefined : main, compiler: body.compiler, name: body.name });
        if (typeof body.spellCheckLanguage === 'string' && body.spellCheckLanguage.length <= 20) try { localStorage.setItem(language(project.id), body.spellCheckLanguage); } catch { /* not kept */ }
        if (body.compiler !== undefined) broadcast('compilerUpdated', project.compiler);
        if (main !== undefined) broadcast('rootDocUpdated', files.get(project.main).doc);
        return new Response(null, { status: 204 });
      } catch (error) { return Response.json({ message: error.message }, { status: 409 }); }
    }
    if (globalThis.overleafStandalone && url.pathname === '/user/settings' && method === 'POST') {
      try { await change({ kind: 'settings', preferences: JSON.parse(init?.body ?? await input.clone().text()) }); return new Response(null, { status: 204 }); }
      catch (error) { return Response.json({ message: error.message }, { status: 409 }); }
    }
    if (globalThis.overleafStandalone && url.pathname.toLowerCase() === `/project/${clientProject}/upload` && method === 'POST') {
      try {
        const body = init?.body instanceof FormData ? init.body : await input.formData(), file = body.get('qqfile');
        if (!(file instanceof File)) throw Error('Choose a file to upload');
        const parent = folders.get(body.get('targetFolderId') || url.searchParams.get('folder_id') || root._id);
        if (!parent) throw Error('Local upload folder is missing');
        const { readProject } = await import('/extension/imports.mjs'), imported = await readProject([file]);
        if (imported.resources.length !== 1 || imported.folders.length) throw Error('Import ZIP projects from Saved projects');
        const resource = imported.resources[0], directoryPath = body.get('relativePath');
        // Uppy serializes an absent relativePath as the literal string "null".
        const relative = directoryPath && directoryPath !== 'null' ? directoryPath : body.get('name') || file.name;
        resource.path = parent.path ? parent.path + '/' + relative : relative;
        init?.signal?.throwIfAborted();
        const doc = typeof resource.content === 'string';
        // Shared uploads travel as exact bytes; the owner and every peer rebuild the same resource from them.
        const result = await fsChange({ kind: 'put', path: resource.path, doc, ...(lan ? { bytes: doc ? bytesOf(resource, resource) : Uint8Array.from(atob(resource.data), c => c.charCodeAt(0)) } : { file: resource }) });
        return Response.json({ success: true, ...result });
      } catch (error) { return Response.json({ success: false, error: error.message }, { status: 409 }); }
    }
    if (globalThis.overleafStandalone && url.pathname === `/project/${clientProject}/latest/history` && method === 'GET') {
      snapshotFiles = await snapshot(); snapshotVersion = 0;
      return Response.json({ chunk: { startVersion: 0, history: { snapshot: { files: Object.fromEntries(snapshotFiles) }, changes: [] } } });
    }
    if (globalThis.overleafStandalone && url.pathname === `/project/${clientProject}/changes` && method === 'GET') {
      if (Number(url.searchParams.get('since')) !== snapshotVersion) return Response.json({ message: 'Reload the local project snapshot' }, { status: 409 });
      const current = await snapshot(), operations = [];
      for (const [pathname, previous] of snapshotFiles) if (JSON.stringify(current.get(pathname)) !== JSON.stringify(previous)) operations.push({ pathname, newPathname: '' });
      for (const [pathname, file] of current) if (JSON.stringify(snapshotFiles.get(pathname)) !== JSON.stringify(file)) operations.push({ pathname, file });
      snapshotFiles = current;
      if (operations.length) snapshotVersion++;
      return Response.json({ changes: operations.length ? [{ operations, timestamp: new Date().toISOString(), authors: [] }] : [], hasMore: false });
    }
    if (globalThis.overleafStandalone && url.pathname.startsWith(`/project/${clientProject}/blob/`) && method === 'GET') {
      const hash = url.pathname.split('/').at(-1);
      for (const [path, file] of snapshotFiles) if (file.hash === hash) return new Response(Uint8Array.from(atob(files.get(path).data), char => char.charCodeAt(0)));
      return new Response('Local asset unavailable', { status: 404 });
    }
    if (url.pathname === `/project/${clientProject}/flush` && method === 'POST') {
      try { await flush(); return new Response(null, { status: 204 }); }
      catch (error) { return Response.json({ message: error.message }, { status: 409 }); }
    }
    const creating = url.pathname.match(new RegExp(`^/project/${clientProject}/(doc|folder)$`));
    if (creating && method === 'POST') {
      try {
        const body = JSON.parse(init?.body ?? await input.clone().text());
        const parent = folders.get(body.parent_folder_id);
        if (!parent || typeof body.name !== 'string' || body.name.includes('/')) throw Error('Invalid local parent or name');
        const entity = await fsChange({ kind: creating[1], path: parent.path ? parent.path + '/' + body.name : body.name });
        status('Created and saved on this device.');
        return Response.json(entity);
      } catch (error) { return Response.json({ message: error.message }, { status: 409 }); }
    }
    if (url.pathname === `/project/${clientProject}/changes/users` && method === 'GET') return Response.json([]);
    if (url.pathname === `/project/${clientProject}/metadata` && method === 'GET') return Response.json({ projectMeta: project.native.projectMeta || {} });
    const metadata = url.pathname.match(new RegExp(`^/project/${clientProject}/doc/([a-f0-9]{24})/metadata$`));
    if (metadata && method === 'POST') return Response.json({ docId: metadata[1], meta: project.native.projectMeta?.[metadata[1]] || { labels: [], packages: {}, packageNames: [] } });
    if (url.pathname === `/project/${clientProject}/output` && method === 'DELETE') {
      if (controller) return Response.json({ error: 'Compilation already running' }, { status: 409 });
      compiler.carry = undefined;
      return new Response(null, { status: 204 });
    }
    if (url.pathname === `/project/${clientProject}/compile/stop`) { controller?.abort(); return Response.json({ stopped: true }); }
    if (url.pathname === `/project/${clientProject}/compile` && method === 'POST') {
      if (url.searchParams.get('auto_compile') === 'true' && localStorage.getItem(`autocompile_enabled:${clientProject}`) === 'false') {
        status('Autocompile is off. Recompile to update the PDF.');
        return Response.json({ status: 'success', outputFiles: outputFiles(), compileGroup: 'standard', stats: {}, timings: {}, outputFilesArchive: null });
      }
      // User, 13 Dec 2026 ("an error I cannot read under autocompile, server error it says"): an automatic compile that arrives while one runs
      // waits for it and then compiles the latest text; a compile the person starts meanwhile is told so in words (not an HTTP error)
      const automatic = url.searchParams.get('auto_compile') === 'true';
      if (controller && automatic) await compileRun?.catch(() => {});
      if (controller) return Response.json({ status: 'compile-in-progress', error: 'Compilation already running', outputFiles: outputFiles() });
      // Compile mode "Fast [draft]" (user, 13 Dec 2026: make it work): images become boxes for this compile only; its PDF gets its own source key, so it is never taken for the full PDF
      const draft = await (async () => { try { return JSON.parse(init?.body ?? await input.clone().text()).draft === true; } catch { return false; } })();
      const keyOf = (list, packages) => sourceKey(draft ? [...list, { path: '.texmf/draft', content: 'draft' }] : list, packages);
      controller = new AbortController();
      const ended = Promise.withResolvers(), outcome = { ok: false }; compileRun = ended.promise; // agent.mjs waits for the same compile the person sees
      try {
        for (let attempt = 0; ; attempt++) {
          await within(flush(), 'Saving your edits to the project folder');
          const saved = await within(api.read(project.id), 'Reading the project');
          if ([...files.values()].some(file => saved.files.find(other => other.path === file.path)?.revision !== file.revision)) throw Error('Another tab changed this project. Reload before compiling.');
          const packages = await within(packageSet(), 'Reading the installed TeX packages'), digest = await keyOf(saved.files, packages);   // installed TeX packages are part of what a PDF was made from
          // A PDF the person opened stays until they ask to compile: the automatic compile on open must not replace it.
          if (attempt === 0 && url.searchParams.get('auto_compile') === 'true' && project.pdf && project.pdfImported) {
            outcome.ok = true; status('Showing the PDF you opened. Recompile to replace it with a new compile.');
            return Response.json({ status: 'success', outputFiles: outputFiles(), compileGroup: 'standard', stats: {}, timings: {}, outputFilesArchive: null });
          }
          // The editor's automatic compile on open: the saved PDF was compiled from exactly these sources, so show it.
          if (attempt === 0 && url.searchParams.get('auto_compile') === 'true' && project.pdf && project.synctex && project.outputDigest === digest) {
            const savedNav = await navigation(project.synctex, project, [...files.values()]).catch(() => undefined);
            if (savedNav) {
              outcome.ok = true; nav = savedNav; outputDigest = digest; status('Compiled and saved in this browser.');
              return Response.json({ status: 'success', outputFiles: outputFiles(), compileGroup: 'standard', stats: {}, timings: {}, outputFilesArchive: null });
            }
          }
          status('Compiling on this device…');
          const result = await (globalThis.overleafGroupCompile?.(project, saved.files, text => status(text), controller.signal) ?? await within(macCompile(saved.files, draft), 'Compiling with this Mac’s TeX', 120) ?? compiler.compile({ ...project, draft }, [...saved.files, ...packages.files], text => status(text), controller.signal)); // stage 3: the group's TeX when chosen
          compileLog = result.log || 'Compiled locally.\n';
          await within(flush(), 'Saving your edits to the project folder');
          if (controller.signal.aborted) throw Error('Source changed during compilation. Compile again.');
          // Typing (or a participant's edit while sharing) during the compile: compile the latest source instead of reporting an error.
          if (digest !== await keyOf([...files.values()], packages)) { if (attempt < 3) { status('Source changed; compiling the latest version…'); continue; } throw Error('Source changed during compilation. Compile again.'); }
          project = await within(api.output(project, saved.files, new Blob([result.pdf], { type: 'application/pdf' }), result.synctex, digest), 'Storing the PDF');
          nav = await within(navigation(project.synctex, project, [...files.values()]), 'Reading the PDF’s source positions'); outputDigest = digest;
          outcome.ok = true; status('Compiled and saved in this browser.'); packageHint(null); if (url.searchParams.get("auto_compile") !== "true") gitCompiled(); // "after every compile" saving (github-sync.mjs); user, 13 Dec 2026: an automatic compile never saves to GitHub
          return Response.json({ status: 'success', outputFiles: outputFiles(),
            compileGroup: 'standard', stats: {}, timings: {}, outputFilesArchive: null });
        }
      } catch (error) { outcome.message = error.message; compileLog = error.log || error.message; status(error.message + ' Previous PDF retained.', true); packageHint(compileLog); if (automatic && !error.latex && !error.stuck) return Response.json({ status: 'success', outputFiles: outputFiles(), compileGroup: 'standard', stats: {}, timings: {}, outputFilesArchive: null }); // an automatic compile that could not finish (text changed, cancelled): the previous PDF stays, the status line says why
        return Response.json({ status: 'failure', outputFiles: outputFiles() }); } // failure, never 'error' (the editor shows that as an unreadable "Server error"): the log on the right holds the reason
      finally { controller = undefined; ended.resolve({ ...outcome, log: compileLog }); }
    }
    if (url.pathname.startsWith(`/project/${clientProject}/sync/`)) {
      const saved = await api.read(project.id);
      if (!nav || outputDigest !== await sourceKey(saved.files, await packageSet())) return Response.json({ error: 'Recompile current source first' }, { status: 409 });
      if (url.pathname.endsWith('/code')) {
        const path = url.searchParams.get('file')?.split('/').filter(part => part && part !== '.').join('/'), node = forward(nav, path, Number(url.searchParams.get('line')));
        markWord(node?.line === Number(url.searchParams.get('line')) ? caretWord(saved.files.find(file => file.path === path)?.content, node.line, Number(url.searchParams.get('column'))) : undefined, node);
        return node ? Response.json({ pdf: [{ page: node.page, h: node.x, v: node.y, width: node.width, height: node.height }] }) : Response.json({ error: 'No location' }, { status: 404 });
      }
      const node = backward(nav, Number(url.searchParams.get('page')), Number(url.searchParams.get('h')), Number(url.searchParams.get('v')));
      // SyncTeX leaf boxes identify a line, not a column; let the native editor refine the PDF selection.
      return node ? Response.json({ code: [{ file: node.path, line: node.line }] }) : Response.json({ error: 'No location' }, { status: 404 });
    }
    const asset = url.pathname.match(new RegExp(`^/project/${clientProject}/file/([a-f0-9]{24})`));
    if (asset && assets.has(asset[1])) { const file = assets.get(asset[1]); return new Response(file.content ?? Uint8Array.from(atob(file.data), c => c.charCodeAt(0))); }
    const spelling = url.pathname.match(/^\/spelling\/(learn|unlearn)$/);
    if (globalThis.overleafStandalone && spelling && method === 'POST') {
      try {
        const word = JSON.parse(init?.body ?? await input.clone().text()).word;
        if (typeof word !== 'string' || !word || word.length > 100) throw Error('Invalid word');
        const words = new Set(learnedWords()); if (spelling[1] === 'learn') words.add(word); else words.delete(word);
        localStorage.setItem(WORDS, JSON.stringify([...words].slice(-5000)));
        return new Response(null, { status: 204 });
      } catch (error) { return Response.json({ message: error.message }, { status: 400 }); }
    }
    // File > Make a copy: a new local project with the same files, then opened; the editor's own move to /project/<id> does not exist here
    if (globalThis.overleafStandalone && !joined && url.pathname === `/project/${clientProject}/clone` && method === 'POST') {
      try {
        await flush(); const body = JSON.parse(init?.body ?? await input.clone().text()), state = await api.read(project.id);
        const name = typeof body.projectName === 'string' && body.projectName.trim() ? body.projectName.trim().slice(0, 200) : (project.name || project.main) + ' (copy)';
        const id = await api.local(project.native, name, state.files.map(({ path, content, data, bom }) => content !== undefined ? { path, content, bom } : { path, data }), state.project.main, state.project.compiler, undefined, state.project.folders || []);
        location.assign('/recovery/native-workspace.html#' + id); location.reload(); // only the hash differs: reload to open the copy
        return new Promise(() => {}); // the page is replaced: the editor never sees an answer to follow
      } catch (error) { return Response.json({ message: error.message }, { status: 409 }); }
    }
    if (method !== 'GET') return new Response('This action requires a connection', { status: 503 });
    if (/\/messages$/.test(url.pathname)) return Response.json([]);
    return originalFetch(input, init);
  };
  globalThis.fetch = localFetch; globalThis.overleafParticipantFetch = localFetch;
  if (globalThis.overleafStandalone) {
    // The native upload dialog uses XHR; route only its local endpoint through the same guarded adapter. PDF.js also reads
    // chrome-extension: URLs with XHR, so a shared session's in-memory PDF goes through the adapter too, not the service worker.
    const NativeXHR = globalThis.XMLHttpRequest;
    globalThis.XMLHttpRequest = class extends NativeXHR {
      #local; #url; #method; #headers; #state = 0; #result; #text = ''; #buffer; #controller;
      open(method, input, ...args) {
        const url = new URL(input, location.href); this.#method = method.toUpperCase(); this.#headers = new Headers();
        this.#local = url.origin === location.origin && ((this.#method === 'POST' && url.pathname.toLowerCase() === `/project/${clientProject}/upload`) ||
          (!!joined && this.#method === 'GET' && url.pathname.startsWith('/recovery/native-output/')));
        this.#url = url.href; this.#result = undefined; this.#text = ''; this.#buffer = undefined; this.#state = 1;
        return super.open(method, input, ...args);
      }
      setRequestHeader(name, value) { if (this.#local) this.#headers.set(name, value); else super.setRequestHeader(name, value); }
      get readyState() { return this.#local ? this.#state : super.readyState; }
      get status() { return this.#local ? this.#result?.status || 0 : super.status; }
      get statusText() { return this.#local ? this.#result?.statusText || '' : super.statusText; }
      get responseText() { return this.#local ? this.#text : super.responseText; }
      get response() { return this.#local ? this.#buffer ?? (this.responseType === 'json' ? (this.#text ? JSON.parse(this.#text) : null) : this.#text) : super.response; }
      get responseURL() { return this.#local ? this.#url : super.responseURL; }
      getResponseHeader(name) { return this.#local ? this.#result?.headers.get(name) || null : super.getResponseHeader(name); }
      getAllResponseHeaders() { return this.#local ? [...(this.#result?.headers || [])].map(([key, value]) => `${key}: ${value}\r\n`).join('') : super.getAllResponseHeaders(); }
      send(body) {
        if (!this.#local) return super.send(body);
        const controller = this.#controller = new AbortController();
        const timer = this.timeout ? setTimeout(() => { this.abort(); this.dispatchEvent(new ProgressEvent('timeout')); }, this.timeout) : undefined;
        this.dispatchEvent(new ProgressEvent('loadstart')); this.upload.dispatchEvent(new ProgressEvent('loadstart'));
        void (async () => {
          try {
            const result = await localFetch(this.#url, { method: this.#method, headers: this.#headers, ...(this.#method === 'POST' ? { body } : {}), signal: controller.signal });
            const buffer = this.responseType === 'arraybuffer' ? await result.arrayBuffer() : undefined, text = buffer ? '' : await result.text(); if (controller.signal.aborted) return;
            this.#result = result; this.#text = text; this.#buffer = buffer; this.#state = 4;
            if (this.#method === 'POST') {
              this.upload.dispatchEvent(new ProgressEvent('progress', { lengthComputable: true, loaded: body.get('qqfile')?.size || 0, total: body.get('qqfile')?.size || 0 }));
              this.upload.dispatchEvent(new ProgressEvent('load')); this.upload.dispatchEvent(new ProgressEvent('loadend'));
            } else this.dispatchEvent(new ProgressEvent('progress', { lengthComputable: true, loaded: buffer?.byteLength ?? text.length, total: buffer?.byteLength ?? text.length }));
            this.dispatchEvent(new Event('readystatechange')); this.dispatchEvent(new ProgressEvent('load')); this.dispatchEvent(new ProgressEvent('loadend'));
          } catch { if (!controller.signal.aborted) { this.#state = 4; this.dispatchEvent(new ProgressEvent('error')); this.dispatchEvent(new ProgressEvent('loadend')); } }
          finally { clearTimeout(timer); }
        })();
      }
      abort() {
        if (!this.#local) return super.abort();
        this.#controller?.abort(); this.#state = 0;
        this.dispatchEvent(new ProgressEvent('abort')); this.dispatchEvent(new ProgressEvent('loadend'));
      }
    };
  }
  const resources = () => [...files.values()].map(file => { const text = textOf(editors.get(file.doc)); return typeof text === 'string' ? { ...file, content: text } : file; });
  async function exportZip() {
    try { if (joined) await joined.shared.exportCopy('export'); download(await projectZip(resources(), await history?.pack(resources())), project.project + '.zip', 'application/zip'); }
    catch (error) { status(error.message + '. Your source files are retained.', true); }
  }
  if (joined) { // visible state only: every handler above still needs an owner-signed ticket, and the owner re-checks the grant
    const copyControls = ['#local-export', '#local-savecopy'].map(id => document.querySelector(id)).filter(Boolean);
    const allowCopies = grant => { for (const node of copyControls) { node.disabled = grant !== 'copy'; node.title = grant === 'copy' ? '' : 'The project owner has not allowed copies of this project'; } };
    // SU-06: a viewer's editor is read-only. Visible state only: the owner (lan-room.mjs authorize) and lan-guest.mjs refuse every edit, upload, rename and delete.
    const note = document.querySelector('.olx-menu-head small'), shown = note?.textContent ?? '', VIEW = 'You can view this project. The owner can let you edit.';
    let viewing = false;
    const lockEditors = () => { for (const node of document.querySelectorAll('.cm-content')) if (node.getAttribute('contenteditable') !== 'false') node.setAttribute('contenteditable', 'false'); };
    new MutationObserver(() => viewing && lockEditors()).observe(document.body, { childList: true, subtree: true, attributes: true, attributeFilter: ['contenteditable'] });
    const view = grant => {
      if (viewing === (grant === 'view')) return;
      viewing = grant === 'view';
      if (viewing) lockEditors(); else for (const node of document.querySelectorAll('.cm-content')) node.setAttribute('contenteditable', 'true');
      if (note) note.textContent = viewing ? VIEW : shown;
      status(viewing ? VIEW : 'The owner lets you edit now.');
    };
    lanEvents.onGrant = grant => { allowCopies(grant); view(grant); lanEvents.onAccess?.(); }; allowCopies(joined.shared.store.grant); view(joined.shared.grant);
  }
  document.addEventListener('click', event => {
    const link = event.target.closest('a[href]'); if (!link) return;
    const url = new URL(link.href, location.href);
    // Only the navigation is cancelled: the menu's own click handler still runs and closes the menu.
    // The editor's Home link goes to the server's project list: here that is the start screen (dead-end audit, 13 Dec 2026)
    if (globalThis.overleafStandalone && url.origin === location.origin && url.pathname === '/project') { event.preventDefault(); location.assign('/recovery/project-workspace.html'); }
    else if (url.origin === location.origin && url.pathname === '/project/' + clientProject + '/download/zip') {
      event.preventDefault(); void exportZip();
    }
    // File > Download as PDF links to a server download path; serve the saved PDF here (a joined participant needs the owner's grant).
    else if (url.origin === location.origin && url.pathname.endsWith('/output.pdf')) {
      event.preventDefault();
      if (!project.pdf) { status('No saved PDF yet. Recompile the project first.', true); return; }
      (joined ? joined.shared.authorize('download') : Promise.resolve()).then(() => download(project.pdf, 'output.pdf', 'application/pdf'), error => status(error.message, true));
    }
  }, true);
  document.querySelector('#local-export').onclick = async () => {
    try { if (joined) await joined.shared.exportCopy('export'); } catch (error) { status(error.message, true); return; }
    download(JSON.stringify({ schema: 1, project: { ...project, pdf: undefined, synctex: undefined, native: undefined }, files: resources(), history: await history?.dump(resources()) ?? undefined }), project.project + '.offline.json', 'application/json');
  };
  document.querySelector('#local-copies').onclick = async () => {
    try {
      if (!active) throw Error('Open a source file first');
      const editor = active, doc = editor.container.doc_id, before = editor.facade.getValue();
      const copy = globalThis.overleafRecovery.list(project.account, project.project).find(({ record }) => record.workspace === project.id && record.doc === doc && record.candidate !== before);
      if (!copy) { status('No different recovery copy for this file.'); return; }
      const saved = (await api.read(project.id)).files.find(file => file.doc === doc);
      const dialog = document.createElement('dialog'); dialog.setAttribute('aria-label', 'Review offline recovery copy');
      dialog.className = 'recovery-review';
      const title = document.createElement('h2'); title.textContent = 'Recovery copy — ' + saved.path; dialog.append(title);
      const columns = document.createElement('div'); columns.className = 'recovery-review-columns';
      let resolution;
      for (const [name, value, readOnly] of [['Saved local file', saved.content, true], ['Recovered text', copy.record.candidate, false]]) {
        const label = document.createElement('label'); label.textContent = name;
        const field = document.createElement('textarea'); field.setAttribute('aria-label', name); field.value = value; field.readOnly = readOnly;
        field.style.cssText = 'display:block;width:100%;height:50vh;font:13px monospace'; label.append(field); columns.append(label); if (!readOnly) resolution = field;
      }
      dialog.append(columns);
      for (const [label, action] of [
        ['Save recovered text locally', async () => {
          const latest = (await api.read(project.id)).files.find(file => file.doc === doc);
          if (failure || active !== editor || editor.facade.getValue() !== before || latest.revision !== saved.revision) throw Error('Source changed or saving is held. Export the recovered text, then reload.');
          editor.facade.cmChange([{ from: 0, to: before.length, insert: resolution.value }]); dialog.close();
        }],
        ['Download recovered text', () => download(resolution.value, saved.path.split('/').at(-1), 'text/plain;charset=utf-8')],
        ['Close', () => dialog.close()],
      ]) {
        const button = document.createElement('button'); button.textContent = label;
        button.onclick = async () => { try { await action(); } catch (error) { status(error.message, true); } }; dialog.append(button);
      }
      dialog.onclose = () => dialog.remove(); document.body.append(dialog); dialog.showModal();
    } catch (error) { status(error.message, true); }
  };
  if (globalThis.overleafStandalone) document.querySelector('#local-deleted').onclick = async () => {
    try {
      await flush();
      if (!project.deleted?.length) { status('No deleted files to restore.'); return; }
      const dialog = document.createElement('dialog'); dialog.setAttribute('aria-label', 'Restore deleted local files'); dialog.className = 'recovery-review';
      const title = document.createElement('h2'); title.textContent = 'Deleted files'; dialog.append(title);
      for (const entry of project.deleted) {
        const row = document.createElement('p'), label = document.createElement('span'), button = document.createElement('button');
        label.textContent = [...entry.files.map(file => file.path), ...entry.folders].join(', ') + ' '; button.textContent = 'Restore';
        button.onclick = async () => { button.disabled = true; try { await change({ kind: 'restore', id: entry.id }); for (const file of entry.files) await history?.event('restored', { kind: 'd' }, file); location.reload(); } catch (error) { status(error.message, true); button.disabled = false; } };
        row.append(label, button); dialog.append(row);
      }
      const close = document.createElement('button'); close.textContent = 'Close'; close.onclick = () => dialog.close(); dialog.append(close);
      dialog.onclose = () => dialog.remove(); document.body.append(dialog); dialog.showModal();
    } catch (error) { status(error.message, true); }
  };
  document.querySelector('#local-review').onclick = async () => {
    try {
      if (!active) throw Error('Open a source file first'); await flush();
      const file = [...files.values()].find(file => file.doc === active.container.doc_id);
      if (project.localOnly || file.localOnly) throw Error('This file has no shared counterpart. Download the project ZIP and import it while connected.');
      const record = { schema: 1, account: project.account, project: project.project, doc: file.doc, writer: crypto.randomUUID(), revision: file.revision,
        base: file.base, candidate: active.facade.getValue(), name: file.path, updatedAt: Date.now() };
      const key = globalThis.overleafRecovery.save(record); location.assign('/project/' + project.project + '#recovery=' + encodeURIComponent(key));
    } catch (error) { status(error.message, true); }
  };
  if (joined) document.querySelector('#local-savecopy').onclick = async () => {
    try {
      const live = resources(), kept = await history?.dump(live) ?? undefined; // a copy keeps its history, taken in the same turn as the text
      await joined.shared.saveCopy(async ({ main, resources }) => {
        const saved = globalThis.overleafLocalProjects, id = await saved.local(joined.project.native, 'Copy of shared project', resources, main);
        if (kept) await import('/extension/history.mjs').then(async m => m.restore(id, (await saved.read(id)).files, kept)).catch(() => {}); // the copy exists either way
        await import('/extension/copy-merge.mjs').then(m => m.remember(saved, id, joined.shared.link, resources, joined.shared.projectId)).catch(() => {}); // SU-11: the room version it was taken from
        return id;
      });
      savedCopyAt = new Date(); status('A standalone copy was saved in Saved projects.');
    } catch (error) { status(error.message, true); }
  };
  // S4-07: an internet room with nobody else online shows only in the Share pill; the person edits this copy and it syncs at the next meeting.
  // Only a coordinator holding the room after others were here is "offline": not an owner who just shared, and not a participant reconnecting (its online list is empty then).
  let seenOthers = false;
  const sharePill = () => {
    const room = joined?.room ?? lan?.internetRoom, label = document.querySelector('#local-share .olx-button-label'), button = label?.closest('button'); if (!label) return;
    const me = room?.members.find(member => member.key === room.me)?.name, online = room ? [...room.online] : [];
    if (online.some(name => name !== me)) seenOthers = true;
    const alone = !!room && !!lan && room.role === 'coordinator' && seenOthers && online.every(name => name === me);
    label.textContent = alone ? 'Offline · syncs when someone joins' : 'Share';
    button.title = alone ? 'Nobody else is online. You are editing your own copy; it syncs at the next meeting, when someone joins this room.' : '';
  };
  if (document.querySelector('#local-share')) {
    for (const name of ['onPeers', 'onRole', 'onMembers', 'onSharing', 'onLost', 'onResumed', 'onStopped', 'onEnd']) { const before = lanEvents[name]; lanEvents[name] = (...a) => { const r = before?.(...a); sharePill(); return r; }; }
    sharePill();
  }
  document.querySelector('#local-projects').onclick = () => location.assign('/recovery/project-workspace.html');
  addEventListener('beforeunload', event => { if ([...editors.values()].some(editor => editor.container.doc?.hasBufferedOps())) { event.preventDefault(); event.returnValue = ''; } });
  addEventListener('pagehide', () => compiler?.stop());
  compiler?.warm().catch(() => {}); // OPT-02: compiler start overlaps native editor script loading; failures resurface on compile
  addEventListener('beforeinput', () => { compiler?.warm().catch(() => {}); }, true); // SIZE-02 (b): an idle-released compiler restarts while the person types, before autocompile asks for it
  for (const href of project.native.styles) {
    const url = new URL(href, location.origin); if (url.origin !== location.origin || !url.pathname.startsWith('/stylesheets/')) throw Error('Invalid native stylesheet');
    const link = document.createElement('link'); link.rel = 'stylesheet'; link.href = (globalThis.overleafStandalone ? '' : '/recovery') + url.pathname; document.head.append(link);
  }
  for (const src of project.native.scripts) {
    const url = new URL(src, location.origin); if (url.origin !== location.origin || !url.pathname.startsWith('/js/')) throw Error('Invalid native script');
    await new Promise((resolve, reject) => { const script = document.createElement('script'); script.src = (globalThis.overleafStandalone ? '' : '/recovery') + url.pathname; script.onload = resolve; script.onerror = () => reject(Error('Native editor asset unavailable')); document.body.append(script); });
  }

  status('Native editor — Local only. Compile and export on this device.');
  // A file deleted from the project folder outside Chrome (user, 12 Dec 2026): say so, and let the person put it back or remove it from the project.
  if (globalThis.overleafLocalDisk?.has(project.id)) {
    const disk = globalThis.overleafLocalDisk; let bar = null, checking = false;
    document.head.append(Object.assign(document.createElement('style'), { textContent: '.olx-disk-missing{position:fixed;left:50%;bottom:16px;transform:translateX(-50%);z-index:1000;display:flex;gap:10px;align-items:center;max-width:min(760px,92vw);padding:10px 14px;border-radius:8px;border:1px solid #f1b5ad;background:#fdecea;color:#8a1c11;font:13px/1.4 system-ui,sans-serif;box-shadow:0 4px 14px #0003}.olx-disk-missing button{flex:none;border:1px solid currentColor;border-radius:6px;background:#fff;color:inherit;padding:3px 10px;cursor:pointer}' }));
    const check = async () => {
      if (checking) return; checking = true;
      try {
        const gone = await disk.missing(project.id); bar?.remove(); bar = null; if (!gone.length) return;
        const one = gone.length === 1, act = (textContent, work) => Object.assign(document.createElement('button'), { type: 'button', textContent, onclick: async () => { try { await flush(); await work(); } catch (error) { status(error.message, true); } } });
        bar = document.createElement('div'); bar.className = 'olx-disk-missing'; bar.setAttribute('role', 'alert');
        bar.append(Object.assign(document.createElement('span'), { textContent: `${gone.join(', ')} ${one ? 'was' : 'were'} deleted from the project folder. This tab still has ${one ? 'it' : 'them'}.` }),
          act(one ? 'Put it back' : 'Put them back', async () => { await disk.restore(project.id, gone); status('Saved to your project folder.'); await check(); }),
          act('Remove from project', async () => { await disk.forget(project.id, gone); try { for (const key of ['doc.open_id.', 'open-tabs:']) localStorage.removeItem(key + clientProject); } catch { /* not kept */ } location.reload(); })); // the editor reopens the last document: a removed one leaves it blank
        document.body.append(bar);
      } catch (error) { console.warn('[disk] check:', error.message); }
      finally { checking = false; }
    };
    addEventListener('focus', check); document.addEventListener('visibilitychange', () => { if (!document.hidden) check(); }); addEventListener('latex-local-disk-check', check); check();
  }
  // MATH-CHECK-01 / ANALYSIS-01: only when a research transport (the native research host bridge) is present; nothing runs on open.
  // The UI modules load on the first right-click or Ctrl+Alt+M/R in the editor, not on open (S3-16: unused tools cost nothing).
  if (globalThis.overleafStandalone && typeof globalThis.overleafResearchRun === 'function') {
    let loading = null;
    const first = event => {
      if (loading || event.defaultPrevented || !(event.target instanceof Element) || !event.target.closest('.cm-content')) return;   // .py/.R right-clicks are Run cell's
      if (event.type === 'keydown' && !(event.ctrlKey && event.altKey && !event.metaKey && !event.shiftKey && (event.code === 'KeyM' || event.code === 'KeyR'))) return;
      event.preventDefault(); event.stopPropagation();   // shortcut: this one right-click shows no browser menu even where research offers none
      loading = import('/extension/research-ui.mjs').then(ui => ui.registerResearch({ run: globalThis.overleafResearchRun, trusted: () => !lan && !joined && globalThis.overleafResearchTrusted?.(project.id) === true }))
        .then(handlers => handlers?.[event.type]?.(event)).catch(() => { loading = null; });
    };
    addEventListener('contextmenu', first, true); addEventListener('keydown', first, true);
  }
} catch (error) { status(error.message + '. Existing local files are retained.', true); }
