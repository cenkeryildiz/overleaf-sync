// SPDX-License-Identifier: AGPL-3.0-only
// GH-01: Settings › GitHub. Sign in with a device code and create one private repository for the open project. Every call goes to
// this computer's helper (native/src/github.rs), which keeps the sign-in in the Keychain; this page never sees a token.
import { settingRow } from './this-computer.mjs';
import { texHost } from './lan-compile.mjs';
import { buildSnapshot, pushSnapshot, pullSnapshot } from './github-snapshot.mjs';

const el = (tag, props = {}, ...children) => { const n = Object.assign(document.createElement(tag), props); n.append(...children); return n; };
const button = (textContent, onclick) => el('button', { type: 'button', className: 'btn btn-secondary btn-sm', textContent, onclick });

/** Rows for the GitHub tab; `host` is the helper client (tests pass a fake). */
export async function githubRows(context, host = texHost()) {
  const call = (op, args) => host.github(op, args);
  let status;
  try { status = await call('status'); }
  catch (error) { return [settingRow({ id: 'github-unavailable', title: 'GitHub storage', description: error.lost ? 'Needs this computer’s helper. Install it under This computer.' : error.message, control: el('span') }).row]; }
  if (!status.configured) return [settingRow({ id: 'github-unavailable', title: 'GitHub storage', description: 'Not set up in this version yet.', control: el('span') }).row];

  const account = settingRow({ id: 'github-account', title: 'GitHub account', control: el('span') });
  const project = settingRow({ id: 'github-project', title: 'Store this project on GitHub', control: el('span') });
  const saving = settingRow({ id: 'github-snapshot', title: 'Save to GitHub', control: el('span') });
  saving.row.hidden = true;
  const control = row => row.row.querySelector('.ide-setting-input');
  let polling = 0; // generation: a newer connect or a disconnect stops an older poll loop

  const render = async () => {
    status = await call('status').catch(() => status);
    const set = (row, ...nodes) => control(row).replaceChildren(...nodes);
    if (!status.connected) {
      account.describe('Not connected. Signing in opens GitHub in a new tab, where you enter a short code.');
      set(account, button('Connect', connect));
    } else {
      account.describe(`Connected as ${status.login}. The sign-in is kept in this Mac’s Keychain.`);
      set(account, button('Disconnect', async () => { polling++; await call('disconnect').catch(() => {}); await render(); }));
    }
    const id = context.project?.(), bound = status.projects?.find(p => p.project === id);
    saving.row.hidden = bound?.state !== 'bound';
    if (bound?.state === 'bound') {
      project.describe(`Linked to the private repository ${bound.repository}.`);
      set(project, el('a', { href: `https://github.com/${bound.repository}`, target: '_blank', rel: 'noopener noreferrer', textContent: 'Open on GitHub' }));
      await renderSaving(bound);
      return;
    }
    project.describe('Creates a private repository in your GitHub account for this project. Saving to it uploads the project’s files, its PDF and its edit history to GitHub, a third-party service; people you add to the repository can read them. Editing and compiling here keep working offline.');
    const name = el('input', { type: 'text', className: 'form-control form-control-sm', ariaLabel: 'Repository name', placeholder: 'repository-name', value: bound?.name ?? '', maxLength: 100, spellcheck: false });
    const create = button(bound ? 'Retry' : 'Create private repository', async () => {
      create.disabled = true;
      try { await call('provision', { project: id, name: name.value.trim() }); }
      catch (error) { project.describe(error.message); create.disabled = false; return; }
      await render();
    });
    create.disabled = !status.connected || !id;
    set(project, name, create);
  };
  // GH-02: manual Save and Open from GitHub for a linked project. The status line names one of: not saved yet, synchronized, changed
  // locally, changed on GitHub, or the reason the last attempt failed. Saving never touches the open project.
  let busy = false, last = '', link = null;
  const when = seconds => new Date(seconds * 1000).toLocaleString();
  const renderSaving = async bound => {
    const id = context.project();
    const save = button('Save to GitHub now', () => run(async () => {
      const snapshot = await buildSnapshot(await context.snapshot()), r = await pushSnapshot(host, id, snapshot);
      last = (r.unchanged ? 'Nothing changed: GitHub already has this version.' : `Saved to GitHub (${r.files} files), and read back to check.`) +
        (snapshot.complete ? '' : ` Not a complete copy: left out ${snapshot.omitted.join('; ')}.`);
    }));
    const open = button('Open from GitHub', () => run(async () => {
      const pulled = await pullSnapshot(host, id), copy = await context.copy(`${bound.name} (from GitHub)`.slice(0, 200), pulled);
      const notes = [...pulled.omitted, ...(pulled.history && !copy.history ? ['edit history'] : []), ...(pulled.pdf && !copy.pdf ? ['the PDF'] : [])];
      last = `Opened a new copy of the GitHub version in Saved projects${notes.length ? `; without ${notes.join(', ')}` : ''}. This project is unchanged.`;
      link = el('a', { href: `/recovery/native-workspace.html#${copy.id}`, target: '_blank', rel: 'noopener noreferrer', textContent: 'Open the copy' });
    }));
    const run = async action => {
      if (busy) return; busy = true; save.disabled = open.disabled = true; saving.describe('Working…');
      try { await action(); } catch (error) { last = `Failed: ${error.message.replace(/\.$/, '')}. This project here is unchanged.`; link = null; }
      busy = false; await render();
    };
    control(saving).replaceChildren(save, open);
    if (context.shared?.()) { save.disabled = open.disabled = true; saving.describe('Not available in a shared session. Save from your own copy of the project.'); return; }
    if (busy) { save.disabled = open.disabled = true; return; }
    if (last) { saving.describe(last); if (link) control(saving).append(link); last = ''; link = null; return; }
    saving.describe('Checking…');
    const [local, remote] = await Promise.all([context.snapshot().then(buildSnapshot).catch(error => ({ error })), call('check', { project: id }).catch(error => ({ error }))]);
    const tail = (bound.pending ? ' An earlier save was interrupted; save again to finish it.' : '') + (bound.saved ? ` Last saved ${when(bound.saved)}.` : '');
    saving.describe(remote.error ? `GitHub could not be checked: ${remote.error.message}.${tail}`
      : local.error ? `This project could not be read for saving: ${local.error.message}`
      : !bound.digest ? 'Not saved to GitHub yet.'
      : remote.changed ? `Changed on GitHub since this computer last saved. Saving is blocked so nothing is overwritten: use Open from GitHub to get that version as a copy.${tail}`
      : local.digest === bound.digest ? `Synchronized with GitHub.${tail}` : `Changed here since the last save; not on GitHub yet.${tail}`);
  };
  const connect = async () => {
    const mine = ++polling;
    let code;
    try { code = await call('connect'); } catch (error) { account.describe(error.message); return; }
    open(code.verification_uri, '_blank', 'noopener');
    account.describe(`Enter ${code.user_code} on the GitHub page that opened (${code.verification_uri}). Waiting…`);
    control(account).replaceChildren(button('Cancel', () => { polling++; render(); }));
    for (let wait = code.interval; mine === polling;) {
      await new Promise(resolve => setTimeout(resolve, wait * 1000));
      if (mine !== polling) return;
      try { const r = await call('poll'); if (!r.pending) break; wait = r.interval; }
      catch (error) { if (mine === polling) { await render(); account.describe(error.message); } return; }
    }
    if (mine === polling) await render();
  };
  await render();
  return [account.row, project.row, saving.row];
}
