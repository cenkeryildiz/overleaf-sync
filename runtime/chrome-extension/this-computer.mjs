// SPDX-License-Identifier: AGPL-3.0-only
// The Settings dialog's row markup shared by every topic (settings-dialog.mjs builds the tabs and routes the rows of cells-ui, lan-compile-ui,
// agent, packages-ui and github-ui to them). A row module exports `computerRows(context)` (or `packageRows`/`githubRows`) built with `settingRow`.

/** One row in the Settings dialog's own markup: title, description, control on the right. */
export function settingRow({ id, title, description = '', control }) {
  const row = document.createElement('div'); row.className = 'ide-setting'; row.id = 'setting-' + id;
  const text = document.createElement('div'), label = document.createElement('label'), small = document.createElement('div');
  label.className = 'ide-setting-title'; label.textContent = title; label.htmlFor = id; small.className = 'ide-setting-description'; small.textContent = description;
  const right = document.createElement('div'); right.className = 'ide-setting-input'; control.id = id; right.append(control);
  text.append(label, small); row.append(text, right);
  return { row, describe: value => { small.textContent = value; } };
}
