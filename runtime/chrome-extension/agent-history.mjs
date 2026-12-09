// SPDX-License-Identifier: AGPL-3.0-only
// GH-07: what an agent may read of this project's saved versions on GitHub: the list, one text file as it was, and the difference to now. Read-only and
// narrow: only this tab's own project, only a commit id from the list, no repository, token or push. The helper checks the project's repository
// access on every call and agent.mjs asks `blocked()` before and after, so a revoked agent or collaborator gets nothing, history included. A proposal to
// restore is `suggest_restore` in suggestions.mjs: an ordinary suggestion that only a person approves.
import { numbered } from './agent.mjs';
import { list, readAt, compare, fileDiff, limits } from './github-history.mjs';

const WINDOW = 60_000, MOST = 30, MAX_TEXT = 20_000, MAX_CHANGES = 200;
const refuse = message => { throw Error(message); };
const asked = [];
/** Every call costs GitHub requests of the person's account, so an agent gets at most MOST history calls a minute. */
export function turn(now = Date.now()) {
  while (asked.length && asked[0] <= now - WINDOW) asked.shift();
  if (asked.length >= MOST) refuse('Too many history requests; try again in a minute');
  asked.push(now);
}

const decode = bytes => { try { const t = new TextDecoder('utf-8', { fatal: true }).decode(bytes); return !t.includes('\0') && t.isWellFormed() ? t : null; } catch { return null; } };
const lines = (sign, text) => text ? text.replace(/\n$/, '').split('\n').map(line => `${sign} ${line}`).join('\n') : '';

export const tools = {
  async list_checkpoints(context, args, signal) {
    turn(); const { checkpoints, more } = await list(context, args.page ?? 1, args.per_page ?? limits().default); signal.throwIfAborted();
    return { checkpoints, more, note: 'Newest first. Use a commit id with read_checkpoint_file, compare_checkpoint or suggest_restore.' };
  },
  async read_checkpoint_file(context, args, signal) {
    turn(); const bytes = (await readAt(context, args.checkpoint, [args.path], limits().max_read)).get(args.path); signal.throwIfAborted();
    const text = decode(bytes) ?? refuse('That is not a text file');
    return numbered(text, args, `${args.path} at checkpoint ${args.checkpoint.slice(0, 7)}`);
  },
  async compare_checkpoint(context, args, signal) {
    turn(); const local = await context.snapshot(), changes = await compare(context, args.checkpoint, local); signal.throwIfAborted();
    if (args.path === undefined) return { changes: changes.slice(0, MAX_CHANGES), more: Math.max(changes.length - MAX_CHANGES, 0), note: 'changed: differs; added: only in that version; removed: only in the project now' };
    const row = changes.find(c => c.path === args.path); if (!row) return `${args.path} is the same in that version and in the project now`;
    const one = await fileDiff(context, args.checkpoint, args.path, local, row.status); signal.throwIfAborted();
    if (one.binary) return `${args.path} ${row.status}; it is not a text file, so no lines are shown`;
    const body = [lines('-', one.del), lines('+', one.ins)].filter(Boolean).join('\n');
    return `${args.path} ${row.status} ("-" is in the project now, "+" is in that version${one.cut ? '; long, cut' : ''})\n${body.length > MAX_TEXT ? body.slice(0, MAX_TEXT) + '\n…' : body}`;
  },
};
