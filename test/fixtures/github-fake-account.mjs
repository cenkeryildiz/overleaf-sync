// SPDX-License-Identifier: AGPL-3.0-only
// A stand-in for the helper's GH-04 operations (native/src/github/bind.rs) over a fake GitHub account: repositories with a numeric id, a name that can
// change, access that can be revoked, and snapshots published as the page publishes them. The binding rules are latex-core's own (`binding.bind_check`).
import { run } from '../../runtime/chrome-extension/core.mjs';
import { buildSnapshot, pushSnapshot } from '../../runtime/chrome-extension/github-snapshot.mjs';
import { fakeRepoHost } from './github-fake-host.mjs';

export function fakeAccount() {
  const repos = new Map(), links = [], calls = []; let pulled = null;
  const account = { repos, links, calls,
    /** A repository with a marker and (unless `source` is null) one published snapshot. `marker` overrides the marker's fields. */
    async add({ id, name, project, marker = {}, source = null, privateRepo = true, pull = true }) {
      const repo = { id, full_name: name, private: privateRepo, pull, push: pull, marker: { format: 'latex-local-project', version: 1, project, ...marker }, files: null, commits: 0 };
      if (source) { const host = fakeRepoHost(project); await pushSnapshot(host, project, await buildSnapshot(source)); repo.files = host.repo.files; repo.commits = 1; }
      repos.set(id, repo); return repo;
    },
    async github(op, args = {}) {
      calls.push(op);
      const reach = id => { const repo = repos.get(id); if (!repo) throw Object.assign(Error('GitHub cannot find or open this repository (404). Nothing local was changed'), { kind: 'permission' }); if (!repo.pull) throw Object.assign(Error(`You can no longer read ${repo.full_name}`), { kind: 'permission' }); return repo; };
      switch (op) {
        case 'status': return { configured: true, connected: true, login: 'ada', projects: links.map(l => ({ project: l.project, state: 'bound', repository_id: l.repository_id, repository: repos.get(l.repository_id)?.full_name })) };
        case 'discover': return { truncated: false, repositories: [...repos.values()].filter(r => r.marker).map(r => {
          const { state, project } = run('binding.marker', { marker: r.marker });
          return { repository_id: r.id, full_name: r.full_name, private: r.private, pull: r.pull, push: r.push, marker: state, project }; }).filter(r => r.marker !== 'none') };
        case 'pull': {
          const repo = reach(args.repository_id ?? links.find(l => l.project === args.project)?.repository_id);
          const { state, project } = run('binding.marker', { marker: repo.marker });
          if (state === 'schema') throw Error('This project was made by a version of LaTeX Local this one does not know; nothing was opened');
          if (!repo.files) throw Error('Nothing was saved to this repository yet');
          pulled = repo; return { commit: 'c' + repo.commits, project, files: [...repo.files].map(([path, b]) => ({ path, size: b.length })), ignored: [] };
        }
        case 'pull_read': { const b = pulled.files.get(args.path), end = Math.min(args.offset + 270000, b.length); return { data: Buffer.from(b.subarray(args.offset, end)).toString('base64'), eof: end === b.length }; }
        case 'pull_end': pulled = null; return { released: true };
        case 'adopt': {
          const repo = reach(args.repository_id), { existing } = run('binding.bind_check', { bindings: links, project: args.project, repository_id: args.repository_id });
          const { state, project } = run('binding.marker', { marker: repo.marker });
          if (state !== 'compatible' || project !== args.project) throw Error('This repository belongs to a different project, or to a version of LaTeX Local this one does not know. Nothing was linked');
          if (args.commit && args.commit !== 'c' + repo.commits) throw Object.assign(Error('The repository changed while it was being opened. Nothing was linked; open it again'), { kind: 'conflict' });
          if (!existing) links.push({ project: args.project, repository_id: args.repository_id, head: args.commit ?? null });
          return { state: 'bound', full_name: repo.full_name };
        }
        default: throw Error('Unknown GitHub operation');
      }
    } };
  return account;
}

/** The part of overleafLocalProjects that GH-04 uses. Like IndexedDB's `add`, `local` with an existing id fails and changes nothing. */
export function fakeStore(projects = []) {
  const all = new Map(projects.map(p => [p.id, structuredClone(p)])), made = [];
  return { all, made, list: async () => [...all.values()].map(p => ({ id: p.id })),
    read: async id => { const p = all.get(id); if (!p) throw Error('Local project is missing'); return { project: p, files: p.files }; },
    local: async (native, name, resources, main, compiler, account, folders, id = `new${all.size}-0000-4000-8000-000000000000`) => {
      if (all.has(id)) throw Error('Local storage failed; the previously saved copy is retained');
      all.set(id, { id, name, main, compiler, folders, files: structuredClone(resources) }); made.push(id); return id;
    },
    setMeta: async () => {}, viewPdf: async () => {} };
}
