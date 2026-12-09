// SPDX-License-Identifier: AGPL-3.0-only
// GH-05: co-owners of a personal repository against the fake helper: the owner invites and removes, a co-owner sees the list but cannot change
// it, a copy-restricted guest never gets access, and a removal that covers GitHub and the live room shows an unfinished half until it is retried.
// Rules: runtime/core/src/github/people.rs; requests and journal: native/src/github/people.rs.
import test from 'node:test';
import assert from 'node:assert/strict';
import { people, invite, remove, revokeStale, invitations, accept } from '../runtime/chrome-extension/github-people.mjs';
import { fakeRepoHost } from './fixtures/github-fake-host.mjs';
import { run } from '../runtime/chrome-extension/core.mjs';

const ID = 'abcdef0123456789abcdef01';
const labels = list => list.rows.map(r => [r.label, r.action]);
/** A live room this computer owns: the signed member list and its removal, as p2p-room.mjs offers them. */
const roomOf = members => ({ members, removed: [], async remove(key) { this.removed.push(key); this.members = this.members.filter(m => m.key !== key); } });

test('two co-owners: the owner invites, the invitee accepts on their computer and can see but not change who has access', async () => {
  const owner = fakeRepoHost(ID), repo = owner.repo, grace = fakeRepoHost(ID, { repo, login: 'grace' });
  assert.equal((await invite(owner, ID, ' grace ')).state, 'invited');
  assert.deepEqual(labels(await people(owner, ID)), [['ada — owner (you)', null], ['grace — co-owner, invitation not accepted', 'remove']]);
  const [offer] = await invitations(grace); assert.equal(offer.full_name, 'ada/thesis');
  await assert.rejects(accept(grace, 999), /Unknown invitation/, 'only an invitation that was listed');
  await accept(grace, offer.id);
  assert.deepEqual(labels(await people(owner, ID)), [['ada — owner (you)', null], ['grace — co-owner', 'remove']]);
  const seen = await people(grace, ID);
  assert.deepEqual(labels(seen), [['ada — owner', null], ['grace — co-owner', null]]); assert.equal(seen.can_invite, false); assert.match(seen.why, /Only ada/);
  await assert.rejects(invite(grace, ID, 'linus'), /Only ada/); // refused here first; the helper and GitHub refuse it as well
  assert.equal(repo.invitations.has('linus'), false);
  await assert.rejects(invite(owner, ID, 'ada'), /already own/); await assert.rejects(invite(owner, ID, 'bad name'), /GitHub username/);
});

test('a guest limited to live sessions never gets repository access; a linked member who loses copy permission or leaves the room loses it too', async () => {
  const owner = fakeRepoHost(ID), repo = owner.repo, room = roomOf([{ key: 'K-grace', role: 'copy' }, { key: 'K-guest', role: 'online' }]);
  await assert.rejects(invite(owner, ID, 'guest', { member: 'K-guest', room }), /only work in live sessions/); assert.equal(repo.invitations.size, 0);
  await invite(owner, ID, 'grace', { member: 'K-grace', room }); repo.invitations.delete('grace'); repo.collaborators.add('grace'); // accepted
  assert.deepEqual(await revokeStale(owner, ID, room), [], 'still a copy member: nothing to do');
  room.members[0].role = 'online'; // the owner limits grace to live work in the room
  const [result] = await revokeStale(owner, ID, room);
  assert.equal(result.login, 'grace'); assert.equal(result.done, true); assert.deepEqual(room.removed, ['K-grace'], 'removed from the room as well'); assert.equal(repo.collaborators.has('grace'), false);
  assert.deepEqual(labels(await people(owner, ID)), [['ada — owner (you)', null]]);
});

test('a removal that fails on one side stays visibly incomplete and is finished by Retry, never silently dropped', async () => {
  const owner = fakeRepoHost(ID), repo = owner.repo; let room = roomOf([{ key: 'K-bob', role: 'copy' }]);
  await invite(owner, ID, 'bob', { member: 'K-bob', room }); repo.invitations.delete('bob'); repo.collaborators.add('bob');
  // GitHub fails: the room half still happens, the GitHub half shows as incomplete
  repo.faults.push({ op: 'remove_github' });
  await assert.rejects(remove(owner, ID, 'bob', room), /GitHub had a problem/); assert.deepEqual(room.removed, ['K-bob']);
  assert.deepEqual(labels(await people(owner, ID)), [['ada — owner (you)', null], ['bob — removal incomplete: still on GitHub, removed from the live room', 'retry_remove']]);
  assert.equal(repo.collaborators.has('bob'), true);
  const retried = await remove(owner, ID, 'bob', room); assert.equal(retried.done, true); assert.equal(repo.collaborators.has('bob'), false);
  // the room is not open on this computer: GitHub is done, the room half waits and is shown
  await invite(owner, ID, 'eve', { member: 'K-eve', room: roomOf([{ key: 'K-eve', role: 'copy' }]) });
  const half = await remove(owner, ID, 'eve', null); assert.equal(half.done, false);
  assert.deepEqual(labels(await people(owner, ID)).at(-1), ['eve — removal incomplete: removed from GitHub, still in the live room', 'retry_remove']);
  room = roomOf([{ key: 'K-eve', role: 'copy' }]); assert.equal((await remove(owner, ID, 'eve', room)).done, true); assert.deepEqual(room.removed, ['K-eve']);
  // the answer of a GitHub removal is lost: the journal says what happened, a retry converges
  await invite(owner, ID, 'zed'); repo.faults.push({ op: 'remove_lost' });
  await assert.rejects(remove(owner, ID, 'zed'), /unreachable/); assert.equal((await remove(owner, ID, 'zed')).done, true);
  assert.deepEqual(labels(await people(owner, ID)), [['ada — owner (you)', null]]);
});

test('nothing outside GitHub and the signed room list can promote anyone: forged rows, a claimed ownership and agents get no say', async () => {
  // the rule only trusts the owner GitHub names and the signed-in login; is_owner from anywhere else does not make a co-owner an owner
  const forged = run('github.people_plan', { owner: 'ada', me: 'grace', is_owner: true, collaborators: [{ login: 'grace', admin: true }, { login: '<script>' }, { nope: 1 }], invitations: null, access: { 'x y': { state: 'inviting' } }, members: null });
  assert.equal(forged.can_invite, false); assert.deepEqual(forged.rows.map(r => r.login), ['ada', 'grace']); assert.ok(forged.rows.every(r => r.action === null));
  // agents have no tool that reaches people, invitations or removals
  const { readFileSync } = await import('node:fs');
  const names = [...readFileSync('runtime/chrome-extension/native/src/agent/mcp.rs', 'utf8').matchAll(/(?:tool|suggest)\(\s*"([a-z_]+)"/g)].map(m => m[1]);
  assert.ok(names.length >= 5, `agent tools found: ${names}`);
  for (const name of names) assert.ok(!/invite|collaborator|people|accept|permission|member|owner/.test(name), name);
});
