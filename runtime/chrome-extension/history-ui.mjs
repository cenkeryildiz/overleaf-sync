// SPDX-License-Identifier: AGPL-3.0-only
// The History list (AG-07). Read-only: it shows records, it never restores or rewrites text.
import { el, openPanel, closePanel, isOpen, origin, change } from './side-panel.mjs';
const SHOWN = 300, LABEL = { created: 'created', renamed: 'renamed', deleted: 'deleted', restored: 'restored', imported: 'added from a file' };
const clock = time => new Date(time).toLocaleTimeString([], { hour: '2-digit', minute: '2-digit', hourCycle: 'h23' });
const day = time => { const date = new Date(time), today = new Date(), back = new Date(today.getFullYear(), today.getMonth(), today.getDate() - 1); return date.toDateString() === today.toDateString() ? 'Today' : date.toDateString() === back.toDateString() ? 'Yesterday' : date.toLocaleDateString([], { day: 'numeric', month: 'long', year: 'numeric' }); };

export async function toggleHistory(history) {
  if (isOpen('history')) return closePanel('history');
  let only = false, limit = SHOWN;
  const choose = value => { only = value; limit = SHOWN; for (const [index, node] of choices.entries()) node.setAttribute('aria-pressed', String(index === Number(only))); void draw(); };
  const choices = [['All', false], ['AI only', true]].map(([textContent, value]) => el('button', { type: 'button', textContent, 'aria-pressed': String(!value), onclick: () => choose(value) }));
  const panel = openPanel('history', 'History', { head: [el('div', { className: 'olx-segment', role: 'group', 'aria-label': 'Show' }, ...choices)], onClose: () => { history.shown = false; if (history.onChange === draw) history.onChange = () => {}; history.refresh(); } });
  let drawing = 0;
  async function draw() {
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
}
