// SPDX-License-Identifier: AGPL-3.0-only
// GH-01: Settings › GitHub. Sign in with a device code and create one private repository for the open project. Every call goes to
// this computer's helper (native/src/github.rs), which keeps the sign-in in the Keychain; this page never sees a token.
import { settingRow } from './this-computer.mjs';
import { texHost } from './lan-compile.mjs';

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
    if (bound?.state === 'bound') {
      project.describe(`Linked to the private repository ${bound.repository}.`);
      set(project, el('a', { href: `https://github.com/${bound.repository}`, target: '_blank', rel: 'noopener noreferrer', textContent: 'Open on GitHub' }));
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
  return [account.row, project.row];
}
