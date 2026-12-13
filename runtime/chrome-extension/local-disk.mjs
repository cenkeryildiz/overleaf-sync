// SPDX-License-Identifier: AGPL-3.0-only
import { applyChanges, bytesOf, digest, scan, stampsFor, parent, pickMain } from './local-disk-core.mjs';
import { readProject } from './imports.mjs';
import { NativeDirectory, nativeRoot, pickNative, revive, stored } from './native-folder.mjs';

const database = new Promise((resolve, reject) => {
  const request = indexedDB.open('latex-local-disk', 1);
  request.onupgradeneeded = () => request.result.createObjectStore('links', { keyPath: 'id' });
  request.onsuccess = () => resolve(request.result); request.onerror = () => reject(request.error);
});
async function record(mode, operation) {
  const db = await database;
  return new Promise((resolve, reject) => {
    const tx = db.transaction('links', mode), request = operation(tx.objectStore('links')); let result;
    request.onsuccess = () => { result = request.result; };
    tx.oncomplete = () => resolve(result); tx.onabort = tx.onerror = () => reject(tx.error || Error('Folder link could not be saved'));
  });
}
// One helper connection serves every helper folder: its staged writes belong to the connection that began them.
let host;
const helper = async () => host ??= (await import('./lan-compile.mjs')).texHost();
const wake = async link => link?.dir?.native ? revive(await helper(), link) : link;
const all = async () => Promise.all((await record('readonly', store => store.getAll())).map(wake));
const get = async id => wake(await record('readonly', store => store.get(id)));
const put = link => record('readwrite', store => store.put(stored(link)));
// The installed helper lets a project live in any folder (even Downloads); without it Chrome's own picker is used.
const chooseDirectory = async () => await pickNative(await helper()) ?? showDirectoryPicker({ mode: 'readwrite', id: 'latex-local-project' });
// A Chrome handle rejects a foreign object, so handles of different kinds are never compared.
const same = (a, b) => a instanceof NativeDirectory === b instanceof NativeDirectory && a.isSameEntry(b);
// Folder part of a `?open=` request: helper folders know their real path, Chrome handles only their name.
const rootOf = (dir, request) => {
  if (dir.path) return request.startsWith(dir.path + '/') ? dir.path : null;
  const at = request.lastIndexOf('/' + dir.name + '/'); return at < 0 ? null : request.slice(0, at + dir.name.length + 1);
};
const locked = (id, work) => navigator.locks.request('latex-local-disk:' + id, work);
const permitted = async dir => { if (await dir.queryPermission({ mode: 'readwrite' }) !== 'granted') throw Error('Folder access ended. Open the project folder again to allow saving.'); };

export async function connect(api) {
  const linked = new Set((await all()).map(link => link.id));
  const sync = async (link, before, after, full = false) => {
    await permitted(link.dir);
    // Stamps record what is already on disk, so keep them even when a later file fails; a retry then finishes the rest.
    try { await applyChanges(link.dir, link.stamps, before, after, full); }
    catch (error) { await put(link).catch(() => {}); if (error.name === 'ConflictError') dispatchEvent(new Event('latex-local-disk-check')); throw error; } // the editor checks for files deleted outside Chrome
    await put(link);
  };
  // Keep the browser recovery transaction even if a disk conflict or interrupted write stops autosave.
  const save = async (file, text) => !linked.has(file.workspace) ? api.save(file, text) : locked(file.workspace, async () => {
    const link = await get(file.workspace), next = await api.save(file, text);
    await sync(link, [file], [next]); return next;
  });
  const structure = async (method, project, ...args) => !linked.has(project.id) ? api[method](project, ...args) : locked(project.id, async () => {
    const link = await get(project.id), before = await api.read(project.id), result = await api[method](project, ...args);
    const after = await api.read(project.id);
    await sync(link, before.files, after.files, true);
    for (const folder of after.project.folders || []) await parent(link.dir, (folder.path || folder) + '/placeholder.tex', true);
    return result;
  });
  globalThis.overleafLocalProjects = Object.freeze({ ...api, save,
    add: (...args) => structure('add', ...args), change: (...args) => structure('change', ...args),
    remove: id => locked(id, async () => { const result = await api.remove(id); await record('readwrite', store => store.delete(id)); linked.delete(id); return result; }),
  });

  async function importFolder(dir) {
    await permitted(dir);
    const scanned = await scan(dir), imported = await readProject(scanned.files);
    return { ...imported, stamps: await stampsFor(imported.resources, scanned.originals, scanned.hashes) };
  }
  async function openFolder(dir, native, request = null) {
    return locked('bind', async () => {
      const imported = await importFolder(dir);
      let link;
      for (const candidate of await all()) if (await same(candidate.dir, dir)) { link = candidate; break; }
      const found = request ? rootOf(dir, request) : null, relative = found ? request.slice(found.length + 1) : '', root = dir.path ?? found;
      if (request && (!found || !imported.resources.some(f => f.path === relative)))
        throw Error('Choose the project folder containing the requested .tex file');
      const textFiles = imported.resources.filter(f => typeof f.content === 'string' && /\.tex$/i.test(f.path));
      const main = relative || pickMain(textFiles);
      if (!main || !textFiles.some(f => f.path === main)) throw Error('The folder needs a readable .tex document');
      if (!link) {
        const id = await api.local(native, dir.name, imported.resources, main, 'pdflatex', undefined, imported.folders);
        link = { id, dir, stamps: imported.stamps, root };
        await put(link); linked.add(id); return id;
      }
      return locked(link.id, async () => {
        let current = await api.read(link.id);
        const fresh = new Map(imported.resources.map(f => [f.path, f]));
        for (const file of current.files) {
          const known = link.stamps[file.path];
          if ((!known || await digest(bytesOf(file, known)) !== known.hash) &&
              (!fresh.has(file.path) || await digest(bytesOf(fresh.get(file.path), imported.stamps[file.path])) !== await digest(bytesOf(file, imported.stamps[file.path]))))
            throw Error(`${file.path} has unsaved browser recovery and outside changes. Export the browser version before reopening.`);
        }
        // Refresh from disk only after checking all browser recovery versions; raw store calls never write back during import.
        for (const file of current.files) if (!fresh.has(file.path)) {
          current = await api.change(current.project, current.files, { kind: 'remove', from: file.path });
        }
        for (const resource of imported.resources) {
          const held = current.files.find(f => f.path === resource.path);
          if (held?.content === resource.content && held?.data === resource.data) continue;
          if (held?.doc && typeof resource.content === 'string') await api.save(held, resource.content);
          else {
            if (held) current = await api.change(current.project, current.files, { kind: 'remove', from: held.path });
            await api.change(current.project, current.files, { kind: 'put', file: resource });
          }
          current = await api.read(link.id);
        }
        if (current.project.main !== main) await api.change(current.project, current.files, { kind: 'settings', main });
        link.stamps = imported.stamps;
        if (root) link.root = root;
        await put(link); return link.id;
      });
    });
  }

  /** A new folder named after the project inside the chosen one (user, 13 Dec 2026): never the chosen folder itself, whose files would clash. */
  async function projectFolder(chosen, name) {
    const base = name.trim().replace(/[\/\\:\u0000-\u001f]/g, '').replace(/^\.+/, '').trim().slice(0, 100) || 'LaTeX project';
    if (chosen instanceof NativeDirectory) { const host = await helper(), made = await host.folder('make', { root: chosen.root, name: base }); return nativeRoot(host, made.root, made.name, made.path); }
    for (let n = 1; n <= 50; n++) {
      const candidate = n === 1 ? base : `${base} ${n}`;
      try { await chosen.getDirectoryHandle(candidate); } catch (error) { if (error.name === 'NotFoundError') return chosen.getDirectoryHandle(candidate, { create: true }); throw error; }
    }
    throw Error('Too many folders with this name here');
  }
  async function createLocal(native, name, resources, main, compiler, folders, given = null) {
    const dir = given ?? await projectFolder(await chooseDirectory(), name);
    return locked('bind', async () => {
      for (const candidate of await all()) if (await same(candidate.dir, dir)) throw Error('This folder is already linked. Open its existing project instead.');
      // Check every destination before making the browser recovery or the first disk file.
      for (const resource of resources) {
        try { const at = await parent(dir, resource.path); await at.dir.getFileHandle(at.name); throw Error(`${resource.path} already exists. Open that folder or choose a new project folder.`); }
        catch (error) { if (error.name !== 'NotFoundError') throw error; }
      }
      const id = await api.local(native, name, resources, main, compiler, undefined, folders);
      const link = { id, dir, stamps: {}, root: dir.path ?? null }; await put(link); linked.add(id);
      await sync(link, [], (await api.read(id)).files); return id;
    });
  }
  /** A new GitHub project's temporary Mac copy (user, 13 Dec 2026): an empty cache folder from the helper, then the usual folder writes. */
  async function tempCopy(id) {
    const folder = await (await helper()).folder('temp', { project: id });
    return locked(id, async () => {
      const link = { id, dir: nativeRoot(await helper(), folder.root, folder.name, folder.path), stamps: {}, root: folder.path, temp: true };
      await put(link); linked.add(id); await sync(link, [], (await api.read(id)).files);
    });
  }
  async function createGitHub(native, name, resources, main, compiler, folders) {
    const { texHost } = await import('./lan-compile.mjs'), host = texHost();
    const status = await host.github('status');
    if (!status.configured) throw Error('GitHub saving is not configured in the installed helper. Update the helper before choosing GitHub.');
    if (!status.connected) throw Error('Connect to GitHub first with the GitHub account button at the top of this page.');
    // User, 13 Dec 2026: no second screen. The private repository takes the project's name.
    const id = await api.local(native, name, resources, main, compiler, undefined, folders);
    const slug = name.normalize('NFKD').replace(/[^\w.-]+/g, '-').replace(/^[-.]+|[-.]+$/g, '').slice(0, 90) || 'latex-project';
    // User, 13 Dec 2026: a name that already exists on GitHub is an error the person sees, not a silent "-2"
    try { await host.github('provision', { project: id, name: slug }); }
    catch (error) {
      const taken = /already exists/i.test(error.message);
      if (taken) { await host.github('unlink', { project: id }).catch(() => {}); await api.remove(id).catch(() => {}); // nothing was created on GitHub: no half-made project is left here
        throw Object.assign(Error(`A repository named “${slug}” already exists in your GitHub account. Choose another project name.`), { nameTaken: true }); }
      error.message += '. The project is kept here; finish it with Retry in Settings › GitHub.'; // the repository may be half made
      throw error;
    }
    const { buildSnapshot, pushSnapshot } = await import('./github-snapshot.mjs'), state = await api.read(id);
    // a first save that fails is not lost: the project is linked, and the background saver tries again once it opens
    await pushSnapshot(host, id, await buildSnapshot({ main: state.project.main, compiler: state.project.compiler, folders: state.project.folders || [], files: state.files }))
      .catch(error => console.warn('[github] first save:', error.message));
    await tempCopy(id).catch(error => console.warn('[disk] no temporary Mac copy:', error.message)); // an older helper: Chrome only
    return id;
  }
  const disk = {
    has: id => linked.has(id),
    /** Paths the folder held (stamped) that are now gone from it: deleted outside Chrome. */
    async missing(id) {
      if (!linked.has(id)) return [];
      const link = await get(id); if (await link.dir.queryPermission({ mode: 'readwrite' }) !== 'granted') return [];
      const gone = [];
      for (const file of (await api.read(id)).files) if (link.stamps[file.path]?.hash) {
        try { const at = await parent(link.dir, file.path); await at.dir.getFileHandle(at.name); }
        catch (error) { if (error.name === 'NotFoundError') gone.push(file.path); else throw error; }
      }
      return gone;
    },
    /** Put back: write this tab's copies to the folder again. */
    restore: (id, paths) => locked(id, async () => {
      const link = await get(id), back = (await api.read(id)).files.filter(file => paths.includes(file.path));
      for (const file of back) delete link.stamps[file.path]; // the stamp says the folder holds it; without the stamp the write creates it
      await sync(link, [], back);
    }),
    /** Remove from project: the deletion stands and the files go to Deleted files. A deleted main document hands over to another .tex first. */
    forget: (id, paths) => locked(id, async () => {
      const link = await get(id); let state = await api.read(id);
      if (paths.includes(state.project.main)) {
        const main = pickMain(state.files.filter(file => !paths.includes(file.path)));
        if (!main) throw Error('The project needs a .tex main document. Use Put it back instead.');
        await api.change(state.project, state.files, { kind: 'settings', main }); state = await api.read(id);
      }
      for (const path of paths) { delete link.stamps[path]; await api.change(state.project, state.files, { kind: 'remove', from: path }); state = await api.read(id); }
      await put(link);
    }),
    status: text => linked.has(location.hash.slice(1)) ? text.replace('Saved in this browser', 'Saved to your project folder') : text,
    /**
     * Import from the Mac through the helper's file dialog (user, 13 Dec 2026: work where the file is, no folder question). A .tex opens its
     * folder in place (or a new folder beside it holding a copy, when it lies loose in Downloads and similar); a ZIP unpacks into a new folder
     * beside it. Resolves the project id, undefined when the person cancels, or null without the helper (the browser's own import is used).
     */
    async importNative(native) {
      const host = await helper(); let picked;
      try { picked = await host.folder('choose_file'); }
      catch (error) { if (/cancel/i.test(error.message) && !error.lost) return undefined; if (error.lost || !error.kind) return null; throw error; }
      const dir = nativeRoot(host, picked.root, picked.name, picked.path);
      if (picked.mode !== 'zip') return openFolder(dir, native, picked.main);
      const zip = await (await nativeRoot(host, picked.source, '', '').getFileHandle(picked.file)).getFile();
      const read = await readProject([new File([zip], picked.file)]); read.main = pickMain(read.resources);
      if (!read.main) throw Error('The ZIP needs a supported text .tex main document');
      return createLocal(native, picked.name, read.resources, read.main, 'pdflatex', read.folders || [], dir);
    },
    create: (destination, ...args) => destination === 'github' ? createGitHub(...args) : createLocal(...args),
    // Temporary Mac copies of GitHub projects (user, 13 Dec 2026): the helper wrote the files into ~/Library/Caches/LaTeX Local/projects/<id>.
    /** Link the project `id` to the folder the helper just wrote; `originals` are the exact bytes written, so no file is read back. */
    linkTemp: (id, folder, resources, originals) => locked(id, async () => {
      const link = { id, dir: nativeRoot(await helper(), folder.root, folder.name, folder.path), stamps: await stampsFor(resources, originals), root: folder.path, temp: true };
      await put(link); linked.add(id);
    }),
    /** Delete a temporary copy's folder and its link; a folder the person chose is never touched. */
    dropTemp: id => locked(id, async () => {
      const link = await get(id); if (!link?.temp) return;
      await (await helper()).folder('temp_remove', { root: link.dir.root });
      await record('readwrite', store => store.delete(id)); linked.delete(id);
    }),
    /**
     * On the projects page: a temporary copy that is not open in any tab and whose every edit GitHub has confirmed is deleted, folder and Chrome
     * copy; opening it from GitHub again downloads it fresh. Anything that may not be on GitHub yet is kept.
     */
    async sweep() {
      const temps = (await all()).filter(link => link.temp); if (!temps.length) return [];
      const open = new Set(((await navigator.locks.query()).held ?? []).map(lock => lock.name)), status = await (await helper()).github('status'), gone = [];
      for (const link of temps) {
        if (open.has('latex-local-open:' + link.id)) continue;
        const saved = await api.getMeta(link.id, 'github').catch(() => null), bound = status.projects?.find(p => p.project === link.id && p.state === 'bound');
        if (!saved || saved.since !== null || saved.blocked || saved.merge || !bound?.digest || saved.saved?.digest !== bound.digest) continue;
        await disk.dropTemp(link.id); await api.remove(link.id); await import('./history.mjs').then(m => m.erase(link.id)).catch(() => {});
        gone.push(link.id);
      }
      return gone;
    },
    /** Drives the projects page's folder card ({button, title(text), note(text)}); a `?open=` request from Finder/VS Code retitles it. */
    async chooser(native, card, report) {
      const requested = new URL(location.href).searchParams.get('open'), { button } = card;
      if (requested) { card.title('Choose this project’s folder'); card.note(`Open ${requested}. Chrome will ask once for access to its project folder.`); button.classList.add('requested'); }
      const go = id => location.assign('/recovery/native-workspace.html#' + id);
      button.onclick = async () => {
        try {
          const dir = await chooseDirectory();
          go(await openFolder(dir, native, requested));
        } catch (error) { if (error.name !== 'AbortError') report(error.message, true); }
      };
      if (requested) {
        if (!requested.startsWith('/') || !/\.tex$/i.test(requested) || requested.includes('\0')) { report('Invalid .tex opening request', true); return; }
        const matches = (await all()).filter(p => p.root && requested.startsWith(p.root + '/')).sort((a,b) => b.root.length-a.root.length);
        const link = matches[0];
        if (link && await link.dir.queryPermission({ mode: 'readwrite' }) === 'granted') {
          try { go(await openFolder(link.dir, native, requested)); } catch (error) { report(error.message, true); }
        } else if (link) {
          card.title('Allow this project folder');
          button.onclick = async () => {
            try {
              if (await link.dir.requestPermission({ mode: 'readwrite' }) !== 'granted') throw Error('Folder permission was not granted; original files were not changed.');
              go(await openFolder(link.dir, native, requested));
            } catch (error) { report(error.message, true); }
          };
        }
      }
    },
  };
  globalThis.overleafLocalDisk = disk; return disk;
}
