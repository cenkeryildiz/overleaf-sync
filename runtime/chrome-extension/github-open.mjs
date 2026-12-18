// SPDX-License-Identifier: AGPL-3.0-only
// GH-04: find the LaTeX Local projects this GitHub account can open (its own and those it collaborates on) and open one from the projects page,
// with the other participants offline. A project is linked to its repository by two stable ids (the project UUID, which is also the local project
// id, and GitHub's numeric repository id), so a rename or transfer never makes a duplicate. What is allowed is decided by latex-core `binding.*`;
// the helper (native/src/github/bind.rs) makes the requests and checks access again on every use. Opening only ever ADDS a local project or a link:
// it never replaces local work, and a local project whose files differ from GitHub's is left alone (reconciling them is GH-06).
import { run } from './core.mjs';
import { buildSnapshot, pullSnapshot, openCopy } from './github-snapshot.mjs';

const links = status => (status.projects ?? []).filter(p => p.state === 'bound' && Number.isSafeInteger(p.repository_id)).map(({ project, repository_id }) => ({ project, repository_id }));
const plan = async (host, store, entry, same) => run('binding.plan', { entry, bindings: links(await host.github('status')), local: (await store.list()).map(p => p.id), same: same ?? null });

/** The compatible and incompatible LaTeX Local repositories of the account, each with what may be done: { rows: [{ entry, action, reason }], truncated }. */
export async function findProjects(host, store) {
  const status = await host.github('status');
  if (!status.configured) throw Error('GitHub storage is not set up in this version yet');
  if (!status.connected) throw Error('Connect to GitHub first to see your projects');
  const { repositories, truncated } = await host.github('discover'), bindings = links(status), local = (await store.list()).map(p => p.id);
  const rows = repositories.map(entry => {
    const full = { ...entry, claims: repositories.filter(o => o.repository_id !== entry.repository_id && entry.project && o.project === entry.project).length };
    return { entry: full, ...run('binding.plan', { entry: full, bindings, local, same: null }) };
  });
  return { rows, truncated, login: status.login ?? null };
}

/**
 * Delete one listed repository on GitHub, and its project on this computer too (user, 13 Dec 2026: a project saved to GitHub is not kept here
 * once it is deleted there). The helper deletes only a linked repository, so an unlinked one is linked first (no download) and the link is taken
 * back when the deletion did not start. Owner and typed name are checked again by the helper; the local copy goes only after GitHub confirms.
 */
export async function deleteRow(host, store, row, typed) {
  const { entry } = row, project = entry.project, { removal, removeProject } = await import('./github-remove.mjs');
  const linked = ['bound', 'deleting'].includes((await removal(host, project)).state);
  if (!linked) await host.github('adopt', { project, repository_id: entry.repository_id });
  const here = (await store.list()).some(p => p.id === project);
  try { return await removeProject({ host, store, project, choice: here ? 'github_delete' : 'github_keep', typed }); }
  catch (error) {
    if (!linked && (await removal(host, project).catch(() => null))?.state === 'bound') await host.github('unlink', { project }).catch(() => {});
    throw error;
  }
}

/** True when the local project `id` has exactly the files, folders, main file and compiler of the pulled snapshot (history and PDF are not compared). */
async function sameContent(store, id, pulled) {
  const { project, files } = await store.read(id);
  const facts = source => buildSnapshot(source).then(({ manifest: m }) => JSON.stringify([m.main, m.compiler, m.folders, m.files]));
  const local = await facts({ main: project.main, compiler: project.compiler, folders: project.folders || [], files: files.map(({ path, content, data, bom }) => content !== undefined ? { path, content, bom } : { path, data }) });
  return local === await facts({ main: pulled.main, compiler: pulled.compiler, folders: pulled.folders, files: pulled.resources });
}

/**
 * Carry out the action for one row. The plan is made again from the current links and projects, and the helper re-checks access by repository id
 * before it reads anything. Resolves { action, id } (open this local project), or { action: 'separate_copy', reason, pulled } when the local project
 * with this id differs from GitHub's: nothing was linked or changed, and `openSeparate` can open GitHub's version as an unlinked copy.
 * A copy that opened but could not be linked says so in `linkError`.
 */
export async function openRow(host, store, native, row) {
  const { entry } = row; let { action, reason } = await plan(host, store, entry);
  if (action === 'inspect') throw Error(reason);
  if (action === 'open_existing') return { action, id: entry.project };
  const disk = action === 'open_copy' ? globalThis.overleafLocalDisk : null; // a new copy goes to a temporary Mac folder (user, 13 Dec 2026)
  const pulled = await pullSnapshot(host, null, entry.repository_id, { save: !!disk?.linkTemp }); // verified against its manifest; nothing local changes
  if (pulled.project !== entry.project) throw Error('The repository now belongs to another project. Nothing was opened');
  if (action === 'compare') {
    ({ action, reason } = await plan(host, store, entry, await sameContent(store, entry.project, pulled)));
    if (action === 'separate_copy') return { action, reason, pulled };
    if (action !== 'link_existing') throw Error(reason || 'This project cannot be linked');
  }
  const link = () => host.github('adopt', { project: entry.project, repository_id: entry.repository_id, commit: pulled.commit, digest: pulled.digest });
  if (action === 'link_existing') { await link(); return { action, id: entry.project }; }
  if (action !== 'open_copy') throw Error('This project cannot be opened');
  const done = await openCopy(store, native, entry.full_name.split('/')[1].slice(0, 200), pulled, entry.project); // adds a project with the shared UUID; refused if one exists
  if (pulled.folder) await disk.linkTemp(done.id, pulled.folder, pulled.resources, pulled.originals);
  try { await link(); } catch (error) { return { action, id: done.id, linkError: error.message }; }
  return { action, id: done.id };
}

/** GitHub's version as a separate, unlinked local copy (a new id): the way out when the local project with the shared id differs. */
export const openSeparate = (store, native, row, pulled) => openCopy(store, native, `${row.entry.full_name.split('/')[1]} (from GitHub)`.slice(0, 200), pulled);

const el = (tag, props = {}, ...children) => { const n = Object.assign(document.createElement(tag), props); n.append(...children); return n; };
/** One entry for the projects page: "Projects on GitHub". `native` is the bundled editor data; `host` the helper client (tests pass a fake). */
export function githubProjects(store, native, host, go = id => location.assign('/recovery/native-workspace.html#' + id)) {
  const status = el('p', { role: 'status', className: 'library-note' }), list = el('div', { className: 'project-list' });
  const find = el('button', { type: 'button', textContent: 'Refresh', className: 'ghost' });
  const say = text => { status.textContent = text; };
  let login = null;
  const show = async () => {
    list.replaceChildren(); find.disabled = true; say('Looking on GitHub…');
    try {
      const found = await findProjects(host ??= await import('./lan-compile.mjs').then(m => m.texHost()), store), { rows, truncated } = found; login = found.login;
      for (const row of rows) list.append(entryRow(row));
      say(rows.length ? `${rows.length} project${rows.length === 1 ? '' : 's'} found${truncated ? ' among your 200 most recently updated repositories' : ''}.` : 'No LaTeX Local projects found in your GitHub account or the repositories shared with you.');
    } catch (error) { say(error.lost ? 'Needs the LaTeX Local helper: double-click \"Install LaTeX Local\" in the extension folder, then quit and reopen Chrome.' : error.message); }
    find.disabled = false;
  };
  const entryRow = row => {
    const { entry } = row, line = el('div', { className: 'project-row' }), info = el('div', { className: 'project-main' }, el('strong', { textContent: entry.full_name }));
    line.append(el('span', { className: 'project-icon', ariaHidden: 'true', textContent: 'TeX' }), info); // the same row as "Saved on this device": icon, name and meta line, then the buttons
    const note = el('div', { className: 'project-meta', textContent: row.reason || ({ open_existing: 'Already on this computer, linked.', open_copy: 'Not on this computer yet. Open downloads it from GitHub.', compare: 'A project with this id is already here; it is compared before linking.' })[row.action] || '' });
    const act = (label, work) => el('button', { type: 'button', textContent: label, className: 'ghost', onclick: async event => {
      const button = event.currentTarget; button.disabled = true; note.textContent = 'Working…';
      try { const done = await work(); if (done) { note.textContent = done.note ?? ''; if (done.go) go(done.go); } } catch (error) { note.textContent = error.message; } button.disabled = false;
    } });
    const open = label => act(label, async () => {
      const done = await openRow(host, store, native, row);
      if (done.action === 'separate_copy') { line.append(act('Open the GitHub version as a separate copy', async () => { const copy = await openSeparate(store, native, row, done.pulled); return { go: copy.id }; })); return { note: done.reason }; }
      return done.linkError ? { note: `Opened here, but not linked: ${done.linkError}. Open it from this list again to link it.`, go: undefined } : { go: done.id };
    });
    info.append(note);
    if (row.action !== 'inspect') { const button = open('Open'); button.className = 'primary'; line.append(button); }
    const [owner, name] = entry.full_name.split('/');
    if (row.action !== 'inspect' && login && owner.toLowerCase() === login.toLowerCase()) { // only the owner may delete; the helper checks again
      const typed = el('input', { type: 'text', placeholder: name, spellcheck: false, autocomplete: 'off', ariaLabel: `Type ${name} to delete it on GitHub` });
      const confirm = el('div', { className: 'project-meta', hidden: true }, `Deletes the repository on GitHub for everyone, and the project on this computer. Type ${name} to confirm: `, typed,
        act('Delete', async () => { await deleteRow(host, store, row, typed.value); line.remove(); document.querySelector(`#chooser-list .project-row[data-project="${CSS.escape(entry.project)}"]`)?.remove(); say(`Deleted ${entry.full_name}.`); }),
        el('button', { type: 'button', className: 'ghost', textContent: 'Cancel', onclick: () => { confirm.hidden = true; } }));
      info.append(confirm); line.append(el('button', { type: 'button', className: 'ghost', textContent: 'Delete…', ariaLabel: `Delete ${entry.full_name}`, onclick: () => { confirm.hidden = false; typed.focus(); } }));
    }
    info.append(el('a', { href: `https://github.com/${entry.full_name}`, target: '_blank', rel: 'noopener noreferrer', textContent: 'View on GitHub', className: 'project-meta' }));
    return line;
  };
  find.onclick = show;
  return Object.assign(el('section', { className: 'library-section', ariaLabel: 'Projects on GitHub' }, el('h2', { className: 'section-title', textContent: 'Projects on GitHub' }), find, status, list), { refresh: show });
}
