// SPDX-License-Identifier: AGPL-3.0-only
// A stand-in for the native helper's GitHub operations (native/src/github/sync.rs): one bound project, one branch, whole-file storage.
// It checks the same things the helper checks (declared size and SHA-256 per file) so tests of the browser side see realistic failures.
const hex = buffer => [...new Uint8Array(buffer)].map(b => b.toString(16).padStart(2, '0')).join('');
// `repo` may be shared by several hosts (several computers, one GitHub repository). `repo.faults` is a queue of failures for the next calls:
// { op, kind, message, retryAfter, afterCommit }; afterCommit makes the commit land and then loses the answer (a crash or network loss after the remote update).
const fail = f => Object.assign(Error(f.message ?? f.kind), { kind: f.kind, retryAfter: f.retryAfter });
export function fakeRepoHost(project, { digest = null, saved = null, repo: shared = null } = {}) {
  const repo = shared ?? { files: null, commits: 0, foreign: false, staged: null, frames: [], failCommit: null, calls: [], faults: [] };
  repo.faults ??= [];
  const state = { configured: true, connected: true, login: 'ada', projects: [{ project, name: 'thesis', state: 'bound', repository: 'ada/thesis', digest, saved, pending: false }] };
  const entry = state.projects[0];
  return { repo, state, async github(op, args = {}) {
    repo.calls.push(op); repo.frames.push(JSON.stringify(args).length);
    const fault = repo.faults.find(f => f.op === op && !f.afterCommit); if (fault) { repo.faults.splice(repo.faults.indexOf(fault), 1); throw fail(fault); }
    switch (op) {
      case 'status': return structuredClone(state);
      case 'check': return { head: 'c' + repo.commits, changed: repo.foreign };
      case 'push_abort': repo.staged = null; return {};
      case 'push_begin': repo.staged = new Map(args.files.map(f => [f.path, { ...f, chunks: [] }])); return { ready: true };
      case 'push_chunk': { const f = repo.staged.get(args.path); f.chunks.push(Uint8Array.from(atob(args.data), c => c.charCodeAt(0))); return { saved: true }; }
      case 'push_commit': {
        if (repo.failCommit) throw Error(repo.failCommit);
        if (repo.foreign) throw fail({ kind: 'conflict', message: 'This project changed on GitHub since this computer last saved it. Nothing was uploaded.' });
        const next = new Map();
        for (const [path, f] of repo.staged) {
          const bytes = new Uint8Array(f.chunks.reduce((n, c) => n + c.length, 0)); let at = 0; for (const c of f.chunks) { bytes.set(c, at); at += c.length; }
          if (bytes.length !== f.size || hex(await crypto.subtle.digest('SHA-256', bytes)) !== f.sha256) throw Error('Incomplete or mismatched snapshot files; nothing was uploaded');
          next.set(path, bytes);
        }
        const wanted = JSON.parse(new TextDecoder().decode(next.get('.latex-local/snapshot.json'))).digest;
        const same = repo.files && repo.files.size === next.size && [...next].every(([p, b]) => repo.files.get(p)?.length === b.length && repo.files.get(p).every((x, i) => x === b[i]));
        repo.staged = null;
        if (!same && repo.files && entry.head !== 'c' + repo.commits) throw fail({ kind: 'conflict', message: 'This project changed on GitHub since this computer last saved it. Nothing was uploaded.' }); // like the helper: another head and other content
        entry.digest = wanted; entry.saved = 1_800_000_000;
        if (!same) { repo.files = next; repo.commits++; }
        entry.head = 'c' + repo.commits;
        const lost = repo.faults.find(f => f.op === 'push_commit' && f.afterCommit);
        if (lost) { repo.faults.splice(repo.faults.indexOf(lost), 1); throw fail(lost); }
        return same ? { pushed: false, unchanged: true, commit: entry.head, digest: wanted } : { pushed: true, commit: entry.head, digest: wanted, files: next.size + 1 };
      }
      case 'pull': {
        if (!repo.files) throw Error('Nothing was saved to this repository yet');
        return { commit: 'c' + repo.commits, digest: null, files: [...repo.files].map(([path, b]) => ({ path, size: b.length })), ignored: [] };
      }
      case 'pull_read': {
        const b = repo.files.get(args.path); if (!b) throw Error('Unknown snapshot file');
        const end = Math.min(args.offset + 270000, b.length);
        let text = ''; for (const c of b.subarray(args.offset, end)) text += String.fromCharCode(c);
        return { data: btoa(text), eof: end === b.length };
      }
      case 'pull_end': return { released: true };
      default: throw Error('Unknown GitHub operation');
    }
  } };
}
