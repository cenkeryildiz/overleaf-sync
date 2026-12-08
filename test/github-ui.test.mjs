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
    if (op === 'disconnect') { state.connected = false; state.login = null; return {}; }
  } };
}
const context = { project: () => 'abcdef0123456789abcdef01' };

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
  await buttons(account)[0].onclick(); assert.match(text(account), /Not connected/);
});
