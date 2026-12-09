// SPDX-License-Identifier: AGPL-3.0-only
// AG-03: what agents propose. A suggestion is never document text: it is stored apart, drawn as a decoration, and enters the
// project only when the person presses Approve here. No agent tool approves anything.
import { el, action, origin, change as changeBox, openPanel, closePanel, isOpen } from './side-panel.mjs';
import { version } from './agent.mjs';
const MAX_WAITING = 500, MAX_CHANGES = 100, MAX_STORED = 2_000_000;
const refuse = message => { throw Error(message); };
// The tools' arguments (names, types, sizes, paths) were checked by latex-core's policy.agentArgs in agent.mjs before any tool runs.

export function createSuggestions(context, history) {
  const items = new Map(); let effect, field, serial = 0;
  const waiting = () => [...items.values()].filter(item => item.state === 'waiting');
  const open = item => item.changes.filter(change => change.state === 'waiting');
  const active = () => history.active();
  const problem = fault => context.status(fault.message, true);
  const persist = item => {
    if (!history.available || item.applying) return; // while approving, the stored copy stays until the text is saved
    const write = item.state === 'waiting' ? history.put('suggestions', structuredClone({ ...item, project: context.project() })) : history.remove('suggestions', item.id);
    write.catch(() => {}); // it stays in memory; only surviving a reload is lost
  };
  const settle = item => {
    if (item.kind === 'edit' && !open(item).length) item.state = item.changes.some(c => c.state === 'approved') ? 'approved' : item.changes.every(c => c.state === 'outdated') ? 'outdated' : 'rejected';
    persist(item); draw();
  };

  // ---- where each change is now
  const current = item => context.file(item.doc);
  function fresh(item) { // a change whose old text was touched can no longer be approved
    const file = current(item), body = file && context.text(file.path);
    for (const change of open(item)) if (typeof body !== 'string' || body.slice(change.from, change.to) !== change.old) change.state = 'outdated';
    if (!open(item).length && item.state === 'waiting') settle(item);
  }
  function moved(doc, changes) {
    for (const item of waiting()) if (item.kind === 'edit' && item.doc === doc) {
      for (const change of open(item)) { const from = changes.mapPos(change.from, 1), to = changes.mapPos(change.to, -1); change.from = from; change.to = Math.max(from, to); }
      item.moved = true;
    }
  }
  /** A shared change to a file that is not in front: the editor does not move these positions. */
  function remote(doc, ops) {
    for (const item of waiting()) if (item.kind === 'edit' && item.doc === doc) for (const change of open(item)) for (const c of ops) {
      if (c.i !== undefined) { if (c.p <= change.from) { change.from += c.i.length; change.to += c.i.length; } else if (c.p < change.to) change.to += c.i.length; }
      else { const move = at => at <= c.p ? at : Math.max(c.p, at - c.d.length); change.from = move(change.from); change.to = move(change.to); }
    }
  }
  /** Positions survive a reload only together with the exact text they belong to. */
  async function saved(doc, body) {
    const moving = waiting().filter(item => item.doc === doc && item.kind === 'edit'); if (!moving.length) return;
    const token = await version(body);
    for (const item of moving) { if (context.text(current(item)?.path) !== body) return; item.base = token; item.moved = false; persist(item); }
  }
  async function load() {
    try {
      for (const item of await history.all('suggestions')) {
        const { project, ...own } = item; items.set(own.id, own);
        if (own.kind === 'edit') {
          const file = current(own), body = file && context.text(file.path);
          if (typeof body !== 'string' || own.base !== await version(body)) for (const change of open(own)) change.state = 'outdated';
          if (!open(own).length) settle(own);
        }
      }
      draw();
    } catch { /* nothing waits from before */ }
  }

  // ---- applying, always from a person's click
  const may = async () => { if (context.savingHeld()) refuse('Saving is held. Export your work, then reload.'); const reason = await context.blocked(); if (reason) refuse(reason); if (!history.available) refuse('History is not being recorded, so an AI change cannot be approved. Reload and try again.'); };
  const source = item => ({ kind: 'a', agent: item.agent, approver: 'You' });
  async function applyEdit(item, picked) {
    await may(); if (active()?.doc === item.doc) await context.settled(item.doc); else await context.refresh(current(item)?.path);
    if (context.savingHeld()) refuse('Saving is held. Export your work, then reload.');
    fresh(item);
    const changes = picked.filter(change => change.state === 'waiting').sort((a, b) => a.from - b.from);
    if (!changes.length) refuse('The text changed after this was suggested. Ask the agent again.');
    if (changes.some((change, index) => index && change.from < changes[index - 1].to)) refuse('These changes overlap. Approve them one at a time.');
    const file = current(item);
    const here = active(), list = changes.map(change => ({ from: change.from, to: change.to, insert: change.new }));
    item.applying = true; for (const change of changes) change.state = 'approved'; // before applying: its own edit must not count as outdating it
    try {
      if (here?.doc === item.doc) {
        const { view, facade } = here, isolate = () => view.dispatch({ annotations: history.cm.isolateHistory.of('full') });
        isolate(); history.attribute(source(item), () => facade.cmChange(list)); isolate(); // one undo step of its own, on the editor's own edit path
      } else if (context.live(item.doc)) refuse(`Open ${file.path} to approve this change.`);
      else {
        const before = context.text(file.path); let after = before; const record = [];
        for (const change of [...changes].reverse()) { after = after.slice(0, change.from) + change.new + after.slice(change.to); record.push({ at: change.from, del: change.old, ins: change.new }); }
        await context.saveClosed(file.path, before, after, taken => history.explicit(taken, record, source(item)), record, `a:${item.agent}`);
        if (!context.shared()) for (const other of waiting()) if (other.kind === 'edit' && other.doc === item.doc) for (const change of open(other)) for (const done of record) { // later positions move with it
          if (change.from >= done.at + done.del.length) { change.from += done.ins.length - done.del.length; change.to += done.ins.length - done.del.length; }
        }
        for (const other of waiting()) if (other.kind === 'edit' && other.doc === item.doc) fresh(other);
        await saved(item.doc, after);
      }
    } catch (error) { item.applying = false; item.state = 'waiting'; for (const change of changes) change.state = 'waiting'; throw error; }
    if (here?.doc === item.doc) await context.flush(item.doc).catch(() => {}); // the stored suggestion goes only once the text is saved: a crash before that keeps it waiting
    item.applying = false; settle(item);
  }
  async function applyFile(item) {
    await may();
    if (item.kind === 'create') await context.fs({ kind: 'put', path: item.path, doc: true, file: { path: item.path, content: item.text }, source: source(item) });
    else {
      const file = current(item); if (!file || file.path !== item.path) { item.state = 'outdated'; settle(item); refuse('That file was renamed or removed since.'); }
      if (item.kind === 'delete' && item.base !== await version(context.text(file.path) ?? '')) { item.state = 'outdated'; settle(item); refuse('That file changed after the suggestion. Ask the agent again.'); }
      await context.fs(item.kind === 'rename' ? { kind: 'relocate', from: item.path, to: item.to, source: source(item) } : { kind: 'remove', from: item.path, source: source(item) });
    }
    item.state = 'approved'; settle(item);
  }
  let busy = Promise.resolve();
  const inTurn = work => { const job = busy.then(work); busy = job.catch(() => {}); return job; };
  const approve = (item, picked) => inTurn(() => item.kind === 'edit' ? applyEdit(item, picked ?? open(item)) : applyFile(item)).catch(problem).finally(draw);
  function reject(item, picked) {
    if (item.kind === 'edit') for (const change of picked ?? item.changes) { if (change.state === 'waiting') change.state = 'rejected'; } else item.state = 'rejected';
    if (item.kind === 'edit' && !open(item).length && item.state === 'outdated') item.state = 'rejected';
    settle(item);
  }
  async function everything(work) { for (const item of waiting()) await work(item); }

  // ---- in the text
  const controls = (item, picked, label) => {
    const row = el('div', { className: 'olx-suggest-row', role: 'group', 'aria-label': label });
    row.append(origin({ kind: 'a', agent: item.agent }), el('div', { className: 'olx-glass olx-acts' }, action('Reject', 'quiet', () => reject(item, picked), `Reject: ${label}`), action('Approve', 'primary', () => void approve(item, picked), `Approve: ${label}`)));
    return row;
  };
  function extension(CodeMirror) {
    const { StateField, StateEffect, Decoration, EditorView, WidgetType, ViewPlugin } = CodeMirror;
    effect ??= StateEffect.define();
    class Suggestion extends WidgetType {
      constructor(item, change, label) { super(); Object.assign(this, { item, change, label }); }
      eq(other) { return other.change === this.change; }
      toDOM() {
        const box = el('div', { className: 'olx-suggest', contentEditable: 'false' });
        if (this.change.new) box.append(el('ins', { textContent: this.change.new }));
        box.append(controls(this.item, [this.change], this.label));
        return el('div', { className: 'olx-suggest-space', contentEditable: 'false' }, box); // padding, not margin: the editor measures block heights without margins
      }
      ignoreEvent() { return true; }
      get estimatedHeight() { return 64; }
    }
    const build = state => {
      const found = [], doc = active()?.doc, list = waiting().filter(item => item.kind === 'edit' && item.doc === doc).flatMap(item => open(item).map(change => ({ item, change })));
      list.sort((a, b) => a.change.from - b.change.from);
      list.forEach(({ item, change }, index) => {
        if (change.to > state.doc.length || state.sliceDoc(change.from, change.to) !== change.old) return;
        if (change.to > change.from) found.push(Decoration.mark({ class: 'olx-suggest-old' }).range(change.from, change.to));
        found.push(Decoration.widget({ widget: new Suggestion(item, change, `suggestion ${index + 1} of ${list.length}, line ${state.doc.lineAt(change.from).number}`), block: true, side: 1 }).range(state.doc.lineAt(change.to).to));
      });
      return Decoration.set(found, true);
    };
    field ??= StateField.define({
      create: () => Decoration.none,
      update(value, tr) { if (tr.effects.some(e => e.is(effect))) return build(tr.state); return tr.docChanged ? value.map(tr.changes) : value; },
      provide: f => EditorView.decorations.from(f),
    });
    return [field, ViewPlugin.define(() => { queueMicrotask(draw); return { update(update) {
      if (!update.docChanged || !waiting().length) return; const doc = active()?.doc; if (!doc) return;
      moved(doc, update.changes); queueMicrotask(draw); // dispatching inside an update is not allowed
    } }; })];
  }

  // ---- toolbar button: opens the list of all suggestions beside the PDF (user, 8 December 2026: a list, not a menu of actions)
  const { button } = globalThis.overleafOfflineToolbar;
  const trigger = button({ label: 'Suggestions', ariaLabel: 'AI suggestions', iconName: 'rate_review', className: 'olx-suggest-button', onClick: () => isOpen('suggestions') ? closePanel('suggestions') : showAll() }), count = el('span', { className: 'olx-count' }); trigger.append(count);
  const wrap = el('div', { className: 'olx-menu-wrap' }, trigger); wrap.hidden = true; context.toolbar(wrap);
  let panel = null;
  function showAll() {
    if (isOpen('suggestions')) return;
    const head = [action('Approve all', 'primary', () => everything(item => approve(item)), 'Approve every waiting suggestion'), action('Reject all', 'quiet', () => everything(item => reject(item)), 'Reject every waiting suggestion')];
    panel = openPanel('suggestions', 'Suggestions', { head, onClose: () => { panel = null; } }); drawPanel();
  }
  function drawPanel() {
    if (!panel) return;
    const focused = panel.body.contains(document.activeElement); // a redraw must not drop the keyboard out of the panel
    const shown = [...items.values()].filter(item => item.state === 'waiting' || item.state === 'outdated');
    panel.body.replaceChildren(...shown.map(item => {
      const what = { edit: 'edit', create: 'new file', rename: `rename to ${item.to}`, delete: 'delete (kept under Deleted files)' }[item.kind];
      const first = item.kind === 'edit' ? item.changes.find(c => c.state === 'waiting' || c.state === 'outdated') : null, text = first && context.text(item.path);
      const line = typeof text === 'string' ? text.slice(0, first.from).split('\n').length : null;
      const head = el('div', { className: 'olx-entry-head' }, el('strong', { textContent: item.path }), el('span', { className: 'olx-dim', textContent: ' · ' + what + (line ? `, line ${line}` : '') + (item.agent ? ' · ' + item.agent : '') }));
      const outdated = () => el('p', { className: 'olx-note', textContent: 'Outdated: the text changed after this was suggested.' });
      const parts = item.kind === 'edit' ? item.changes.filter(c => c.state === 'waiting' || c.state === 'outdated').flatMap(c => [changeBox({ del: c.old, ins: c.new }), c.state === 'outdated' ? outdated() : controls(item, [c], `change in ${item.path}`)])
        : [item.kind === 'create' ? changeBox({ del: '', ins: item.text }) : null, item.state === 'outdated' ? outdated() : controls(item, null, `${what} ${item.path}`)];
      if (item.state === 'outdated') parts.push(action('Remove', 'quiet', () => { items.delete(item.id); draw(); }, 'Remove this outdated suggestion'));
      return el('article', { className: 'olx-entry' }, head, ...parts);
    }));
    if (!shown.length) panel.body.append(el('p', { className: 'olx-note', textContent: 'No suggestions are waiting.' }));
    if (focused) panel.body.parentElement.focus();
  }
  let drawing = false;
  function draw() {
    if (drawing) return; drawing = true;
    try {
      for (const item of waiting()) if (item.kind === 'edit') fresh(item);
      const number = waiting().reduce((sum, item) => sum + (item.kind === 'edit' ? open(item).length : 1), 0);
      wrap.hidden = !number; count.textContent = number; trigger.setAttribute('aria-label', `AI suggestions: ${number} waiting`);
      const here = active();
      if (here?.view && field && here.view.state.field(field, false) !== undefined) here.view.dispatch({ effects: effect.of(null) });
      drawPanel();
    } finally { drawing = false; }
  }
  history.extensions.push(extension);
  if (history.cm && active()?.view) { const view = active().view; view.dispatch({ effects: history.cm.StateEffect.appendConfig.of(extension(history.cm)) }); }

  // ---- agent tools
  const add = item => {
    const stored = waiting().reduce((sum, other) => sum + (other.size ?? 0), 0);
    if (waiting().length >= MAX_WAITING || stored + item.size > MAX_STORED) refuse('Too many suggestions are waiting. Ask the person to review them first.');
    if (!history.available) refuse('History is not being recorded in this tab, so suggestions are off.');
    const full = { id: crypto.randomUUID(), time: Date.now(), order: ++serial, state: 'waiting', ...item }; items.set(full.id, full); persist(full); draw();
    return { suggestion: full.id, state: 'waiting for approval', note: 'Nothing has changed yet. A person decides in LaTeX Local.' };
  };
  const named = async (args, what) => {
    await context.refresh(args.path);
    const file = context.named(args.path), body = file?.doc ? context.text(file.path) : undefined;
    if (typeof body !== 'string') refuse('No such text file');
    if (args.version !== await version(body) || context.text(file.path) !== body) refuse(`The file changed since you read it; read it again before ${what}.`);
    return { file, body };
  };
  const tools = {
    async suggest_edit(_, args, signal, from) {
      const { file, body } = await named(args, 'suggesting'); signal.throwIfAborted(); const changes = [];
      for (const edit of args.edits) {
        const found = []; for (let at = body.indexOf(edit.old_text); at >= 0 && found.length <= MAX_CHANGES; at = body.indexOf(edit.old_text, at + edit.old_text.length)) found.push(at);
        if (!found.length) refuse('old_text is not in the file exactly as given');
        const twice = body.indexOf(edit.old_text, found[0] + 1) >= 0; // overlapping repeats count too
        if (twice && !edit.replace_all) refuse('old_text is in the file more than once; include more of the text around it, or set replace_all');
        if (changes.length + found.length > MAX_CHANGES) refuse(`At most ${MAX_CHANGES} changes in one suggestion`);
        for (const at of found) changes.push({ from: at, to: at + edit.old_text.length, old: edit.old_text, new: edit.new_text, state: 'waiting' });
      }
      changes.sort((a, b) => a.from - b.from);
      if (changes.some((change, index) => index && change.from < changes[index - 1].to)) refuse('Two edits overlap');
      return add({ kind: 'edit', path: file.path, doc: file.doc, base: args.version, changes, size: changes.reduce((sum, c) => sum + c.old.length + c.new.length, 0), ...from });
    },
    suggest_create(_, args, signal, from) {
      const parents = args.path.split('/').map((_part, index, parts) => parts.slice(0, index).join('/')).filter(Boolean);
      if (context.taken(args.path) || parents.some(path => context.named(path))) refuse('That name is already in use');
      if (waiting().some(item => item.kind === 'create' && item.path === args.path)) refuse('A new file with this name is already suggested');
      return add({ kind: 'create', path: args.path, text: args.content, size: args.content.length, ...from });
    },
    async suggest_rename(_, args, signal, from) {
      const file = context.named(args.path);
      if (!file?.doc) refuse('No such text file');
      if (context.taken(args.to)) refuse('That name is already in use');
      const parent = args.to.split('/').slice(0, -1).join('/'); if (parent && !context.taken(parent)) refuse('The destination folder does not exist');
      return add({ kind: 'rename', path: file.path, doc: file.doc, to: args.to, size: 0, ...from });
    },
    async suggest_delete(_, args, signal, from) {
      const { file } = await named(args, 'suggesting its deletion');
      if (file.path === context.info().main) refuse('The main file cannot be deleted');
      return add({ kind: 'delete', path: file.path, doc: file.doc, base: args.version, size: 0, ...from });
    },
    /** GH-07: restoring a saved version (or one file of it) is a set of ordinary suggestions, one per file; nothing changes until a person approves each, and nothing is deleted from GitHub. */
    async suggest_restore(_, args, signal, from) {
      const { turn } = await import('./agent-history.mjs'); turn(); const { proposal } = await import('./github-history.mjs'), { diff } = await import('./lan-ot.mjs'), found = await proposal(context, args.checkpoint, args.path); signal.throwIfAborted();
      const made = [];
      try {
        for (const item of found.edits) {
          const file = context.named(item.path), body = context.text(item.path);
          if (!file?.doc || body !== item.body) { found.skipped.push(`${item.path} (changed while it was read)`); continue; }
          const parts = diff(body, item.text), old = parts.find(c => c.d !== undefined)?.d ?? '', now = parts.find(c => c.i !== undefined)?.i ?? '', at = parts[0].p;
          made.push(add({ kind: 'edit', path: file.path, doc: file.doc, base: await version(body), changes: [{ from: at, to: at + old.length, old, new: now, state: 'waiting' }], size: old.length + now.length, ...from }).suggestion);
        }
        for (const item of found.creates) {
          if (context.taken(item.path) || waiting().some(other => other.kind === 'create' && other.path === item.path)) { found.skipped.push(`${item.path} (the name is in use)`); continue; }
          made.push(add({ kind: 'create', path: item.path, text: item.text, size: item.text.length, ...from }).suggestion);
        }
        for (const item of found.deletes) {
          const file = context.named(item.path);
          if (!file?.doc || context.text(item.path) !== item.body) { found.skipped.push(`${item.path} (changed while it was read)`); continue; }
          made.push(add({ kind: 'delete', path: file.path, doc: file.doc, base: await version(item.body), size: 0, ...from }).suggestion);
        }
      } catch (error) { throw Error(`${error.message}${made.length ? ` (${made.length} suggestions were already made; the person can reject them)` : ''}`); }
      return { suggestions: made, skipped: found.skipped, note: made.length ? 'Nothing has changed yet. A person approves or rejects each suggestion in LaTeX Local; nothing is deleted from GitHub.' : 'Nothing to suggest: the project already matches that version for the text files.' };
    },
    list_suggestions(_, args, signal, { client }) {
      return { suggestions: [...items.values()].filter(item => item.client === client).sort((a, b) => a.time - b.time).slice(-200).map(item => ({ suggestion: item.id, kind: item.kind, path: item.path, state: item.state, ...(item.changes ? { changes: item.changes.map(change => change.state) } : {}) })) };
    },
    withdraw_suggestion(_, args, signal, { client }) {
      const item = items.get(args.suggestion);
      if (item?.client !== client) refuse('No such suggestion of yours');
      if (item.state !== 'waiting') refuse(`This suggestion is already ${item.state}`);
      if (item.kind === 'edit') for (const change of open(item)) change.state = 'withdrawn'; else item.state = 'withdrawn';
      if (item.kind === 'edit') item.state = item.changes.some(c => c.state === 'approved') ? 'approved' : 'withdrawn';
      persist(item); draw(); return { suggestion: item.id, state: item.state };
    },
  };
  return { tools, load, saved, remote, draw, waiting };
}
