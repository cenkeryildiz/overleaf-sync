// SPDX-License-Identifier: AGPL-3.0-only
// GH-05: co-owners of a project's personal GitHub repository (decision of 9 December 2026). The owner invites a co-owner by GitHub username
// (a write collaborator), and removes one from GitHub and, when the person is linked to a member of the live room, from the room too. A
// removal is journaled by the helper before anything is sent (native/src/github/people.rs), so one half that fails stays visible as
// incomplete and is retried, never silently dropped. Who may do what is latex-core `github.people_*`; GitHub re-checks every request itself.
// `room` (optional): { members: [{ key, role }], remove(key) } of the live internet room this computer owns; without it nothing is linked.
import { run } from './core.mjs';

const membersOf = room => room ? room.members.map(m => ({ key: m.key, role: m.role })) : null;

/** The rows of Settings › GitHub › People with access, from GitHub's answers and the removal journal. */
export async function people(host, project, room = null) {
  const listed = await host.github('people', { project });
  return { ...listed, ...run('github.people_plan', { ...listed, members: membersOf(room) }) };
}

/** Invite `login` as a co-owner (optionally linked to a room member). Checked here first, then by the helper and by GitHub. */
export async function invite(host, project, login, { member = null, room = null } = {}) {
  const listed = await host.github('people', { project }), name = login.trim();
  run('github.people_invite_check', { login: name, owner: listed.owner, me: listed.me, is_owner: listed.is_owner, member, members: membersOf(room) });
  return host.github('invite', { project, login: name, ...(member ? { member } : {}) });
}

/**
 * Remove `login` from GitHub and, if linked to a room member, from the live room. Each half is reported to the helper's journal; a half
 * that cannot be done now (the room is not open here, a network error) leaves the removal incomplete and `remove` can be called again.
 * Resolves { done, entry }.
 */
export async function remove(host, project, login, room = null) {
  let entry, failure = null;
  try { entry = await host.github('remove', { project, login }); }
  catch (error) { failure = error; entry = (await host.github('people', { project }).catch(() => null))?.access?.[login]; } // the room half need not wait for GitHub
  if (entry?.removed) return { done: true, entry };
  const pending = entry?.p2p === 'pending' ? entry.member : null;
  if (pending && room) {
    if (room.members.some(m => m.key === pending)) await room.remove(pending); // already gone from the signed list: only the journal is behind
    const marked = await host.github('access_mark', { project, login, p2p: 'done' });
    if (marked?.removed) return { done: true, entry: marked };
    entry = marked;
  }
  if (failure) throw failure;
  return { done: false, entry };
}

/** Linked co-owners whose room membership ended or no longer allows a copy: remove their repository access as well. */
export async function revokeStale(host, project, room) {
  if (!room) return [];
  const { revoke, is_owner } = await people(host, project, room);
  if (!is_owner) return [];
  const results = [];
  for (const { login } of revoke) results.push(await remove(host, project, login, room).then(r => ({ login, ...r }), error => ({ login, done: false, error: error.message })));
  return results;
}

export const invitations = host => host.github('invitations', {}).then(r => r.invitations);
export const accept = (host, id) => host.github('accept', { id });
