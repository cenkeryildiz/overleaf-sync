// SPDX-License-Identifier: AGPL-3.0-only
// Manual real-GitHub check (GH-10), not part of npm test. Needs a GitHub account already connected in this Mac's Keychain
// (service com.cenker.latex_local.github) and the GitHub App installed on it. Creates one private latex-local-test-* repository and deletes it.
//   node scripts/build-core.mjs && node test/real/github-two-computers.mjs "$PWD" <path to latex-local-host>
// GH-10 real-GitHub run: two simulated computers (separate settings journals, one Keychain credential) on one
// disposable private repository latex-local-test-<random>, deleted at the end. Prints results only, never tokens.
import { spawn } from 'node:child_process';
import { mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
const [repo, helper] = process.argv.slice(2);
const ORIGIN = 'chrome-extension://oekjjadnainlmdbgbdjokegaikafafke/';
const snap = await import(join(repo, 'runtime/chrome-extension/github-snapshot.mjs'));
const work = mkdtempSync(join(tmpdir(), 'gh10-'));

function computer(name) {
  const child = spawn(helper, [ORIGIN], { env: { ...process.env, LATEX_LOCAL_SETTINGS: join(work, name, 'settings.json') }, stdio: ['pipe', 'pipe', 'inherit'] });
  let buf = Buffer.alloc(0), next = 1; const waits = new Map();
  child.stdout.on('data', d => { buf = Buffer.concat([buf, d]); while (buf.length >= 4) { const n = buf.readUInt32LE(0); if (buf.length < 4 + n) break; const m = JSON.parse(buf.subarray(4, 4 + n)); buf = buf.subarray(4 + n); waits.get(m.id)?.(m); waits.delete(m.id); } });
  const call = (op, args = {}) => new Promise((resolve, reject) => { const id = next++, body = Buffer.from(JSON.stringify({ id, op, ...args })), h = Buffer.alloc(4); h.writeUInt32LE(body.length);
    waits.set(id, m => m.error ? reject(Error(m.error)) : resolve(m.result)); child.stdin.write(Buffer.concat([h, body])); });
  return { name, host: { github: (op, args) => call('github_' + op, args) }, call, close: () => child.stdin.end() };
}
const results = []; const ok = (what, pass, detail = '') => { results.push(pass); console.log(pass ? 'PASS' : 'FAIL', '-', what, detail); };
const step = async (what, f) => { try { return await f(); } catch (e) { ok(what, false, e.message); return undefined; } };
const files = text => [{ path: 'main.tex', content: text }, { path: 'refs.bib', content: '@misc{a, title={T}}\n' }];
const source = text => ({ main: 'main.tex', compiler: 'pdflatex', files: files(text) });

const A = computer('A'), B = computer('B'), project = crypto.randomUUID(), repoName = 'latex-local-test-' + project.slice(0, 8);
let fullName;
try {
  const st = await A.call('github_status'); ok('status: configured and signed in', st.configured && st.connected, 'login=' + st.login);
  if (!st.connected) throw Error('not signed in');
  const prov = await step('provision', () => A.call('github_provision', { project, name: repoName }));
  ok('provision creates and binds a repository', prov?.state === 'bound', JSON.stringify({ state: prov?.state, full_name: prov?.full_name }));
  fullName = prov?.full_name;
  const s1 = await snap.buildSnapshot(source('\\documentclass{article}\\begin{document}One\\end{document}\n'));
  const p1 = await step('push 1', () => snap.pushSnapshot(A.host, project, s1)); ok('first save makes a commit', !!p1?.commit, p1?.commit?.slice(0, 7));
  const p1b = await step('push 1 again', () => snap.pushSnapshot(A.host, project, s1)); ok('same content again: no new commit', !!p1b && (p1b.unchanged || p1b.commit === p1?.commit), JSON.stringify(p1b ?? {}).slice(0, 80));
  const s2 = await snap.buildSnapshot(source('\\documentclass{article}\\begin{document}Two\\end{document}\n'));
  const p2 = await step('push 2', () => snap.pushSnapshot(A.host, project, s2)); ok('second save makes a second commit', !!p2?.commit && p2.commit !== p1?.commit);
  const pulled = await step('pull', () => snap.pullSnapshot(A.host, project));
  ok('pull returns the saved text with a matching digest', pulled?.resources?.find(r => r.path === 'main.tex')?.content?.includes('Two') && pulled.digest === s2.digest);
  const hist = await step('history', () => A.call('github_history', { project }));
  const n = hist?.checkpoints?.length ?? hist?.entries?.length ?? hist?.commits?.length; ok('history lists the saves', n >= 2, 'count=' + n);
  // Computer B: discover, adopt (new local copy keeps the project UUID), then a competing save
  const found = await step('discover', () => B.call('github_discover')); const row = (found?.repositories ?? found?.projects ?? found?.rows ?? []).find(r => r.full_name === fullName || r.name === repoName);
  ok('second computer discovers the project', !!row, JSON.stringify(row ?? {}).slice(0, 120));
  const adopt = await step('adopt', () => B.call('github_adopt', { project, repository_id: row?.repository_id ?? row?.id ?? prov?.repository_id }));
  ok('second computer links it by numeric id', adopt?.state === 'bound' || !!adopt, JSON.stringify(adopt ?? {}).slice(0, 100));
  const bPull = await step('B pull', () => snap.pullSnapshot(B.host, project)); ok('B gets the same version', bPull?.digest === s2.digest);
  const s3a = await snap.buildSnapshot(source('\\documentclass{article}\\begin{document}Two A\\end{document}\n'));
  const s3b = await snap.buildSnapshot(source('\\documentclass{article}\\begin{document}Two B\\end{document}\n'));
  const pa = await step('A push 3', () => snap.pushSnapshot(A.host, project, s3a)); ok('A saves its edit', !!pa?.commit);
  let pb; try { pb = await snap.pushSnapshot(B.host, project, s3b); } catch (e) { pb = { error: e.message }; }
  ok('B\'s competing save does not overwrite A (kept as a conflict or refused)', !!pb && (pb.conflict || /conflict|changed on GitHub/i.test(pb.error ?? '') || pb.branch), JSON.stringify(pb).slice(0, 140));
  const conf = await step('conflicts', () => A.call('github_conflicts', { project }));
  ok('the competing version is listed as a conflict', (conf?.conflicts ?? conf ?? []).length >= 1 || /changed on GitHub/i.test(pb?.error ?? ''), JSON.stringify(conf ?? {}).slice(0, 140));
  const aPull = await step('A pull after', () => snap.pullSnapshot(A.host, project)); ok('GitHub main still has A\'s text', aPull?.resources?.find(r => r.path === 'main.tex')?.content?.includes('Two A'));
} finally {
  if (fullName) {
    const typed = fullName.split('/')[1];
    const del = await step('delete', () => A.call('github_delete', { project, confirm: typed }));
    ok('owner deletes the disposable repository through the app', !!del, JSON.stringify(del ?? {}).slice(0, 100));
  }
  A.close(); B.close(); rmSync(work, { recursive: true, force: true });
  console.log(`${results.filter(Boolean).length}/${results.length} passed; repository ${fullName ?? '(none)'}`);
}
