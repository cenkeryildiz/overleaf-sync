// SPDX-License-Identifier: AGPL-3.0-only
// GH-08: removing a project and handing a repository over (decisions of 9 December 2026). One "Remove…" dialog on the projects page offers four choices:
// remove from this computer only; stop saving to GitHub and keep it here; delete on GitHub and keep it here (owner); delete on GitHub and here (owner).
// Which choices an account may use is latex-core `github.remove_*`; the helper (native/src/github/remove.rs) checks the owner and the typed name against
// GitHub's current answer by repository id, journals before every request, and refuses any save staged before the link ended. Rules kept here:
// - a ZIP copy (on by default) holds the files, the edit history and the review log, is made before anything changes, and a failed copy stops everything;
// - "this computer only" never drops changes GitHub does not have yet silently: the person saves them first or goes on knowingly (user, 18 Dec 2026);
// - local files are removed only after the step before them is certain: a GitHub deletion must be confirmed (404, an outage or a lost answer leave the
//   project here, shown as unfinished with Retry), and other people's copies and unrelated repositories are never touched;
// - nothing here creates a repository.
import { run } from './core.mjs';
import { buildSnapshot, pushSnapshot, reviewJson } from './github-snapshot.mjs';
import { sanitize } from './review.mjs';

const el = (tag, props = {}, ...children) => { const n = Object.assign(document.createElement(tag), props); n.append(...children); return n; };
const button = (textContent, onclick, className = 'ghost') => el('button', { type: 'button', textContent, onclick, className });

/** What is known about this project's link, with the choices this account has: { state, linked, name, owner, me, reachable, note, transfer, plan }. */
export async function removal(host, project) {
  let info;
  try { info = await host.github('removal', { project }); }
  catch (error) { if (!error.lost) throw error; info = { state: null, linked: false, reachable: false, owner: null, me: null, name: null }; } // no helper: GitHub was never used here
  return { ...info, plan: run('github.remove_plan', { state: info.state ?? null, owner: info.owner ?? null, me: info.me ?? null, reachable: info.reachable === true, name: info.name ?? '' }) };
}

/** The project's saved edit history as the JSON text a ZIP or snapshot carries. Throws when it cannot be read: a copy must not silently lack it. */
export async function historyOf(project, files) {
  const { History } = await import('./history.mjs'), h = new History(project, () => null); await h.open(files);
  const text = await h.pack(files);
  if (typeof text !== 'string') throw Error('The edit history could not be read or is too large to include');
  return text;
}

/** The ZIP of the project's files (with their byte order marks), edit history and review log. `history`/`build` are replaceable for tests. */
export async function zipBytes(store, project, { history = historyOf, build = (...args) => import('/recovery/project-zip.mjs').then(m => m.projectZip(...args)) } = {}) {
  const { files } = await store.read(project), log = sanitize(await store.getMeta(project, 'review') ?? []);
  const bytes = await build(files, await history(project, files), log.length ? reviewJson(log) : undefined);
  if (!bytes?.size) throw Error('The ZIP copy came out empty');
  return bytes;
}

/** A ZIP of the project downloaded by the browser. Throws when the copy cannot be made, so nothing is removed after it. */
export async function zipCopy(store, project, title = 'project') {
  const bytes = await zipBytes(store, project);
  const url = URL.createObjectURL(bytes), link = el('a', { href: url, download: `${title.replace(/[^\w.-]+/g, '_').slice(0, 80) || 'project'}.zip` });
  document.body.append(link); link.click(); link.remove(); setTimeout(() => URL.revokeObjectURL(url), 10_000);
}

/** True when this linked project holds changes GitHub does not have, by the saver's own queue record (github-sync.mjs, key `github`): `since` is set by the
 *  first unsaved change (and on reopening, until a save proves nothing is missing) and cleared only by a save GitHub confirmed. No record: unknown, so warn. */
export async function unsavedChanges(host, store, project, sync = null) {
  const entry = (await host.github('status')).projects?.find(p => p.project === project && p.state === 'bound');
  if (!entry) return false;
  if (sync?.linked && sync.pending) return sync.pending(); // the open page's saver compares its full snapshot with GitHub
  const record = await Promise.resolve(store.getMeta?.(project, 'github')).catch(() => null);
  return !record || record.since != null;
}

/** "Save to GitHub first": the open project's own saver when this page has one, else one save of what is stored here (files, edit history, review
 *  log and the stored PDF, marked as possibly older than the source because its compile state is only known in the editor); then the queue record says saved. */
export async function saveFirst({ host, store, project, sync = null, history = historyOf }) {
  if (sync?.linked) { const done = await sync.saveNow(); if (!done?.ok) throw Error(done?.message || 'Saving to GitHub did not finish'); return; }
  const { project: p, files } = await store.read(project), log = sanitize(await store.getMeta(project, 'review') ?? []), imported = !!p.pdfImported;
  const pdf = p.pdf ? { blob: p.pdf, imported, source: (imported ? p.pdfDigest : p.outputDigest) ?? null, stale: !imported } : null;
  const snap = await buildSnapshot({ main: p.main, compiler: p.compiler, folders: p.folders || [], files, history: await history(project, files), review: log, pdf });
  const r = await pushSnapshot(host, project, snap), record = await store.getMeta(project, 'github').catch(() => null);
  if (record) await store.setMeta(project, 'github', { ...record, since: null, due: null, saved: { ...(record.saved || {}), digest: r.digest ?? snap.digest, at: Date.now() } });
}

/**
 * Carry out one choice ('computer', 'stop', 'github_keep', 'github_delete'). Every check is made again from the helper's current answer.
 * `sync` (github-sync.mjs, when this page runs one for the project) stops its queue once the link has ended. `zip()` runs first.
 * Removing a linked project from this computer only throws an error of kind `unsaved` while GitHub lacks its changes; `discard: true` is the person's answer to go on. A GitHub deletion
 * that GitHub did not confirm throws (the project stays linked and unfinished, Retry applies); one that was confirmed but whose local removal
 * failed throws a message saying so.
 */
export async function removeProject({ host, store, project, choice, typed = '', zip = null, sync = null, discard = false }) {
  const info = await removal(host, project), picked = info.plan.choices.find(c => c.id === choice);
  if (!picked?.allowed) throw Error(picked?.why || 'Choose one of the options');
  const github = choice.startsWith('github_');
  if (github) run('github.remove_confirm', { typed, name: info.name });
  if (choice === 'computer' && info.linked && !discard && await unsavedChanges(host, store, project, sync)) throw Object.assign(Error('This project has changes that are not on GitHub yet'), { kind: 'unsaved' });
  if (zip) await zip(); // nothing has changed yet: a failed copy stops here
  if (github) { await host.github('delete', { project, confirm: typed }); await sync?.end(); }
  else if (info.linked) { await host.github('unlink', { project }); await sync?.end(); }
  if (choice === 'computer' || choice === 'github_delete') {
    try { await globalThis.overleafLocalDisk?.dropTemp?.(project); await store.remove(project); await import('./history.mjs').then(m => m.erase(project)); } // a temporary Mac copy goes with it
    catch (error) { throw Error(`${github ? 'Deleted on GitHub, but r' : 'R'}emoving it from this computer failed: ${error.message}. ${github ? 'Use “Remove from this computer only” to finish.' : 'Nothing else changed.'}`); }
  }
  return { choice, deletedOnGithub: github, removedHere: choice === 'computer' || choice === 'github_delete' };
}

/** Take back an unfinished deletion that did not happen (only while GitHub shows the repository). */
export const resumeSaving = (host, project) => host.github('resume', { project });

/** The dialog. `done(result)` is called once after a completed removal from this computer, so the page can drop the row. */
export function removeDialog({ host, store, project, title, sync = null, done = () => {}, zip = () => zipCopy(store, project, title) }) {
  const dialog = el('dialog', { className: 'remove-dialog' }), body = el('div'), status = el('p', { role: 'status' });
  dialog.append(el('h2', { textContent: `Remove “${title}”` }), body, status);
  const close = () => { dialog.close?.(); dialog.remove(); };
  const render = async () => {
    let info;
    try { info = await removal(host, project); }
    catch (error) { body.replaceChildren(el('p', { textContent: error.message }), button('Close', close)); return; }
    // user, 13 Dec 2026: a project deleted on GitHub is not kept here, so "Delete on GitHub and keep it here" is not offered (removeProject still accepts it)
    const choices = info.plan.choices.filter(c => c.id !== 'github_keep'), first = choices.find(c => c.id === 'stop' && c.allowed) ?? choices[0]; // the choice that deletes nothing, when there is one
    const radios = choices.map(c => {
      const input = el('input', { type: 'radio', name: 'remove-choice', value: c.id, disabled: !c.allowed, checked: c === first, onchange: update });
      return el('div', {}, el('label', {}, input, ` ${c.label}`), ...(c.allowed ? [] : [el('div', { className: 'project-meta', textContent: c.why })]));
    });
    const picked = () => dialog.querySelector('input[name="remove-choice"]:checked')?.value;
    const copy = el('input', { type: 'checkbox', checked: true }), typed = el('input', { type: 'text', ariaLabel: 'Repository name', spellcheck: false, autocomplete: 'off', oninput: () => update() });
    const copyRow = el('label', {}, copy, ' Download a ZIP copy first'), typedRow = el('label', {}, `To delete it on GitHub, type its name there (${info.name ?? ''}): `, typed);
    // user, 18 Dec 2026: changes GitHub does not have are never dropped silently: save them first, or go on knowingly
    const warn = kept => { say(''); body.replaceChildren(el('p', { textContent: 'This project has changes that are not on GitHub yet. Removing it from this computer would lose them.' }),
      button('Save to GitHub first', async () => { say('Saving to GitHub…'); try { await saveFirst({ host, store, project, sync }); await attempt(false, kept); } catch (error) { say(`Not saved: ${error.message}`); } }, 'primary'),
      button('Remove anyway', () => attempt(true, kept)), button('Cancel', close)); };
    const attempt = async (discard, kept = { choice: picked(), typed: typed.value, zipFirst: copy.checked }) => { // the answers are kept: the warning replaces the choices
      const { choice, zipFirst } = kept;
      go.disabled = true; say('Working…');
      try {
        const r = await removeProject({ host, store, project, choice, typed: kept.typed, zip: zipFirst && choice !== 'stop' ? zip : null, sync, discard });
        body.replaceChildren(el('p', { textContent: r.deletedOnGithub ? 'Deleted on GitHub. Copies other people have are not deleted.' : r.removedHere ? 'Removed from this computer.' : 'This project no longer saves to GitHub.' }), button('Close', close));
        say(''); if (r.removedHere) done(r);
      } catch (error) { if (error.kind === 'unsaved') return warn(kept); await render(); say(`Not finished: ${error.message}`); }
    };
    const go = button(info.plan.deleting ? 'Retry' : 'Remove', () => attempt(false), 'primary');
    function update() { const github = picked()?.startsWith('github_'); typedRow.hidden = !github; copyRow.hidden = picked() === 'stop'; go.disabled = !picked() || (github && typed.value !== info.name); }
    const unfinished = info.plan.deleting ? [el('p', { textContent: 'Deleting on GitHub did not finish. It is not shown as deleted until GitHub confirms it. Retry, or take the deletion back.' }), button('Take the deletion back', async () => { try { await resumeSaving(host, project); await render(); } catch (error) { say(error.message); } })] : [];
    body.replaceChildren(...unfinished, ...radios, copyRow, typedRow, el('p', { className: 'library-note', textContent: 'Copies other people have, on their computers or in their GitHub accounts, are not deleted.' }), go, button('Cancel', close));
    update();
  };
  const say = text => { status.textContent = text; };
  document.body.append(dialog); if (dialog.showModal) dialog.showModal(); else dialog.setAttribute('open', '');
  render();
  return dialog;
}

/** The rows of the handover: { rule: { can, why, targets, incomplete }, done } from the helper's answer (a handover GitHub now shows as finished is reported once). */
export async function transferState(host, project) {
  const info = await host.github('removal', { project });
  const listed = await host.github('people', { project }).catch(() => null);
  const owner = info.owner ?? info.repository?.split('/')[0] ?? null;
  const done = info.transfer?.state === 'done' ? info.transfer.to : null;
  const rule = owner ? run('github.remove_transfer_plan', { owner, me: info.me ?? null, reachable: info.reachable === true, collaborators: listed?.collaborators ?? null, transfer: done ? null : info.transfer ?? null }) : { can: false, why: null, targets: [], incomplete: null };
  return { rule, done };
}

/** Hand the repository to `to` (a co-owner). The helper journals first; the transfer is incomplete until the new owner accepts on GitHub. */
export async function transfer(host, project, to) {
  const { rule } = await transferState(host, project);
  if (!rule.can || !rule.targets.includes(to)) throw Error(rule.why || 'Choose one of your co-owners');
  return host.github('transfer', { project, new_owner: to });
}
