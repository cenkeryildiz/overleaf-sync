// SPDX-License-Identifier: AGPL-3.0-only
// GH-01: Settings › GitHub. Sign in with a device code and create one private repository for the open project. Every call goes to
// this computer's helper (native/src/github.rs), which keeps the sign-in in the Keychain; this page never sees a token.
import { settingRow } from './this-computer.mjs';
import { texHost } from './lan-compile.mjs';
import { buildSnapshot, pushSnapshot, pullSnapshot } from './github-snapshot.mjs';
import { listConflicts, reviewConflict, resolve, describe } from './github-merge.mjs';
import { transferState, transfer as handOver } from './github-remove.mjs';
import { people as listPeople, invite, remove as removePerson, invitations, accept } from './github-people.mjs';

const el = (tag, props = {}, ...children) => { const n = Object.assign(document.createElement(tag), props); n.append(...children); return n; };
const button = (textContent, onclick) => el('button', { type: 'button', className: 'btn btn-secondary btn-sm', textContent, onclick });

/** Rows for the GitHub tab; `host` is the helper client (tests pass a fake). */
export async function githubRows(context, host = context.host ?? texHost()) {
  const call = (op, args) => host.github(op, args);
  let status;
  try { status = await call('status'); }
  catch (error) { return [settingRow({ id: 'github-unavailable', title: 'GitHub storage', description: error.lost ? 'Needs the LaTeX Local helper: double-click \"Install LaTeX Local\" in the extension folder, then quit and reopen Chrome.' : error.message, control: el('span') }).row]; }
  if (!status.configured) return [settingRow({ id: 'github-unavailable', title: 'GitHub storage', description: 'Not set up in this version yet.', control: el('span') }).row];

  const account = settingRow({ id: 'github-account', title: 'GitHub account', control: el('span') });
  const project = settingRow({ id: 'github-project', title: 'Store this project on GitHub', control: el('span') });
  const saving = settingRow({ id: 'github-snapshot', title: 'Save to GitHub', control: el('span') });
  const auto = settingRow({ id: 'github-auto', title: 'Save to GitHub automatically', description: 'Saves this project in the background while you work: every few minutes (at least 1), after every compile (at most once a minute), or only when you press Save. Editing and compiling here keep working without a connection; a save that cannot reach GitHub is kept and tried again.', control: el('span') });
  // GH-06 (approved design, 9 December 2026): an unresolved conflict on GitHub is named here, reviewed, and applied only on confirmation.
  const conflict = settingRow({ id: 'github-conflict', title: 'Unresolved conflict on GitHub', control: el('span') });
  const note = conflict.row.querySelector('.ide-setting-description'); if (note?.style) note.style.whiteSpace = 'pre-line'; // one change per line
  // GH-05 (approved design, 9 December 2026): who has access, invitations by GitHub username, removals that show when one half is incomplete.
  const access = settingRow({ id: 'github-people', title: 'People with access', control: el('span') });
  const accessNote = access.row.querySelector('.ide-setting-description'); if (accessNote?.style) accessNote.style.whiteSpace = 'pre-line';
  // GH-08 (approved design, 9 December 2026): the owner hands the repository to a co-owner; it stays incomplete, with Retry, until that person accepts on GitHub.
  const handover = settingRow({ id: 'github-transfer', title: 'Transfer ownership', control: el('span') });
  saving.row.hidden = auto.row.hidden = conflict.row.hidden = access.row.hidden = handover.row.hidden = true;
  const control = row => row.row.querySelector('.ide-setting-input');
  let polling = 0; // generation: a newer connect or a disconnect stops an older poll loop

  const render = async () => {
    status = await call('status').catch(() => status);
    context.account?.(status.connected); // the projects page lists GitHub projects once connected
    const set = (row, ...nodes) => control(row).replaceChildren(...nodes);
    if (!status.connected) {
      account.describe('Not connected. Signing in opens GitHub in a new tab, where you enter a short code.');
      set(account, button('Connect', connect));
    } else {
      account.describe(`Connected as ${status.login}. The sign-in is kept in this Mac’s Keychain.`);
      // GitHub's code page signs in whichever account is signed in on github.com in this browser: switch there first to change account
      set(account, button('Change account', async () => { polling++; await call('disconnect').catch(() => {}); await connect(); }), button('Disconnect', async () => { polling++; await call('disconnect').catch(() => {}); await render(); }));
    }
    const id = context.project?.(), bound = status.projects?.find(p => p.project === id);
    saving.row.hidden = auto.row.hidden = bound?.state !== 'bound' || !context.sync; handover.row.hidden = true;
    if (bound?.state === 'bound') saving.row.hidden = false;
    if (bound?.state === 'bound') {
      project.describe(`Linked to the private repository ${bound.repository}.`);
      set(project, el('a', { href: `https://github.com/${bound.repository}`, target: '_blank', rel: 'noopener noreferrer', textContent: 'Open on GitHub' }));
      renderAuto(); await renderSaving(bound); await renderConflict(); await renderPeople(); await renderTransfer();
      return;
    }
    await renderPeople(); // invitations to this account can be accepted from any project
    project.describe('Creates a private repository in your GitHub account for this project. Saving to it uploads the project’s files, its PDF and its edit history to GitHub, a third-party service; people you add to the repository can read them. Editing and compiling here keep working offline.');
    const name = el('input', { type: 'text', className: 'form-control form-control-sm', ariaLabel: 'Repository name', placeholder: 'repository-name', value: bound?.name ?? '', maxLength: 100, spellcheck: false });
    const create = button(bound ? 'Retry' : 'Create private repository', async () => {
      create.disabled = true;
      try { await call('provision', { project: id, name: name.value.trim() }); await context.sync?.refresh(); }
      catch (error) { project.describe(error.message); create.disabled = false; return; }
      await render();
    });
    create.disabled = !status.connected || !id;
    set(project, name, create);
  };
  // GH-02: manual Save and Open from GitHub for a linked project. The status line names one of: not saved yet, synchronized, changed
  // locally, changed on GitHub, or the reason the last attempt failed. Saving never touches the open project.
  // GH-03: the choice is stored with the project (github-sync.mjs). User, 13 Dec 2026: any interval from 1 minute to a day, or after every
  // compile (at most once a minute); the limits are latex-core's (sync.rs MINUTES), which refuses anything else.
  const CHOICES = [['auto', 'Every few minutes'], ['compile', 'After every compile'], ['manual', 'Only when I press Save']];
  const renderAuto = () => {
    const queue = context.sync?.queue; if (!queue) return;
    const select = el('select', { className: 'form-control form-control-sm', ariaLabel: 'When to save to GitHub' });
    for (const [value, label] of CHOICES) select.append(el('option', { value, textContent: label }));
    select.value = queue.mode;
    const minutes = el('input', { type: 'number', min: 1, max: 1440, step: 1, value: queue.minutes, className: 'form-control form-control-sm', ariaLabel: 'Minutes between saves', title: 'Minutes between saves (1 to 1440)' });
    if (minutes.style) minutes.style.width = '5.5em'; minutes.hidden = queue.mode !== 'auto';
    const apply = () => context.sync.settings(select.value, Number(minutes.value)).then(render, error => auto.describe(error.message));
    select.onchange = () => { minutes.hidden = select.value !== 'auto'; apply(); };
    minutes.onchange = () => { if (Number.isInteger(Number(minutes.value)) && minutes.value >= 1 && minutes.value <= 1440) apply(); else { minutes.value = context.sync.queue.minutes; auto.describe('Choose a whole number of minutes, from 1 to 1440.'); } }; // a refused value is not kept
    control(auto).replaceChildren(select, minutes);
  };
  let busy = false, last = '', link = null;
  const when = seconds => new Date(seconds * 1000).toLocaleString();
  const renderSaving = async bound => {
    const id = context.project();
    const save = button('Save to GitHub now', () => run(async () => {
      if (context.sync) { // the background saver owns the queue: one saver, so a manual save and an automatic one never run together
        const r = await context.sync.saveNow(); if (!r?.ok) throw Error(r?.message || 'GitHub did not accept the save');
        last = (r.unchanged ? 'Nothing changed: GitHub already has this version.' : `Saved to GitHub${r.files ? ` (${r.files} files)` : ''}, and read back to check.`) + (r.omitted?.length ? ` Not a complete copy: left out ${r.omitted.join('; ')}.` : ''); return;
      }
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
    const mine = context.sync?.state();
    if (mine?.state === 'held') { save.disabled = true; saving.describe(mine.message); return; }
    if (!context.sync && context.shared?.()) { save.disabled = open.disabled = true; saving.describe('Not available in a shared session. Save from your own copy of the project.'); return; }
    if (busy) { save.disabled = open.disabled = true; return; }
    if (last) { saving.describe(last); if (link) control(saving).append(link); last = ''; link = null; return; }
    saving.describe('Checking…');
    const [local, remote] = await Promise.all([context.snapshot().then(buildSnapshot).catch(error => ({ error })), call('check', { project: id }).catch(error => ({ error }))]);
    const note = mine && ['blocked', 'waiting'].includes(mine.state) ? ` ${mine.message.replace(/\.$/, '')}${mine.state === 'blocked' ? '. Press Save now once that is fixed.' : '.'}` : mine?.mode === 'auto' && mine.since !== null ? ` Saves automatically about every ${mine.minutes} minutes.` : '';
    const tail = (bound.pending ? ' An earlier save was interrupted; save again to finish it.' : '') + (bound.saved ? ` Last saved ${when(bound.saved)}.` : '') + note;
    saving.describe(remote.error ? `GitHub could not be checked: ${remote.error.message}.${tail}`
      : local.error ? `This project could not be read for saving: ${local.error.message}`
      : !bound.digest ? 'Not saved to GitHub yet.'
      : remote.changed ? `Changed on GitHub since this computer last saved. Saving brings that version in when nothing changed here; otherwise both versions are kept on GitHub and nothing is overwritten.${tail}`
      : local.digest === bound.digest ? `Synchronized with GitHub.${tail}` : `Changed here since the last save; not on GitHub yet.${tail}`);
  };
  let review = null; // the conflict being reviewed: { plan, head, conflict, incoming }
  const renderConflict = async () => {
    const id = context.project(), set = (...nodes) => control(conflict).replaceChildren(...nodes);
    const list = await listConflicts(host, id).catch(() => null);
    conflict.row.hidden = !list?.length; if (!list?.length) { review = null; return; }
    const first = list[0], when = first.at ? new Date(first.at * 1000).toLocaleString() : 'an unknown time';
    const intro = `Another version was saved on ${when}${first.by ? ` by ${first.by}` : ''} while this one was being edited. Both versions are kept on GitHub.${list.length > 1 ? ` ${list.length - 1} more after this one.` : ''}`;
    if (review?.conflict.commit !== first.commit) review = null;
    if (!review) {
      conflict.describe(intro);
      const open = button('Review conflict', async () => {
        open.disabled = true; conflict.describe('Reading both versions…');
        try { review = await reviewConflict(host, id, first, await context.snapshot()); } catch (error) { conflict.describe(`${intro}\n${error.message}`); open.disabled = false; return; }
        await renderConflict();
      });
      open.disabled = !context.sync || !context.applyIncoming || !!context.shared?.();
      if (context.shared?.()) conflict.describe(`${intro}\nStop sharing to resolve it here, or resolve it on another computer.`);
      return set(open);
    }
    const lines = describe(review.plan);
    conflict.describe([intro, ...(lines.length ? lines : ['Both versions have the same files: resolving only records that on GitHub.'])].join('\n'));
    const apply = button('Apply and save', async () => {
      apply.disabled = later.disabled = true; conflict.describe('Applying and saving…');
      try {
        const r = await resolve(context.sync, review, context.applyIncoming, context.snapshot); review = null;
        if (!r?.ok) throw Error(r?.message || 'GitHub did not accept the save');
        last = 'Conflict resolved and saved to GitHub; both versions stay in its history.';
      } catch (error) { review = null; last = `The conflict is not resolved yet: ${error.message.replace(/\.$/, '')}. Changes already applied here are kept and saved with the next try.`; }
      await render();
    });
    const later = button('Not now', () => { review = null; renderConflict(); });
    set(apply, later);
  };
  let peopleNote = '';
  const renderPeople = async () => {
    const id = context.project(), bound = status.projects?.find(p => p.project === id && p.state === 'bound'), room = context.room?.() ?? null, nodes = [], lines = [];
    const act = (label, work) => button(label, async () => { peopleNote = 'Working…'; try { peopleNote = (await work()) ?? ''; } catch (error) { peopleNote = error.message; } await renderPeople(); });
    if (bound && status.connected) {
      try {
        const list = await listPeople(host, id, room);
        for (const row of list.rows) {
          lines.push(row.label);
          if (row.action === 'remove') nodes.push(act(`Remove ${row.login}`, async () => (await removePerson(host, id, row.login, room)).done ? `${row.login} no longer has access.` : `Removal of ${row.login} is not complete yet; press Retry.`));
          if (row.action === 'retry_remove') nodes.push(act(`Retry ${row.login}`, async () => (await removePerson(host, id, row.login, room)).done ? `${row.login} no longer has access.` : `Removal of ${row.login} is still not complete.`));
          if (row.action === 'retry_invite') nodes.push(act(`Retry ${row.login}`, async () => { await invite(host, id, row.login, { room }); return `Invitation sent to ${row.login}.`; }));
        }
        if (list.can_invite) {
          const name = el('input', { type: 'text', className: 'form-control form-control-sm', ariaLabel: 'GitHub username', placeholder: 'GitHub username', maxLength: 39, spellcheck: false });
          nodes.push(name, act('Invite as co-owner', async () => { const r = await invite(host, id, name.value, { room }); return r.state === 'collaborator' ? `${name.value.trim()} is a co-owner.` : `Invitation sent to ${name.value.trim()}. They accept it on GitHub or in Settings › GitHub.`; }));
          lines.push('Co-owners can save and open this project from their own computer. People who only join live sessions need no GitHub access.');
        } else if (list.why) lines.push(list.why);
      } catch (error) { lines.push(`The list could not be read: ${error.message}`); }
    }
    const mine = status.connected ? await invitations(host).catch(() => []) : [];
    for (const inv of mine) { lines.push(`${inv.inviter ?? 'Someone'} invited you to ${inv.full_name}`); nodes.push(act(`Accept ${inv.full_name}`, async () => { await accept(host, inv.id); return `You can now open ${inv.full_name} from Projects on GitHub.`; })); }
    access.row.hidden = !lines.length;
    if (peopleNote) { lines.push(peopleNote); peopleNote = ''; }
    access.describe(lines.join('\n')); control(access).replaceChildren(...nodes);
  };
  let transferNote = '';
  const renderTransfer = async () => {
    const id = context.project(), set = (...nodes) => control(handover).replaceChildren(...nodes);
    let state; try { state = await transferState(host, id); } catch { return; } // GitHub or the helper cannot be asked: the row stays hidden
    const { rule, done } = state, lines = [];
    if (done) lines.push(`${done} now owns this project’s repository.`);
    if (rule.incomplete) lines.push(rule.incomplete.label); else if (rule.can) lines.push('Hands the repository to a co-owner. They accept on GitHub; until then it stays yours and this shows as not finished.');
    handover.row.hidden = !lines.length || (!rule.can && !rule.incomplete && !done);
    if (transferNote) { lines.push(transferNote); transferNote = ''; }
    handover.describe(lines.join('\n'));
    const act = async to => {
      if (!window.confirm(`Transfer this project’s repository to ${to}? Once they accept, ${to} owns it and you can no longer delete it or hand it over.`)) return;
      transferNote = 'Working…';
      try { const r = await handOver(host, id, to); transferNote = r.pending ? `Waiting for ${to} to accept on GitHub.` : `${to} now owns the repository.`; } catch (error) { transferNote = error.message; }
      await render();
    };
    if (!rule.can) return set();
    if (rule.incomplete) return set(button(`Retry ${rule.incomplete.to}`, () => act(rule.incomplete.to)));
    const pick = el('select', { className: 'form-control form-control-sm', ariaLabel: 'Co-owner' }); for (const login of rule.targets) pick.append(el('option', { value: login, textContent: login }));
    set(pick, button('Transfer ownership', () => act(pick.value)));
  };
  const connect = async () => {
    const mine = ++polling;
    let code;
    try { code = await call('connect'); } catch (error) { account.describe(error.message); return; }
    open(code.verification_uri, '_blank', 'noopener');
    account.describe(`Enter ${code.user_code} on the GitHub page that opened (${code.verification_uri}). For another account, sign in to it on github.com first. Waiting…`);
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
  return [account.row, project.row, saving.row, conflict.row, auto.row, access.row, handover.row];
}
