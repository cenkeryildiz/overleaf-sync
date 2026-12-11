// SPDX-License-Identifier: AGPL-3.0-only
// The History list (AG-07): "This computer" is read-only records. GH-07 adds "Saved on GitHub" beside it: the recent saved versions, each with Compare and Restore…
// (github-history.mjs). A restore only adds a new version after a confirmation; nothing is deleted and older versions stay on GitHub.
import { el, action, openPanel, closePanel, isOpen, origin, change } from './side-panel.mjs';
const SHOWN = 300, LABEL = { created: 'created', renamed: 'renamed', deleted: 'deleted', restored: 'restored', imported: 'added from a file' };
const clock = time => new Date(time).toLocaleTimeString([], { hour: '2-digit', minute: '2-digit', hourCycle: 'h23' });
const day = time => { const date = new Date(time), today = new Date(), back = new Date(today.getFullYear(), today.getMonth(), today.getDate() - 1); return date.toDateString() === today.toDateString() ? 'Today' : date.toDateString() === back.toDateString() ? 'Yesterday' : date.toLocaleDateString([], { day: 'numeric', month: 'long', year: 'numeric' }); };

export async function toggleHistory(history, context) {
  if (isOpen('history')) return closePanel('history');
  let only = false, limit = SHOWN, view = 'computer', saved = null;
  const linked = !!context?.host && !!context.sync?.queue; // GitHub versions exist only for a project linked to a repository
  const choose = value => { only = value; limit = SHOWN; for (const [index, node] of choices.entries()) node.setAttribute('aria-pressed', String(index === Number(only))); void draw(); };
  const choices = [['All', false], ['AI only', true]].map(([textContent, value]) => el('button', { type: 'button', textContent, 'aria-pressed': String(!value), onclick: () => choose(value) }));
  const filter = el('div', { className: 'olx-segment', role: 'group', 'aria-label': 'Show' }, ...choices);
  const views = ['This computer', 'Saved on GitHub'].map((textContent, index) => el('button', { type: 'button', textContent, 'aria-pressed': String(!index), onclick: () => switchTo(index ? 'github' : 'computer') }));
  const switchTo = next => { view = next; for (const [index, node] of views.entries()) node.setAttribute('aria-pressed', String((index === 1) === (next === 'github'))); filter.hidden = next === 'github'; if (next === 'github') void showSaved(); else void draw(); };
  const panel = openPanel('history', 'History', { head: [...(linked ? [el('div', { className: 'olx-segment', role: 'group', 'aria-label': 'Where' }, ...views)] : []), filter], onClose: () => { history.shown = false; if (history.onChange === draw) history.onChange = () => {}; history.refresh(); } });
  let drawing = 0;
  async function draw() {
    if (view !== 'computer') return;
    const run = ++drawing;
    history.refresh();
    if (!history.available) return panel.body.replaceChildren(el('p', { className: 'olx-note', role: 'alert', textContent: 'History is not available in this tab: the shared session ended, or its storage is unavailable or full. Saved text is not affected. Changes made now will show as unknown origin.' }));
    const all = (await history.entries()).filter(entry => !only || entry.source.kind === 'a'); if (run !== drawing) return;
    let last = '';
    panel.body.replaceChildren(...all.slice(0, limit).flatMap(entry => {
      const { kind, agent } = entry.source, file = entry.event ? ` · ${LABEL[entry.event] ?? entry.event}${entry.to ? ' to ' + entry.to : ''}` : '';
      const words = { d: `${entry.source.by ?? 'You'}, typed directly`, a: `${agent}, approved by ${!entry.source.approver || entry.source.approver === 'You' ? 'you' : entry.source.approver}`, b: 'Before history', u: 'Unknown origin' }[kind] ?? 'Unknown origin';
      const state = entry.state === 'saved' ? null : el('span', { className: 'olx-unsaved', textContent: entry.state === 'not saved' ? 'Not saved' : 'Not known whether saved' });
      const heading = day(entry.end) === last ? [] : [el('h3', { textContent: last = day(entry.end) })];
      return [...heading, el('article', { className: 'olx-entry' }, el('div', { className: 'olx-entry-head' }, el('strong', { textContent: entry.path }), el('span', { className: 'olx-dim', textContent: file }), state, el('span', { className: 'olx-grow' }), el('time', { textContent: clock(entry.end), dateTime: new Date(entry.end).toISOString() })),
        origin(entry.source, words), ...entry.changes.map(change), entry.compacted ? el('p', { className: 'olx-note', textContent: 'Text detail of old entries is not kept.' }) : null)];
    }));
    if (!all.length) panel.body.append(el('p', { className: 'olx-note', textContent: only ? 'No AI changes are recorded.' : 'Nothing is recorded yet.' }));
    if (all.length > limit) panel.body.append(el('button', { type: 'button', className: 'olx-act olx-older', textContent: 'Show older entries', onclick: () => { limit += SHOWN; void draw(); } }));
    panel.body.append(el('p', { className: 'olx-note', textContent: 'This is what the app saw, not AI detection: text pasted from a chat window counts as Direct. In a shared session each person’s app reports its own changes.' }));
  }
  history.shown = true; history.onChange = draw; await draw();

  // ---- Saved on GitHub (GH-07): 20 recent versions a page, newest first; nothing is kept on this computer
  async function showSaved() {
    if (saved) return panel.body.replaceChildren(...saved.nodes);
    const h = await import('./github-history.mjs'), banner = el('p', { className: 'olx-note', role: 'status' }), box = el('div'), foot = el('div');
    saved = { nodes: [banner, box, foot], page: 0 }; banner.hidden = true; panel.body.replaceChildren(...saved.nodes);
    let last = '';
    const say = (node, text, alert) => node.replaceChildren(el('p', { className: 'olx-note', ...(alert ? { role: 'alert' } : {}), textContent: text }));
    async function more(fresh) {
      if (fresh) { saved.page = 0; last = ''; box.replaceChildren(); }
      say(foot, 'Reading the saved versions from GitHub…');
      try {
        const { checkpoints, more: older } = await h.list(context, saved.page + 1); saved.page++;
        for (const item of checkpoints) { const when = new Date(item.date); if (day(when) !== last) box.append(el('h3', { textContent: last = day(when) })); box.append(version(h, item, when)); }
        foot.replaceChildren(...(older ? [el('button', { type: 'button', className: 'olx-act olx-older', textContent: 'Show older versions', onclick: () => void more() })] : []),
          el('p', { className: 'olx-note', textContent: box.children.length ? 'These versions are on GitHub. Older ones stay there; restoring never deletes anything.' : 'Nothing has been saved to GitHub yet.' }));
      } catch (error) { foot.replaceChildren(el('p', { className: 'olx-note', role: 'alert', textContent: error.message }), action('Try again', 'quiet', () => void more(), 'Try reading the saved versions again')); }
    }
    function version(h, item, when) {
      const valid = !isNaN(when), label = valid ? `${day(when)}, ${clock(when)}` : item.date, by = item.by ?? 'Someone';
      const extra = el('div'), mark = (kind, node) => { extra.dataset.open = extra.dataset.open === kind ? '' : kind; if (extra.dataset.open) void node(); else extra.replaceChildren(); };
      const fail = error => say(extra, error.message, true);
      const compare = async () => {
        say(extra, 'Comparing with the project…');
        try {
          const local = await context.snapshot(), changes = await h.compare(context, item.commit, local);
          if (!changes.length) return say(extra, 'The project is the same as this version.');
          const WORDS = { changed: 'differs', added: 'only in that version', removed: 'only here now' };
          extra.replaceChildren(el('p', { className: 'olx-note', textContent: `${changes.length} file${changes.length === 1 ? '' : 's'} differ from this version:` }), ...changes.map(row => {
            const slot = el('div'); let shown = false;
            const open = el('button', { type: 'button', className: 'olx-more', textContent: `${row.path} · ${WORDS[row.status]}`, 'aria-expanded': 'false', onclick: async () => {
              shown = !shown; open.setAttribute('aria-expanded', String(shown)); if (!shown) return slot.replaceChildren();
              say(slot, 'Reading that version of the file…');
              try {
                const one = await h.fileDiff(context, item.commit, row.path, local, row.status);
                slot.replaceChildren(...(one.binary ? [el('p', { className: 'olx-note', textContent: 'This is not a text file, so no lines are shown.' })]
                  : [change({ del: one.del, ins: one.ins }), el('p', { className: 'olx-note', textContent: `Removed lines (−) are in the project now; added lines (+) are in that version, which is what restoring this file would do.${one.cut ? ' A long difference is shown cut.' : ''}` })]));
              } catch (error) { shown = false; open.setAttribute('aria-expanded', 'false'); say(slot, error.message, true); }
            } });
            return el('div', {}, open, slot);
          }));
        } catch (error) { fail(error); }
      };
      const restore = async () => {
        say(extra, 'Reading what differs…');
        try {
          const changes = await h.compare(context, item.commit, await context.snapshot());
          if (!changes.length) return say(extra, 'The project is the same as this version. There is nothing to restore.');
          const pick = el('select', { 'aria-label': 'What to restore' }, el('option', { value: '', textContent: `The whole version (${changes.length} file${changes.length === 1 ? '' : 's'} differ)` }), ...changes.filter(c => c.status !== 'removed').map(c => el('option', { value: c.path, textContent: `Only ${c.path}` })));
          const lines = el('div'), result = el('p', { className: 'olx-note', role: 'status' });
          const describe = () => lines.replaceChildren(...(pick.value ? [el('p', { className: 'olx-note', textContent: `Only ${pick.value} goes back to this version. Other files are not touched.` })] : h.summary(changes).map(textContent => el('p', { className: 'olx-note', textContent }))));
          pick.onchange = describe; describe();
          const go = action('Restore', 'primary', async () => {
            go.disabled = no.disabled = pick.disabled = true; result.textContent = 'Restoring…';
            try { const done = await h.restore(context, item.commit, pick.value || undefined); banner.hidden = false; banner.textContent = done.note; extra.replaceChildren(); extra.dataset.open = ''; if (done.saved) void more(true); }
            catch (error) { result.setAttribute('role', 'alert'); result.textContent = error.message; go.disabled = no.disabled = pick.disabled = false; }
          }, `Restore the version of ${label}`), no = action('Cancel', 'quiet', () => { extra.replaceChildren(); extra.dataset.open = ''; }, 'Cancel the restore');
          extra.replaceChildren(el('p', { className: 'olx-note', textContent: `Restoring adds a new version of the project. Nothing is deleted: the version you have now and every older version stay on GitHub.` }), pick, lines, result, el('div', { className: 'olx-suggest-row' }, el('div', { className: 'olx-glass olx-acts' }, no, go)));
        } catch (error) { fail(error); }
      };
      const acts = el('div', { className: 'olx-suggest-row' }, el('div', { className: 'olx-glass olx-acts' },
        action('Compare', 'quiet', () => mark('compare', compare), `Compare the project with the version saved ${label}`), action('Restore…', 'quiet', () => mark('restore', restore), `Restore the version saved ${label}`)));
      const first = /^LaTeX Local snapshot [0-9a-f]{12}$/.test(item.message) ? '' : /resolves (\d+) conflict/.test(item.message) ? 'Resolved a conflict between two versions' : /^LaTeX Local unresolved conflict/.test(item.message) ? 'A competing version, kept when two computers saved at once' : item.message;
      return el('article', { className: 'olx-entry' }, el('div', { className: 'olx-entry-head' }, el('strong', { textContent: label }), first ? el('span', { className: 'olx-dim', textContent: ` · ${first}` }) : null, el('span', { className: 'olx-grow' })),
        origin({ kind: 'd' }, `${by} saved this version`), acts, extra);
    }
    await more();
  }
}
