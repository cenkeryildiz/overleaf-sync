// SPDX-License-Identifier: AGPL-3.0-only
// The Settings dialog's row markup shared by every topic (settings-dialog.mjs builds the tabs and routes the rows of cells-ui, lan-compile-ui,
// agent, packages-ui and github-ui to them). A row module exports `computerRows(context)` (or `packageRows`/`githubRows`) built with `settingRow`.

// Controls that are more than one thing (a name box and a button, two buttons) get their own line under the text, so they are never squeezed.
const STYLE = `.olx-row{gap:12px;padding-top:6px;padding-bottom:6px}.olx-row>div:first-child{flex:1 1 auto;min-width:0}
.olx-row .ide-setting-input{flex-wrap:wrap;gap:6px;align-items:center;font-size:var(--font-size-02)}
.olx-package-list,.olx-computer-note{margin:0 8px 10px;padding-left:22px;font-size:var(--font-size-02);color:var(--content-secondary-themed)}.olx-computer-note{padding-left:0}.olx-package-list code{color:inherit;font-size:.95em}.olx-package-list li{margin:2px 0}
.olx-row:has(>.ide-setting-input>:nth-child(2)),.olx-row:has(>.ide-setting-input :is(input:not([type=checkbox]):not([type=radio]),textarea)){flex-wrap:wrap}
.olx-row:has(>.ide-setting-input>:nth-child(2))>.ide-setting-input,.olx-row:has(>.ide-setting-input :is(input:not([type=checkbox]):not([type=radio]),textarea))>.ide-setting-input{flex:1 1 100%;justify-content:flex-start;margin:4px 0 0}
.olx-row .ide-setting-input :is(input:not([type=checkbox]):not([type=radio]),textarea){flex:1 1 14em;min-width:10em;max-width:28em}`;
/** One row in the Settings dialog's own markup: title, description, control on the right. */
export function settingRow({ id, title, description = '', control }) {
  if (document.getElementById?.('olx-row-style') === null) document.head.append(Object.assign(document.createElement('style'), { id: 'olx-row-style', textContent: STYLE }));
  const row = document.createElement('div'); row.className = 'ide-setting olx-row'; row.id = 'setting-' + id;
  const text = document.createElement('div'), label = document.createElement('label'), small = document.createElement('div');
  label.className = 'ide-setting-title'; label.textContent = title; label.htmlFor = id; small.className = 'ide-setting-description'; small.textContent = description;
  const right = document.createElement('div'); right.className = 'ide-setting-input'; if (control.role === 'switch' && control.type === 'checkbox') right.classList.add('form-switch'); // Bootstrap draws a bare checkbox as a square
  control.id = id; right.append(control);
  text.append(label, small); row.append(text, right);
  return { row, describe: value => { small.textContent = value; } };
}
