// SPDX-License-Identifier: AGPL-3.0-only
// GH-01: Settings › GitHub rows against a fake helper (the helper itself is tested in native/src/github.rs).
import test from 'node:test';
import assert from 'node:assert/strict';

class Node {
  constructor(tag) { this.tag = tag; this.children = []; this.className = ''; this.textContent = ''; }
  append(...nodes) { this.children.push(...nodes); }
  replaceChildren(...nodes) { this.children = nodes; }
  querySelector(selector) { for (const c of this.children) { if (c.className?.split(' ').includes(selector.slice(1))) return c; const hit = c.querySelector?.(selector); if (hit) return hit; } return null; }
  find(tag) { return [this, ...this.children.flatMap(c => c.find?.(tag) ?? [])].filter(n => n.tag === tag); }
}
globalThis.document = { createElement: tag => new Node(tag) };
const opened = []; globalThis.open = (...a) => opened.push(a);
const { githubRows } = await import('../runtime/chrome-extension/github-ui.mjs');
const { fakeRepoHost } = await import('./fixtures/github-fake-host.mjs');

const text = row => row.querySelector('.ide-setting-description').textContent;
const buttons = row => row.find('button');
function fakeHost(state) {
  const calls = [];
  return { calls, github: async (op, args) => {
    calls.push([op, args]);
    if (op === 'status') return structuredClone(state);
    if (op === 'connect') return { user_code: 'ABCD-1234', verification_uri: 'https://github.com/login/device', interval: 0 };
    if (op === 'poll') { if (calls.filter(c => c[0] === 'poll').length < 2) return { pending: true, interval: 0 }; state.connected = true; state.login = 'ada'; return { connected: true, login: 'ada' }; }
    if (op === 'provision') { if (args.name === 'taken') throw Error('A repository named taken already exists'); state.projects = [{ project: args.project, name: args.name, state: 'bound', repository: `ada/${args.name}` }]; return {}; }
    if (op === 'check') return { changed: false };
    if (op === 'disconnect') { state.connected = false; state.login = null; return {}; }
  } };
}
const context = { project: () => 'abcdef0123456789abcdef01', snapshot: async () => ({ main: 'main.tex', compiler: 'pdflatex', folders: [], files: [{ path: 'main.tex', content: 'x' }], history: null, pdf: null }) };

test('an unconfigured or missing helper shows one honest row and offers nothing', async () => {
  const [row, ...rest] = await githubRows(context, fakeHost({ configured: false }));
  assert.equal(rest.length, 0); assert.match(text(row), /Not set up/); assert.equal(buttons(row).length, 0);
  const lost = await githubRows(context, { github: async () => { throw Object.assign(Error('gone'), { lost: true }); } });
  assert.match(text(lost[0]), /helper/);
});

test('connect, enter the code, then create the private repository; a refusal keeps the form and says why', async () => {
  const host = fakeHost({ configured: true, connected: false, login: null, projects: [] });
  const [account, project] = await githubRows(context, host);
  assert.match(text(project), /private repository.*third-party/s);
  assert.equal(buttons(project)[0].disabled, true, 'nothing to create before signing in');
  await buttons(account)[0].onclick();
  assert.deepEqual(opened.at(-1), ['https://github.com/login/device', '_blank', 'noopener']);
  assert.match(text(account), /Connected as ada/);
  const [input] = project.find('input'), create = buttons(project)[0];
  input.value = 'taken'; await create.onclick();
  assert.match(text(project), /already exists/); assert.equal(create.disabled, false);
  input.value = ' thesis '; await buttons(project)[0].onclick();
  assert.deepEqual(host.calls.filter(c => c[0] === 'provision').at(-1)[1], { project: context.project(), name: 'thesis' });
  assert.match(text(project), /ada\/thesis/); assert.equal(project.find('a')[0].href, 'https://github.com/ada/thesis');
  assert.ok(host.calls.every(([, args]) => !JSON.stringify(args ?? {}).match(/token/i)));
  assert.deepEqual(buttons(account).map(b => b.textContent), ['Change account', 'Disconnect']);
  await buttons(account)[1].onclick(); assert.match(text(account), /Not connected/);
});

// GH-02: Save to GitHub and Open from GitHub for a linked project, with the status line naming each state.
const ID = 'abcdef0123456789abcdef01';
const linked = (edit = { text: 'one\n' }, extra = {}) => {
  const host = fakeRepoHost(ID), copies = [];
  const context = { project: () => ID, shared: () => !!extra.shared, snapshot: async () => ({ main: 'main.tex', compiler: 'pdflatex', folders: [], files: [{ path: 'main.tex', content: edit.text }, { path: 'a.bin', data: 'AAEC' }], history: '{"entries":[],"authorship":[]}', pdf: null }),
    copy: async (name, pulled) => { copies.push([name, pulled]); return { id: 'new1', history: true, pdf: false }; } };
  return { host, context, copies };
};
const shown = async (context, host) => { const rows = await githubRows(context, host); return { rows, save: rows[2], line: () => text(rows[2]) }; };

test('a project that is not linked offers no saving; a linked one says it is not saved yet', async () => {
  const unlinked = await githubRows({ ...linked().context, project: () => 'ffffffffffffffffffffffff' }, linked().host); assert.equal(unlinked[2].hidden, true);
  const { host, context } = linked(); const { save, line } = await shown(context, host);
  assert.equal(save.hidden, false); assert.equal(line(), 'Not saved to GitHub yet.'); assert.deepEqual(buttons(save).map(b => b.textContent), ['Save to GitHub now', 'Open from GitHub']);
});

test('saving verifies and reports; an unchanged save says so; the status then follows the project and GitHub', async () => {
  const edit = { text: 'one\n' }, { host, context } = linked(edit); let { save, line } = await shown(context, host);
  await buttons(save)[0].onclick(); assert.match(line(), /Saved to GitHub \(\d+ files\), and read back to check\./); assert.equal(host.repo.commits, 1);
  await buttons(save)[0].onclick(); assert.match(line(), /Nothing changed/); assert.equal(host.repo.commits, 1);
  ({ save, line } = await shown(context, host)); assert.match(line(), /^Synchronized with GitHub\. Last saved/);
  edit.text = 'two\n'; ({ save, line } = await shown(context, host)); assert.match(line(), /^Changed here since the last save/);
  host.repo.foreign = true; ({ save, line } = await shown(context, host)); assert.match(line(), /Changed on GitHub.*both versions are kept on GitHub and nothing is overwritten/);
  await buttons(save)[0].onclick(); assert.match(line(), /^Failed: This project changed on GitHub.*This project here is unchanged\./); assert.equal(host.repo.commits, 1);
});

test('a failed or interrupted save names the reason and leaves the project alone; saving can be retried', async () => {
  const { host, context } = linked(); const { save, line } = await shown(context, host);
  host.repo.failCommit = 'GitHub is unreachable from this network. The upload may or may not have finished; save again to check';
  await buttons(save)[0].onclick(); assert.match(line(), /^Failed: GitHub is unreachable.*save again to check\. This project here is unchanged\.$/);
  host.repo.failCommit = null; await buttons(save)[0].onclick(); assert.match(line(), /Saved to GitHub/);
  const incomplete = linked(); incomplete.context.snapshot = async () => ({ main: 'main.tex', compiler: 'pdflatex', folders: [], files: [{ path: 'main.tex', content: 'x' }], history: null, pdf: null });
  const again = await shown(incomplete.context, incomplete.host); await buttons(again.save)[0].onclick(); assert.match(again.line(), /Not a complete copy: left out edit history/);
  const bad = linked(); bad.context.snapshot = async () => ({ main: 'main.tex', compiler: 'pdflatex', folders: [], files: [{ path: '.latex-local/snapshot.json', content: 'x' }, { path: 'main.tex', content: 'x' }], history: null, pdf: null });
  const refused = await shown(bad.context, bad.host); assert.match(refused.line(), /could not be read for saving.*keeps for its own GitHub files/);
  await buttons(refused.save)[0].onclick(); assert.match(refused.line(), /^Failed: .*keeps for its own GitHub files/); assert.equal(bad.host.repo.commits, 0);
});

test('Open from GitHub makes a new copy and never touches the open project; a shared session cannot save', async () => {
  const { host, context, copies } = linked(); const { save, line } = await shown(context, host);
  await buttons(save)[0].onclick(); await buttons(save)[1].onclick();
  assert.equal(copies.length, 1); assert.equal(copies[0][0], 'thesis (from GitHub)'); assert.equal(copies[0][1].main, 'main.tex'); assert.equal(copies[0][1].resources.find(r => r.path === 'a.bin').data, 'AAEC');
  assert.match(line(), /Opened a new copy.*This project is unchanged\./); assert.equal(save.find('a')[0].href, '/recovery/native-workspace.html#new1');
  const shared = linked(undefined, { shared: true }); const rows = await shown(shared.context, shared.host);
  assert.match(rows.line(), /Not available in a shared session/); assert.ok(buttons(rows.save).every(b => b.disabled));
  assert.ok(host.repo.calls.every(op => op !== 'connect'), 'no tokens or credentials cross this boundary'); assert.ok(shared.host.repo.calls.every(op => !op.startsWith('push')));
});

// GH-03: with the background saver present, the choice is one list stored with the project and Save now goes through the saver's queue.
test('automatic saving: one plain list of choices, Save now uses the saver, and a computer that is not the saving one cannot save', async () => {
  const { githubSync } = await import('../runtime/chrome-extension/github-sync.mjs');
  const data = new Map(), store = { getMeta: async (p, k) => data.get(p + k) ?? null, setMeta: async (p, k, v) => { data.set(p + k, structuredClone(v)); return true; } };
  let room = null; const { host, context } = linked();
  const sync = await githubSync({ host, project: ID, store, snapshot: context.snapshot, room: () => room, timers: { set: () => 0, clear: () => {} } }).start();
  Object.assign(context, { sync, host });
  const rows = await githubRows(context, host), auto = rows[4], select = auto.find('select')[0];
  assert.equal(auto.hidden, false); assert.deepEqual(select.children.map(o => o.textContent), ['Every few minutes', 'After every compile', 'Only when I press Save']); assert.equal(select.value, 'auto');
  const minutes = auto.find('input')[0], tick = () => new Promise(r => setTimeout(r, 5)); assert.equal(Number(minutes.value), 5); assert.equal(minutes.hidden, false);
  minutes.value = '2'; await minutes.onchange(); await tick(); assert.deepEqual([sync.queue.mode, sync.queue.minutes], ['auto', 2], 'any whole number of minutes');
  minutes.value = '0.5'; await minutes.onchange(); await tick(); assert.equal(sync.queue.minutes, 2, 'under a minute is refused'); assert.match(text(auto), /from 1 to 1440/);
  select.value = 'compile'; await select.onchange(); await tick(); assert.equal(sync.queue.mode, 'compile');
  sync.touch(); await tick(); await sync.compiled(); assert.ok(sync.queue.due > 0, 'an unsaved project is saved after the compile');
  select.value = 'manual'; await select.onchange(); await tick(); assert.deepEqual([sync.queue.mode, sync.queue.minutes], ['manual', 2]); assert.equal(data.get(ID + 'github').mode, 'manual');
  const { save, line } = await shown(context, host);
  await buttons(save)[0].onclick(); assert.match(line(), /Saved to GitHub \(\d+ files\), and read back to check\./); assert.equal(host.repo.commits, 1); assert.equal(sync.state().state, 'idle');
  room = { me: 'b', coordinator: 'a', roles: { a: 'copy', b: 'copy' }, succession: ['b'] }; sync.roomChanged();
  const held = await shown(context, host); assert.match(held.line(), /Another computer in this session saves/); assert.ok(buttons(held.save).every(b => b.disabled === true || b.textContent !== 'Save to GitHub now'));
});

// GH-06 (approved design): the conflict row names an unresolved conflict, lists what resolving changes, and applies only on confirmation.
test('an unresolved conflict is named, reviewed without changing anything, then applied and saved on confirmation', async () => {
  const { githubSync } = await import('../runtime/chrome-extension/github-sync.mjs');
  const { buildSnapshot, pushSnapshot } = await import('../runtime/chrome-extension/github-snapshot.mjs');
  const data = new Map(), store = { getMeta: async (p, k) => data.get(p + k) ?? null, setMeta: async (p, k, v) => { data.set(p + k, structuredClone(v)); return true; } };
  const files = new Map([['main.tex', 'base\n']]), applied = [];
  const snapshot = async () => ({ main: 'main.tex', compiler: 'pdflatex', folders: [], files: [...files].map(([path, content]) => ({ path, content })), history: null, pdf: null });
  const applyIncoming = async ops => { applied.push(...ops); for (const op of ops) files.set(op.path, op.kind === 'text' ? op.text : new TextDecoder().decode(op.bytes)); };
  const host = fakeRepoHost(ID), sync = await githubSync({ host, project: ID, store, snapshot, apply: applyIncoming, timers: { set: () => 0, clear: () => {} } }).start();
  const context = { project: () => ID, shared: () => false, snapshot, sync, host, applyIncoming };
  await sync.saveNow();
  const other = fakeRepoHost(ID, { repo: host.repo }); await other.github('adopt', { commit: host.state.projects[0].head, digest: host.state.projects[0].digest });
  await pushSnapshot(other, ID, await buildSnapshot({ ...(await snapshot()), files: [{ path: 'main.tex', content: 'theirs\n' }, { path: 'new.tex', content: 'n\n' }] }));
  files.set('main.tex', 'mine\n'); sync.touch(); const kept = await sync.saveNow(); assert.equal(kept.kind, 'conflict');
  let rows = await githubRows(context, host), row = rows[3];
  assert.equal(row.hidden, false); assert.match(text(row), /Another version was saved .* by ada while this one was being edited\. Both versions are kept on GitHub\./);
  await buttons(row).find(b => b.textContent === 'Review conflict').onclick();
  assert.match(text(row), /From GitHub: new\.tex\nKept as both versions: main\.tex \(the other one as main \(from GitHub\)\.tex\)/); assert.equal(applied.length, 0, 'reviewing applies nothing');
  assert.deepEqual(buttons(row).map(b => b.textContent), ['Apply and save', 'Not now']);
  await buttons(row)[0].onclick();
  assert.deepEqual(Object.fromEntries(files), { 'main.tex': 'mine\n', 'main (from GitHub).tex': 'theirs\n', 'new.tex': 'n\n' });
  rows = await githubRows(context, host); assert.equal(rows[3].hidden, true, 'resolved: the row is gone'); assert.equal(host.repo.branches.size, 0);
});

// GH-05 (approved design): People with access.
test('people with access: the owner invites and removes; a co-owner sees the list and the reason; an invitation is accepted from the row', async () => {
  const { host, context } = linked(); const repo = host.repo;
  let rows = await githubRows(context, host), row = rows[5];
  assert.equal(row.hidden, false); assert.match(text(row), /^ada — owner \(you\)\nCo-owners can save and open/);
  row.find('input')[0].value = 'grace'; await buttons(row).find(b => b.textContent === 'Invite as co-owner').onclick();
  assert.match(text(row), /grace — co-owner, invitation not accepted[\s\S]*Invitation sent to grace/); assert.ok(repo.invitations.has('grace'));
  const theirs = fakeRepoHost(ID, { repo, login: 'grace' }), mine = await githubRows(context, theirs), invited = mine[5];
  assert.match(text(invited), /Only ada, who owns the repository[\s\S]*ada invited you to ada\/thesis/); assert.equal(invited.find('input').length, 0);
  await buttons(invited).find(b => b.textContent === 'Accept ada/thesis').onclick(); assert.ok(repo.collaborators.has('grace'));
  rows = await githubRows(context, host); row = rows[5];
  await buttons(row).find(b => b.textContent === 'Remove grace').onclick(); assert.match(text(row), /grace no longer has access/); assert.equal(repo.collaborators.has('grace'), false);
});
