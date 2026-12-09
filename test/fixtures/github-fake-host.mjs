// SPDX-License-Identifier: AGPL-3.0-only
// A stand-in for the native helper's GitHub operations (native/src/github/sync.rs): one bound project, one branch, whole-file storage.
// It checks the same things the helper checks (declared size and SHA-256 per file) so tests of the browser side see realistic failures.
// GH-06: every commit is kept (`versions`), a save that meets a newer head is kept on a conflict branch named by its digest (`branches`),
// a resolution must name the head it was built on and closes the conflicts it merges, and `adopt` makes GitHub's head this computer's base.
const hex = buffer => [...new Uint8Array(buffer)].map(b => b.toString(16).padStart(2, '0')).join('');
/** The fake's commit ids: 40 hex digits like Git's, readable in tests as commit(1), commit(2), ... */
export const commit = n => ('c' + n).padStart(40, '0');
// `repo` may be shared by several hosts (several computers, one GitHub repository). `repo.faults` is a queue of failures for the next calls:
// { op, kind, message, retryAfter, afterCommit }; afterCommit makes the commit land and then loses the answer (a crash or network loss after the remote update).
// op 'preserve' makes keeping a conflict on GitHub fail (the version then stays on that computer only).
const fail = f => Object.assign(Error(f.message ?? f.kind), { kind: f.kind, retryAfter: f.retryAfter });
const conflict = message => fail({ kind: 'conflict', message });
const CHANGED = 'This project changed on GitHub since this computer last saved it. Nothing was overwritten';
export function fakeRepoHost(project, { digest = null, saved = null, repo: shared = null } = {}) {
  const repo = shared ?? { files: null, commits: 0, foreign: false, staged: null, frames: [], failCommit: null, calls: [], faults: [] };
  repo.faults ??= []; repo.versions ??= new Map(); repo.branches ??= new Map(); repo.serial ??= 0;
  const state = { configured: true, connected: true, login: 'ada', projects: [{ project, name: 'thesis', state: 'bound', repository: 'ada/thesis', repository_id: 77, digest, saved, pending: false }] };
  const entry = state.projects[0]; let staged = null, pulled = null;
  const head = () => commit(repo.commits);
  const equal = (a, b) => !!a && !!b && a.size === b.size && [...b].every(([p, x]) => a.get(p)?.length === x.length && a.get(p).every((y, i) => y === x[i]));
  const digestOf = files => JSON.parse(new TextDecoder().decode(files.get('.latex-local/snapshot.json'))).digest;
  const land = (files, extra = {}) => { repo.files = files; repo.commits++; repo.versions.set(head(), { files, parents: [commit(repo.commits - 1)], ...extra }); return head(); };
  /** GH-06: keep `files` on a branch of its own, once per digest; never on the main branch. */
  const preserve = (files, wanted) => {
    const fault = repo.faults.find(f => f.op === 'preserve');
    if (fault) { repo.faults.splice(repo.faults.indexOf(fault), 1); throw conflict(`${CHANGED}. This computer's version is kept only here for now (${fault.message ?? 'GitHub could not be reached'}); it is offered to GitHub again on the next save`); }
    const name = 'latex-local-conflict/' + wanted.slice(0, 16), found = repo.branches.get(name);
    if (!found) {
      const id = ('e' + ++repo.serial).padStart(40, '0'); // hex, like Git's
      repo.versions.set(id, { files, parents: [entry.head ?? head()] });
      repo.branches.set(name, { branch: name, commit: id, digest: wanted, base: entry.head ?? null, head: head(), by: state.login, at: 1_800_000_000 + repo.serial, valid: true });
    } else if (!equal(repo.versions.get(found.commit).files, files)) throw conflict(`${CHANGED}. This computer's version is kept only here for now (a different version already has its name)`);
    throw conflict(`${CHANGED}: this computer's version is kept on GitHub as an unresolved conflict (branch ${name}) and here. Resolve it in Settings › GitHub, here or on another computer`);
  };
  return { repo, state, async github(op, args = {}) {
    repo.calls.push(op); repo.frames.push(JSON.stringify(args).length);
    const fault = repo.faults.find(f => f.op === op && !f.afterCommit); if (fault) { repo.faults.splice(repo.faults.indexOf(fault), 1); throw fail(fault); }
    switch (op) {
      case 'status': return structuredClone(state);
      case 'check': return { head: head(), changed: repo.foreign || (entry.head !== head() && (entry.head != null || !!repo.files)) };
      case 'push_abort': staged = repo.staged = null; return {};
      case 'push_begin': staged = repo.staged = { files: new Map(args.files.map(f => [f.path, { ...f, chunks: [] }])), expect: args.expect ?? null, merge: args.merge ?? [] }; return { ready: true };
      case 'push_chunk': { const f = staged.files.get(args.path); f.chunks.push(Uint8Array.from(atob(args.data), c => c.charCodeAt(0))); return { saved: true }; }
      case 'push_commit': {
        if (repo.failCommit) throw Error(repo.failCommit);
        const next = new Map(), { expect, merge } = staged;
        for (const [path, f] of staged.files) {
          const bytes = new Uint8Array(f.chunks.reduce((n, c) => n + c.length, 0)); let at = 0; for (const c of f.chunks) { bytes.set(c, at); at += c.length; }
          if (bytes.length !== f.size || hex(await crypto.subtle.digest('SHA-256', bytes)) !== f.sha256) throw Error('Incomplete or mismatched snapshot files; nothing was uploaded');
          next.set(path, bytes);
        }
        const wanted = digestOf(next), same = equal(repo.files, next);
        staged = repo.staged = null;
        if (expect) { // a resolution
          if (expect !== head()) throw conflict('The project changed on GitHub again while the conflict was being resolved. Nothing was overwritten; review it again');
          const open = [...repo.branches.values()];
          if (merge.some(m => !open.some(b => b.commit === m))) throw conflict('This conflict was already resolved on GitHub. Nothing was uploaded; look again');
          const id = land(next); repo.versions.get(id).parents.push(...merge);
          for (const b of open) if (merge.includes(b.commit)) repo.branches.delete(b.branch);
          Object.assign(entry, { head: id, digest: wanted, saved: 1_800_000_000 });
          return { pushed: true, commit: id, digest: wanted, files: next.size + 1, resolved: merge.length, closed: merge.length };
        }
        if (repo.foreign || (!same && repo.files && entry.head !== head())) preserve(next, wanted); // like the helper: another head and other content
        entry.digest = wanted; entry.saved = 1_800_000_000;
        if (!same) land(next);
        entry.head = head();
        const lost = repo.faults.find(f => f.op === 'push_commit' && f.afterCommit);
        if (lost) { repo.faults.splice(repo.faults.indexOf(lost), 1); throw fail(lost); }
        return same ? { pushed: false, unchanged: true, commit: entry.head, digest: wanted } : { pushed: true, commit: entry.head, digest: wanted, files: next.size + 1 };
      }
      case 'pull': {
        const at = args.commit ?? head(), files = args.commit ? repo.versions.get(args.commit)?.files : repo.files;
        if (args.commit && !repo.versions.has(args.commit)) throw Error('GitHub could not read the latest version');
        if (!files) throw Error('Nothing was saved to this repository yet');
        pulled = args.manifest_only ? new Map([['.latex-local/snapshot.json', files.get('.latex-local/snapshot.json')]]) : files;
        return { commit: at, digest: digestOf(files), files: [...pulled].map(([path, b]) => ({ path, size: b.length })), ignored: [], project };
      }
      case 'pull_read': {
        const b = (pulled ?? repo.files).get(args.path); if (!b) throw Error('Unknown snapshot file');
        const end = Math.min(args.offset + 270000, b.length);
        let text = ''; for (const c of b.subarray(args.offset, end)) text += String.fromCharCode(c);
        return { data: btoa(text), eof: end === b.length };
      }
      case 'pull_end': pulled = null; return { released: true };
      case 'conflicts': return { conflicts: [...repo.branches.values()].map(b => structuredClone(b)), truncated: false };
      case 'adopt': {
        if (args.commit && args.commit !== head()) throw conflict('The repository changed while it was being opened. Nothing was linked; open it again');
        if (args.commit) Object.assign(entry, { head: args.commit, digest: args.digest });
        return structuredClone(entry);
      }
      default: throw Error('Unknown GitHub operation');
    }
  } };
}
