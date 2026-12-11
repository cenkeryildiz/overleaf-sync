// SPDX-License-Identifier: AGPL-3.0-only
// A stand-in for the native helper's GitHub operations (native/src/github/sync.rs): one bound project, one branch, whole-file storage.
// It checks the same things the helper checks (declared size and SHA-256 per file) so tests of the browser side see realistic failures.
// GH-06: every commit is kept (`versions`), a save that meets a newer head is kept on a conflict branch named by its digest (`branches`),
// a resolution must name the head it was built on and closes the conflicts it merges, and `adopt` makes GitHub's head this computer's base.
// GH-07/GH-08 (native/src/github/history.rs, remove.rs): `history` lists the commits reachable from the head, `pull` takes `only` (project files, never the saved history, PDF or review log),
// `removal`/`unlink`/`delete`/`resume`/`transfer` follow the helper's journal ("deleting" until GitHub confirms, a save generation that refuses a save staged earlier, a
// 404 never proving a deletion). Fault ops `delete_net` (the request is lost: stays "deleting"; `afterDelete` makes it land first) and `transfer_net`. `repo.deleted` makes every
// repository call fail like GitHub's 404. `unbound: true` starts a computer that has not opened the repository yet (discover/adopt link it).
const hex = buffer => [...new Uint8Array(buffer)].map(b => b.toString(16).padStart(2, '0')).join('');
/** The fake's commit ids: 40 hex digits like Git's, readable in tests as commit(1), commit(2), ... */
export const commit = n => ('c' + n).padStart(40, '0');
// `repo` may be shared by several hosts (several computers, one GitHub repository). `repo.faults` is a queue of failures for the next calls:
// { op, kind, message, retryAfter, afterCommit }; afterCommit makes the commit land and then loses the answer (a crash or network loss after the remote update).
// op 'preserve' makes keeping a conflict on GitHub fail (the version then stays on that computer only).
const fail = f => Object.assign(Error(f.message ?? f.kind), { kind: f.kind, retryAfter: f.retryAfter });
const conflict = message => fail({ kind: 'conflict', message });
const CHANGED = 'This project changed on GitHub since this computer last saved it. Nothing was overwritten';
// GH-05: `repo.owner` owns the repository; `login` is who this computer is signed in as; collaborators/invitations are the repository's,
// `access` (on the status entry) is this computer's removal journal. Fault ops 'remove_github' and 'remove_lost' fail or lose a removal.
export function fakeRepoHost(project, { digest = null, saved = null, repo: shared = null, login = 'ada', unbound = false } = {}) {
  const repo = shared ?? { files: null, commits: 0, foreign: false, staged: null, frames: [], failCommit: null, calls: [], faults: [] };
  repo.faults ??= []; repo.owner ??= 'ada'; repo.collaborators ??= new Set(); repo.invitations ??= new Map(); repo.serial ??= 0; repo.versions ??= new Map(); repo.branches ??= new Map(); repo.serial ??= 0;
  const state = { configured: true, connected: true, login, projects: [{ project, name: 'thesis', state: 'bound', repository: 'ada/thesis', repository_id: 77, digest, saved, pending: false }] };
  const entry = state.projects[0]; entry.generation = 0; if (unbound) state.projects = []; let staged = null, pulled = null, listed = []; const journal = {};
  const isLinked = () => state.projects.includes(entry);
  const take = op => { const f = repo.faults.find(x => x.op === op); if (f) repo.faults.splice(repo.faults.indexOf(f), 1); return f; };
  const ownerOnly = (what = 'add co-owners') => { if (state.login !== repo.owner) throw fail({ kind: 'permission', message: `Only ${repo.owner}, who owns the repository, can ${what}` }); };
  const head = () => commit(repo.commits);
  const equal = (a, b) => !!a && !!b && a.size === b.size && [...b].every(([p, x]) => a.get(p)?.length === x.length && a.get(p).every((y, i) => y === x[i]));
  const digestOf = files => JSON.parse(new TextDecoder().decode(files.get('.latex-local/snapshot.json'))).digest;
  const land = (files, extra = {}) => { repo.files = files; repo.commits++; repo.versions.set(head(), { files, parents: [commit(repo.commits - 1)], by: state.login, ...extra }); return head(); };
  const gone = () => { if (repo.deleted || (state.login !== repo.owner && !repo.collaborators.has(state.login))) throw fail({ kind: 'permission', message: 'GitHub cannot find or open this repository (404). Nothing local was changed' }); };
  const need = (...states) => { if (!isLinked() || !states.includes(entry.state)) throw Error('This project is not linked to a GitHub repository'); };
  const reachable = () => { const seen = new Set(), todo = [head()]; while (todo.length) { const c = todo.pop(); if (seen.has(c) || !repo.versions.has(c)) continue; seen.add(c); todo.push(...repo.versions.get(c).parents); } return [...repo.versions.keys()].filter(c => seen.has(c)).reverse(); };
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
      case 'check': gone(); return { head: head(), changed: repo.foreign || (entry.head !== head() && (entry.head != null || !!repo.files)) };
      case 'push_abort': staged = repo.staged = null; return {};
      case 'push_begin': gone(); staged = repo.staged = { generation: entry.generation, files: new Map(args.files.map(f => [f.path, { ...f, chunks: [] }])), expect: args.expect ?? null, merge: args.merge ?? [] }; return { ready: true };
      case 'push_chunk': { const f = staged.files.get(args.path); f.chunks.push(Uint8Array.from(atob(args.data), c => c.charCodeAt(0))); return { saved: true }; }
      case 'push_commit': {
        gone(); if (!staged) throw Error('No staged snapshot'); if (staged.generation !== entry.generation) { staged = repo.staged = null; throw fail({ kind: 'permission', message: 'This project was disconnected from GitHub or deleted there while it was being saved. Nothing was published' }); }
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
        gone(); if (!args.repository_id) need('bound');
        const at = args.commit ?? head(), files = args.commit ? repo.versions.get(args.commit)?.files : repo.files;
        if (args.commit && !repo.versions.has(args.commit)) throw Error('GitHub could not read the latest version');
        if (!files) throw Error('Nothing was saved to this repository yet');
        const own = [...files.keys()].filter(p => !p.startsWith('.latex-local/'));
        if (args.only) { const miss = args.only.find(p => !own.includes(p)); if (miss) throw Error(`${miss} is not in that version`); if (args.max_bytes && args.only.some(p => files.get(p).length > args.max_bytes)) throw Error('That file is too large to read here'); }
        pulled = args.manifest_only ? new Map([['.latex-local/snapshot.json', files.get('.latex-local/snapshot.json')]]) : args.only ? new Map([['.latex-local/snapshot.json', files.get('.latex-local/snapshot.json')], ...args.only.map(p => [p, files.get(p)])]) : files;
        return { commit: at, digest: digestOf(files), files: [...pulled].map(([path, b]) => ({ path, size: b.length })), ignored: [], project };
      }
      case 'pull_read': {
        const b = (pulled ?? repo.files).get(args.path); if (!b) throw Error('Unknown snapshot file');
        const end = Math.min(args.offset + 270000, b.length);
        let text = ''; for (const c of b.subarray(args.offset, end)) text += String.fromCharCode(c);
        return { data: btoa(text), eof: end === b.length };
      }
      case 'pull_end': pulled = null; return { released: true };
      case 'people': return { owner: repo.owner, me: state.login, is_owner: state.login === repo.owner, collaborators: [repo.owner, ...repo.collaborators].map(l => ({ login: l, push: true, admin: l === repo.owner })),
        invitations: state.login === repo.owner ? [...repo.invitations].map(([l, id]) => ({ id, login: l })) : null, access: structuredClone(journal) };
      case 'invite': {
        ownerOnly(); if (!/^[A-Za-z0-9-]{1,39}$/.test(args.login) || args.login === repo.owner) throw Error('Invalid login');
        journal[args.login] = { state: 'inviting', member: args.member ?? null };
        if (repo.collaborators.has(args.login)) journal[args.login].state = 'collaborator';
        else { if (!repo.invitations.has(args.login)) repo.invitations.set(args.login, ++repo.serial); journal[args.login].state = 'invited'; }
        return structuredClone(journal[args.login]);
      }
      case 'remove': {
        ownerOnly(); const before = journal[args.login];
        const e = journal[args.login] = { state: 'removing', github: 'pending', p2p: before?.member ? (before.p2p === 'done' ? 'done' : 'pending') : 'none', member: before?.member ?? null };
        if (take('remove_github')) { e.github = 'failed'; throw fail({ kind: 'transient', message: 'GitHub had a problem (502). It tries again later' }); }
        repo.collaborators.delete(args.login); repo.invitations.delete(args.login); e.github = 'done';
        if (take('remove_lost')) throw fail({ kind: 'transient', message: 'GitHub is unreachable from this network' }); // removed on GitHub, answer lost
        if (e.p2p !== 'pending') { delete journal[args.login]; return { removed: true, login: args.login }; }
        return structuredClone(e);
      }
      case 'access_mark': {
        const e = journal[args.login]; if (e?.state !== 'removing') throw Error('No removal in progress for this person');
        e.p2p = 'done'; if (e.github === 'done') { delete journal[args.login]; return { removed: true, login: args.login }; } return structuredClone(e);
      }
      case 'invitations': listed = repo.invitations.has(state.login) ? [{ id: repo.invitations.get(state.login), full_name: 'ada/thesis', inviter: repo.owner }] : []; return { invitations: structuredClone(listed) };
      case 'accept': {
        if (!listed.some(i => i.id === args.id)) throw Error('Unknown invitation; list invitations again');
        repo.invitations.delete(state.login); repo.collaborators.add(state.login); return { accepted: true, full_name: 'ada/thesis' };
      }
      case 'conflicts': return { conflicts: [...repo.branches.values()].map(b => structuredClone(b)), truncated: false };
      case 'adopt': {
        if (args.commit && args.commit !== head()) throw conflict('The repository changed while it was being opened. Nothing was linked; open it again');
        gone(); if (!isLinked()) { state.projects.push(entry); entry.state = 'bound'; }
        if (args.commit) Object.assign(entry, { head: args.commit, digest: args.digest });
        return structuredClone(entry);
      }
      case 'discover': return { truncated: false, repositories: !repo.files || repo.deleted || (state.login !== repo.owner && !repo.collaborators.has(state.login)) ? [] : [{ repository_id: 77, full_name: 'ada/thesis', private: true, pull: true, push: state.login === repo.owner || repo.collaborators.has(state.login), marker: 'compatible', project }] };
      case 'history': {
        gone(); need('bound'); const per = args.per_page ?? 20, page = args.page ?? 1, all = reachable(), at = id => new Date(1_800_000_000_000 + [...repo.versions.keys()].indexOf(id) * 60_000).toISOString().replace('.000Z', 'Z');
        const rows = all.slice((page - 1) * per, page * per).map(id => ({ commit: id, date: at(id), by: repo.versions.get(id).by ?? null, message: 'Saved from LaTeX Local' }));
        return { checkpoints: rows, more: all.length > page * per };
      }
      case 'removal': {
        const out = { state: isLinked() ? entry.state : null, linked: isLinked(), repository: isLinked() ? 'ada/thesis' : null, me: state.login, owner: null, name: null, reachable: false, note: null, transfer: isLinked() ? entry.transfer ?? null : null };
        if (isLinked() && ['bound', 'deleting'].includes(entry.state)) {
          if (repo.deleted) out.note = 'GitHub cannot find or open this repository (404). Nothing local was changed';
          else { Object.assign(out, { reachable: true, owner: repo.owner, name: 'thesis' }); if (entry.transfer && entry.transfer.to.toLowerCase() === repo.owner.toLowerCase()) { delete entry.transfer; out.transfer = { state: 'done', to: repo.owner }; } }
        }
        return out;
      }
      case 'unlink': { if (!isLinked()) return { unlinked: false }; state.projects.splice(state.projects.indexOf(entry), 1); entry.generation++; staged = repo.staged = null; return { unlinked: true }; }
      case 'delete': {
        need('bound', 'deleting'); gone(); ownerOnly('delete it');
        if (args.confirm !== 'thesis') throw fail({ kind: 'permission', message: 'The name typed does not match the repository\'s name on GitHub (thesis). Nothing was deleted' });
        entry.state = 'deleting'; entry.generation++; staged = repo.staged = null;
        const lost = take('delete_net'); if (lost) { if (lost.afterDelete) repo.deleted = true; throw fail({ kind: 'transient', message: 'GitHub is unreachable from this network' }); } // still "deleting": retry
        repo.deleted = true; state.projects.splice(state.projects.indexOf(entry), 1); entry.generation++; return { deleted: true, repository: 'ada/thesis' };
      }
      case 'resume': { need('bound', 'deleting'); if (entry.state !== 'deleting') return { resumed: false }; gone(); ownerOnly('resume it'); entry.state = 'bound'; return { resumed: true }; }
      case 'transfer': {
        need('bound'); gone(); ownerOnly('transfer it'); const to = args.new_owner;
        if (entry.transfer && entry.transfer.to !== to) throw Error(`The transfer to ${entry.transfer.to} is not finished yet. Retry that one first`);
        if (!repo.collaborators.has(to)) throw Error(`${to} is not a co-owner of this project. Add them as a co-owner first`);
        entry.transfer = { to, state: 'sending' };
        if (take('transfer_net')) throw fail({ kind: 'transient', message: 'GitHub is unreachable from this network' });
        entry.transfer.state = 'pending'; return { pending: true, to };
      }
      default: throw Error('Unknown GitHub operation');
    }
  } };
}
