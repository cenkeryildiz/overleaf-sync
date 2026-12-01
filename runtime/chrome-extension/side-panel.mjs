// SPDX-License-Identifier: AGPL-3.0-only
// One panel over the PDF side, shared by History and Suggestions. Closing it gives the PDF back untouched.
const { icon, button } = globalThis.overleafOfflineToolbar;
let current = null;
export const el = (tag, props = {}, ...children) => {
  const node = document.createElement(tag);
  for (const [key, value] of Object.entries(props)) if (key.includes('-')) node.setAttribute(key, value); else node[key] = value;
  node.append(...children.filter(child => child !== null && child !== undefined && child !== false)); return node;
};
/** A text button; tone: 'primary' (one per group) or 'quiet'. */
export function action(label, tone, onclick, description = label) {
  const node = el('button', { type: 'button', className: 'olx-act', textContent: label, 'aria-label': description, onclick }); node.dataset.tone = tone; return node;
}
/** Who and how, as quiet text with a small mark. */
export function origin(source, words) {
  const kind = ['d', 'a', 'b', 'u'].includes(source.kind) ? source.kind : 'u';
  const node = el('span', { className: 'olx-origin' }, kind === 'a' ? icon('auto_awesome') : el('i', { 'aria-hidden': 'true' }), el('span', { textContent: words ?? { d: 'Direct', a: source.agent, b: 'Before history', u: 'Unknown origin' }[kind] }));
  node.dataset.kind = kind; return node;
}
const FOLD = 8;
/** Removed and added lines. Long ones fold; the sign is in the text, so colour is not the only difference. */
export function change({ del, ins }) {
  const rows = [];
  for (const [text, sign, name] of [[del, '−', 'del'], [ins, '+', 'ins']]) if (text) for (const line of text.replace(/\n$/, '').split('\n')) rows.push(el(name, {}, el('b', { textContent: sign }), el('span', { textContent: line || ' ' })));
  const box = el('div', { className: 'olx-change' }, ...rows.slice(0, FOLD));
  if (rows.length > FOLD) { const more = el('button', { type: 'button', className: 'olx-more', textContent: `Show ${rows.length - FOLD} more lines`, onclick: () => more.replaceWith(...rows.slice(FOLD)) }); box.append(more); }
  return box;
}
function place(panel) {
  const pdf = document.querySelector('.pdf')?.closest('[data-panel]')?.getBoundingClientRect(), bar = document.querySelector('.ide-redesign-toolbar')?.getBoundingClientRect();
  panel.style.left = (pdf?.width > 260 ? pdf.left : innerWidth / 2) + 'px'; panel.style.top = (bar?.bottom ?? 40) + 'px';
}
/** Opens (or brings back) the named panel; returns its body and a close function. */
export function openPanel(name, title, { head = [], onClose = () => {} } = {}) {
  current?.close();
  const opener = document.activeElement, body = el('div', { className: 'olx-side-body' });
  const panel = el('section', { className: 'olx-side olx-native', 'aria-label': title, tabIndex: -1 });
  const move = () => place(panel), watch = new ResizeObserver(move);
  const close = () => { if (current !== handle) return; current = null; watch.disconnect(); removeEventListener('resize', move); panel.remove(); onClose(); if (opener?.isConnected) opener.focus(); };
  const handle = { name, body, close };
  panel.append(el('header', { className: 'olx-side-head' }, el('strong', { textContent: title }), el('span', { className: 'olx-grow' }), el('div', { className: 'olx-glass olx-acts' }, ...head, button({ ariaLabel: 'Close ' + title, iconName: 'close', className: 'olx-icon-only olx-close', onClick: close }))), body);
  panel.addEventListener('keydown', event => { if (event.key === 'Escape') { event.stopPropagation(); close(); } });
  (document.querySelector('#ide-root') ?? document.body).append(panel); move(); /* inside the editor's layer: above its panes, under its menus */ addEventListener('resize', move); for (const node of document.querySelectorAll('[data-panel]')) watch.observe(node);
  panel.focus(); current = handle; return handle;
}
export const isOpen = name => current?.name === name;
export const closePanel = name => { if (isOpen(name)) current.close(); };
