// SPDX-License-Identifier: AGPL-3.0-only
(() => {
  // What may be stored, changed or removed is decided by latex-core; this file keeps IndexedDB, transactions, hashing and the records themselves.
  globalThis.overleafCoreReady ??= import('/recovery/core.mjs').then(core => { globalThis.overleafCore = core; }, error => { globalThis.overleafCoreFailed = error; console.error('LaTeX Local: the recovery core could not load', error); });
  const rc = (op, args) => { const core = globalThis.overleafCore; if (!core) { if (globalThis.overleafCoreFailed) throw Error('Local project storage cannot start: this page could not load its WebAssembly core. Reload the page; edits are paused so nothing is lost'); throw Error('Local project storage is still starting'); } return core.run('store.' + op, args); };
  // Inside a transaction callback: the core's answer, or abort the transaction with its message (undefined).
  const decide = (fail, op, args) => { try { return rc(op, args); } catch (error) { fail(error.message); } };
  const bytesOf = file => { try { return typeof file?.content === 'string' ? new TextEncoder().encode(file.content).length : atob(file?.data).length; } catch { return null; } };
  const textFacts = text => typeof text !== 'string' ? { string: false } : { string: true, length: text.length, wellFormed: text.isWellFormed(), surrogate: /[\uD800-\uDFFF]/.test(text), nul: text.includes('\0') };
  const pdfFacts = async pdf => ({ blob: pdf instanceof Blob, size: pdf?.size, magic: pdf instanceof Blob ? await pdf.slice(0, 5).text() : '' });
  const newId = () => crypto.randomUUID().replaceAll('-', '').slice(0, 24);
  const sha256 = async text => [...new Uint8Array(await crypto.subtle.digest('SHA-256', new TextEncoder().encode(text)))].map(b => b.toString(16).padStart(2, '0')).join('');
  const ready = () => globalThis.overleafCoreReady;
  let database;
  function open() {
    if (!database) database = new Promise((resolve, reject) => {
      const request = indexedDB.open('overleaf-local-projects', 1);
      request.onupgradeneeded = () => {
        request.result.createObjectStore('projects', { keyPath: 'id' });
        request.result.createObjectStore('files', { keyPath: ['workspace', 'path'] }).createIndex('workspace', 'workspace');
      };
      request.onerror = () => { database = undefined; reject(Error('Local project storage did not open')); };
      request.onblocked = () => { database = undefined; reject(Error('Close other offline workspace tabs before updating storage')); };
      request.onsuccess = () => { const db = request.result; db.onversionchange = () => { db.close(); database = undefined; }; resolve(db); };
    });
    return database;
  }
  async function transaction(stores, mode, run) {
    const db = await open();
    return new Promise((resolve, reject) => {
      const tx = db.transaction(stores, mode); let result, error;
      tx.oncomplete = () => resolve(result);
      tx.onabort = tx.onerror = () => reject(error || Error('Local storage failed; the previously saved copy is retained'));
      try { run(tx, value => { result = value; }, message => { error = Error(message); tx.abort(); }); }
      catch (cause) { error = cause; tx.abort(); }
    });
  }
  async function create(payload, account, project, pdf, native, options = {}) {
    // A LAN session installs this guard: nothing may be persisted without the owner's one-shot, verified copy permit (lan-grants.mjs).
    if (globalThis.overleafLanGate && !globalThis.overleafLanGate.consume()) throw Error('The project owner has not allowed saving a copy of this project');
    await ready();
    const source = payload.source;
    const { bytes, folders } = rc('create_check', { account, project, folders: options.folders || [], payload: { user: payload.user, project: payload.project,
      documents: Array.isArray(payload.documents) ? payload.documents : null,
      source: source ? { main: source.main, compiler: source.compiler, resources: Array.isArray(source.resources)
        ? source.resources.map(file => ({ path: file?.path, text: typeof file?.content === 'string', binary: typeof file?.data === 'string', size: bytesOf(file) })) : null } : null } });
    if (await sha256(JSON.stringify({ main: source.main, compiler: source.compiler, resources: source.resources })) !== source.digest) throw Error('Project snapshot integrity mismatch');
    if (pdf) rc('pdf_check', { pdf: await pdfFacts(pdf), context: 'create' });
    if (native) rc('native_check', { native, size: JSON.stringify(native).length });
    const documents = new Map(payload.documents.map(doc => [doc.path, doc]));
    const workspace = { id: options.id ?? crypto.randomUUID(), account, project, main: source.main, compiler: source.compiler,
      preparedAt: Date.now(), pdf: pdf || null, digest: source.digest, bytes, ...(native ? { native } : {}),
      ...(options.localOnly ? { localOnly: true, name: options.name } : {}), folders };
    await transaction(['projects', 'files'], 'readwrite', (tx, result) => {
      tx.objectStore('projects').add(workspace);
      for (const file of source.resources) {
        const doc = documents.get(file.path);
        tx.objectStore('files').add({ ...file, workspace: workspace.id, revision: 0,
          ...(doc ? { doc: doc.id, base: { version: doc.version, text: file.content } } : {}) });
      }
      result(workspace.id);
    });
    return workspace.id;
  }
  async function read(workspace) {
    await ready(); rc('workspace_id', { value: workspace });
    return transaction(['projects', 'files'], 'readonly', (tx, result, fail) => {
      let project, files;
      const ready = () => { if (project && files) result({ project, files: files.sort((a, b) => a.path.localeCompare(b.path)) }); };
      const a = tx.objectStore('projects').get(workspace); a.onsuccess = () => { project = a.result; if (!project) fail('Local project is missing'); else ready(); };
      const b = tx.objectStore('files').index('workspace').getAll(workspace); b.onsuccess = () => { files = b.result; ready(); };
    });
  }
  async function save(file, text) {
    await ready(); rc('save_check', { file: { doc: file?.doc, path: file?.path }, text: textFacts(text) });
    return transaction(['projects', 'files'], 'readwrite', (tx, result, fail) => {
      const store = tx.objectStore('files'), get = store.get([file.workspace, file.path]);
      get.onsuccess = () => {
        const current = get.result;
        if (!decide(fail, 'save_current', { file: { doc: file.doc, revision: file.revision }, current: current ? { doc: current.doc, revision: current.revision } : null })) return;
        const getProject = tx.objectStore('projects').get(file.workspace);
        getProject.onsuccess = () => {
          const project = getProject.result; if (!project) return fail('Local project is missing');
          const write = bytes => {
            const sized = decide(fail, 'save_size', { bytes, newSize: new TextEncoder().encode(text).length,
              oldSize: typeof current.content === 'string' ? new TextEncoder().encode(current.content).length : 0, deletedBytes: project.deletedBytes || 0 });
            if (!sized) return;
            if (sized.recount) { const all = store.index('workspace').getAll(file.workspace); all.onsuccess = () => write(all.result.reduce((sum, item) => sum + (bytesOf(item) ?? 0), 0)); return; }
            const next = { ...current, content: text, revision: current.revision + 1, updatedAt: Date.now() };
            store.put(next); tx.objectStore('projects').put({ ...project, bytes: sized.size }); result(next);
          };
          write(project.bytes);
        };
      };
    });
  }
  async function list() {
    return transaction(['projects'], 'readonly', (tx, result) => {
      const request = tx.objectStore('projects').getAll(); request.onsuccess = () => result(request.result);
    });
  }
  async function blank(template, name) {
    await ready(); rc('project_name', { name });
    const { project: source } = await read(template);
    if (!source.native) throw Error('Prepare the native editor while connected first');
    return local(source.native, name, [{ path: 'main.tex', content: '\\documentclass{article}\n\\begin{document}\nHello world.\n\\end{document}\n' }], 'main.tex', 'pdflatex', source.account);
  }
  async function local(native, name, resources, main, compiler = 'pdflatex', account = newId(), folders = [], id) {
    await ready(); if (id !== undefined) rc('workspace_id', { value: id }); // GH-04: a copy of a GitHub project keeps the project's UUID; storing it can only add, never replace
    rc('local_check', { native: { scripts: native?.scripts?.length, meta: native?.meta?.length }, name, folders, main,
      resources: Array.isArray(resources) ? resources.map(file => ({ path: file?.path, text: typeof file?.content === 'string' })) : null });
    const project = newId();
    const snapshot = { main, compiler, resources };
    snapshot.digest = await sha256(JSON.stringify(snapshot));
    return create({ user: account, project, source: snapshot, documents: resources.filter(file => typeof file.content === 'string')
      .map(file => ({ path: file.path, id: newId(), version: 0 })) },
      account, project, null, { ...native, projectMeta: {} }, { localOnly: true, name: name.trim(), folders, ...(id !== undefined ? { id } : {}) });
  }
  async function add(project, kind, name) {
    await ready(); rc('add_check', { kind, name });
    return transaction(['projects', 'files'], 'readwrite', (tx, result, fail) => {
      const projects = tx.objectStore('projects'), store = tx.objectStore('files');
      const request = projects.get(project.id);
      request.onsuccess = () => {
        const current = request.result;
        if (!decide(fail, 'structure', { intent: 'add', held: project.structure, current: current ? current.structure || 0 : null })) return;
        const all = store.index('workspace').getAll(project.id);
        all.onsuccess = () => {
          const files = all.result;
          const plan = decide(fail, 'add_decide', { kind, name, structure: current.structure || 0, folders: current.folders || [], files: files.map(file => file.path),
            deleted: (current.deleted || []).map(entry => ({ files: entry.files.length, folders: entry.folders.length })) });
          if (!plan) return;
          const next = { ...current, structure: plan.structure };
          let file;
          if (kind === 'folder') next.folders = plan.folders;
          else {
            file = { workspace: project.id, path: name, doc: newId(), content: '', revision: 0, base: { version: 0, text: '' }, localOnly: true };
            store.add(file);
          }
          projects.put(next); result({ project: next, file });
        };
      };
    });
  }
  async function change(project, expected, action) {
    await ready(); rc('change_kind', { kind: action?.kind });
    return transaction(['projects', 'files'], 'readwrite', (tx, result, fail) => {
      const projects = tx.objectStore('projects'), store = tx.objectStore('files'), request = projects.get(project.id);
      request.onsuccess = () => {
        const current = request.result;
        if (!decide(fail, 'structure', { intent: 'change', held: project.structure, current: current ? current.structure || 0 : null })) return;
        const all = store.index('workspace').getAll(project.id);
        all.onsuccess = () => {
          try {
            const previous = all.result, upload = action.file, preferences = action.preferences;
            const plan = rc('change', { structure: current.structure || 0, now: Date.now(), ids: { removal: crypto.randomUUID() },
              action: { kind: action.kind, from: action.from, to: action.to, id: action.id, main: action.main, compiler: action.compiler, name: action.name,
                file: upload ? { path: upload.path, text: typeof upload.content === 'string', binary: typeof upload.data === 'string', size: bytesOf(upload), facts: textFacts(upload.content) } : null,
                preferences: preferences === undefined ? undefined : { object: !!preferences && typeof preferences === 'object' && !Array.isArray(preferences), size: preferences && typeof preferences === 'object' ? JSON.stringify(preferences).length : 0 } },
              current: { main: current.main, compiler: current.compiler, folders: current.folders || [], settings: !!current.native?.meta?.some(item => item.name === 'ol-userSettings'),
                deleted: (current.deleted || []).map(entry => ({ id: entry.id, folders: entry.folders, files: entry.files.map(file => ({ path: file.path, revision: file.revision, doc: !!file.doc, size: bytesOf(file) })) })) },
              files: previous.map(file => ({ path: file.path, revision: file.revision, doc: !!file.doc, size: bytesOf(file) })),
              expected: expected.map(file => ({ path: file.path, revision: file.revision })) });
            const files = plan.files.map(({ src, path, revision, changed }) => {
              if (src.prev !== undefined) return changed ? { ...previous[src.prev], path, revision } : previous[src.prev];
              if (src.deleted) return { ...current.deleted[src.deleted[0]].files[src.deleted[1]], revision };
              return { path: upload.path, ...(typeof upload.content === 'string' ? { content: upload.content, ...(upload.bom ? { bom: true } : {}), doc: newId(), base: { text: upload.content, version: 0 } } : { data: upload.data }), workspace: current.id, revision: 0, localOnly: true };
            });
            const next = { ...current, structure: plan.structure, main: plan.main, compiler: plan.compiler, bytes: plan.bytes, deletedBytes: plan.deletedBytes, folders: plan.folders,
              deleted: plan.deleted.map(entry => entry.keep !== undefined ? current.deleted[entry.keep] : { id: entry.id, files: entry.files.map(index => previous[index]), folders: entry.folders, removedAt: entry.removedAt }) };
            if (plan.name !== null) next.name = plan.name;
            if (plan.preferences) {
              const native = structuredClone(current.native), meta = native.meta.find(item => item.name === 'ol-userSettings');
              meta.content = JSON.stringify({ ...JSON.parse(meta.content), ...preferences }); next.native = native;
            }
            for (const path of plan.delete) store.delete([current.id, path]);
            plan.files.forEach(({ changed }, index) => { if (changed) store.put(files[index]); });
            projects.put(next); result({ project: next, files });
          } catch (error) { fail(error.message); }
        };
      };
    });
  }
  async function viewPdf(project, pdf) {
    await ready(); rc('pdf_check', { pdf: await pdfFacts(pdf), context: 'view' });
    const pdfDigest = [...new Uint8Array(await crypto.subtle.digest('SHA-256', await pdf.arrayBuffer()))].map(byte => byte.toString(16).padStart(2, '0')).join('');
    return transaction(['projects'], 'readwrite', (tx, result, fail) => {
      const store = tx.objectStore('projects'), request = store.get(project.id);
      request.onsuccess = () => {
        const current = request.result;
        if (!decide(fail, 'structure', { intent: 'view', held: project.structure, current: current ? current.structure || 0 : null })) return;
        const next = { ...current, pdf, pdfImported: true, pdfDigest, synctex: undefined, outputDigest: undefined };
        store.put(next); result(next);
      };
    });
  }
  async function output(project, expected, pdf, synctex, digest) {
    await ready(); rc('output_check', { pdf: await pdfFacts(pdf), synctex: { bytes: synctex instanceof Uint8Array, length: synctex?.length }, digest });
    return transaction(['projects', 'files'], 'readwrite', (tx, result, fail) => {
      const get = tx.objectStore('files').index('workspace').getAll(project.id);
      get.onsuccess = () => {
        const current = get.result, revisions = list => list.map(file => ({ path: file.path, revision: file.revision }));
        if (!decide(fail, 'files_match', { expected: revisions(expected), current: revisions(current) })) return;
        const request = tx.objectStore('projects').get(project.id);
        request.onsuccess = () => {
          if (!decide(fail, 'structure', { intent: 'output', held: project.structure, current: request.result ? request.result.structure || 0 : null })) return;
          const next = { ...request.result, pdf, synctex, outputDigest: digest, pdfImported: false, pdfDigest: undefined };
          tx.objectStore('projects').put(next); result(next);
        };
      };
    });
  }
  // GH-03: small bounded records kept on the project itself: the owner's last public review log and the GitHub sync state (queue, settings).
  // Never the private chat, which is not stored anywhere (private-chat.mjs). The caller validates the shape; this only bounds the size.
  const checkMeta = (workspace, key, value) => rc('meta_check', { workspace, key, value: value === null ? 'null' : typeof value,
    size: value !== null && typeof value === 'object' ? JSON.stringify(value).length : 0 });
  async function getMeta(workspace, key) {
    await ready(); checkMeta(workspace, key, null);
    return transaction(['projects'], 'readonly', (tx, result) => { const request = tx.objectStore('projects').get(workspace); request.onsuccess = () => result(request.result?.[key] ?? null); });
  }
  /** Replaces one record of the project (null removes it) in one transaction; the rest of the project is untouched. */
  async function setMeta(workspace, key, value) {
    await ready(); checkMeta(workspace, key, value);
    return transaction(['projects'], 'readwrite', (tx, result, fail) => {
      const store = tx.objectStore('projects'), request = store.get(workspace);
      request.onsuccess = () => {
        const current = request.result; if (!current) return fail('Local project is missing');
        const next = { ...current }; if (value === null) delete next[key]; else next[key] = value;
        store.put(next); result(true);
      };
    });
  }
  /** GH-08: removes this computer's copy of one project (its record and its files, in one transaction; nothing else). Callers have already ended any GitHub link. */
  async function remove(workspace) {
    await ready(); rc('workspace_id', { value: workspace });
    return transaction(['projects', 'files'], 'readwrite', (tx, result, fail) => {
      const projects = tx.objectStore('projects'), files = tx.objectStore('files'), get = projects.get(workspace);
      get.onsuccess = () => {
        if (!get.result) return fail('Local project is missing');
        projects.delete(workspace);
        const keys = files.index('workspace').getAllKeys(workspace);
        keys.onsuccess = () => { for (const key of keys.result) files.delete(key); result(true); };
      };
    });
  }
  globalThis.overleafLocalProjects = Object.freeze({ create, read, save, list, output, blank, local, add, change, viewPdf, getMeta, setMeta, remove });
  globalThis.overleafDiskReady = globalThis.overleafStandalone ? import('/extension/local-disk.mjs').then(module => module.connect(globalThis.overleafLocalProjects)) : Promise.resolve();
})();
