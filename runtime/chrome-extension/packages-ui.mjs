// SPDX-License-Identifier: AGPL-3.0-only
// TEX-PKG: Settings › Packages (package list, what this project needs, installed packages) and the "Install missing
// packages" button on a failed compile. Every download is a click here; nothing installs on open, import or join.
import { settingRow } from './this-computer.mjs';
import * as store from './packages/store.mjs';
import { fromSources, fromLog, hintText } from './packages/detect.mjs';

const node = (tag, props = {}, ...children) => { const element = document.createElement(tag); for (const [k, v] of Object.entries(props)) k.startsWith('data-') ? element.setAttribute(k, v) : (element[k] = v); element.append(...children.filter(c => c !== null && c !== undefined)); return element; };
const button = (label, onclick, primary = false) => node('button', { type: 'button', className: `btn ${primary ? 'btn-primary' : 'btn-secondary'} btn-sm`, textContent: label, onclick });
const kb = bytes => bytes < 1024 * 1024 ? `${Math.max(1, Math.round(bytes / 1024))} KB` : `${(bytes / 1048576).toFixed(1)} MB`;
// SIZE-02 (a): the remembered choice for new downloads ('cache' | 'offline'; absent = ask each time). A preference, not project data.
const DEFAULT_KEY = 'olx-package-keep';
const remembered = () => { try { const v = localStorage.getItem(DEFAULT_KEY); return store.KEEP.includes(v) ? v : null; } catch { return null; } };
const remember = v => { try { v ? localStorage.setItem(DEFAULT_KEY, v) : localStorage.removeItem(DEFAULT_KEY); } catch { /* applies to this download only */ } };
const KEEP_LABEL = { cache: 'Cache', offline: 'Offline' };
let radioGroup = 0;
/** Radio buttons for one choice; onchange(value) may throw, which puts the previous choice back. */
function choice(label, options, value, onchange) {
  const name = `olx-keep-${++radioGroup}`, group = node('span', { role: 'radiogroup', ariaLabel: label, className: 'olx-keep-choice' });
  for (const [v, text] of options) { const input = node('input', { type: 'radio', name, value: v, checked: v === value }); input.onchange = () => onchange(v); group.append(node('label', {}, input, ' ' + text), ' '); }
  return group;
}
const LABEL = { project: 'in this project', bundled: 'included with the compiler', installed: 'installed', missing: 'missing', unsupported: 'not available here', unknown: 'unknown' };

export async function packageRows(context) {
  const note = node('p', { className: 'olx-computer-note', role: 'status', id: 'olx-packages-status' });
  const listRow = settingRow({ id: 'packages-catalog', title: 'TeX Live package list', description: '', control: node('div') });
  const needsRow = settingRow({ id: 'packages-needed', title: 'This project needs', description: '', control: node('div') });
  const installedRow = settingRow({ id: 'packages-installed', title: 'Installed in this browser', description: '', control: node('div') });
  const defaultRow = settingRow({ id: 'packages-default-keep', title: 'New libraries a compile needs', description: 'Cache: kept, and removed automatically (oldest first) when cached libraries pass 512 MB or the browser runs short of space; a compile downloads them again when needed. Offline: kept until you remove it, so compiles work without a connection.', control: node('div') });
  const tex = await import('/extension/lan-compile-ui.mjs').then(m => m.chosenTex()).catch(() => null);   // TEX-PKG-03
  installedRow.describe(`Active for this browser’s compiler${tex ? ` and for this computer’s TeX installation ${tex} when it helps compile for the group (copied into each job’s private folder, never into the installation)` : ''}, for every project; not shared with collaborators.`);
  const needs = node('ul', { className: 'olx-package-list', ariaLabel: 'Package requirements' }), have = node('ul', { className: 'olx-package-list', ariaLabel: 'Installed packages' });
  let controller = null;
  const busy = (label, run) => async () => {
    if (controller) return; controller = new AbortController(); const cancel = button('Cancel', () => controller?.abort());
    note.replaceChildren(label + ' ', cancel);
    try { await run(controller.signal, text => { note.replaceChildren(text + ' ', cancel); }); note.textContent = ''; }
    catch (error) { note.replaceChildren(error.message + ' ', button('Retry', busy(label, run))); }
    finally { controller = null; await refresh(); }
  };
  const refreshList = busy('Downloading the package list…', (signal, progress) => store.refreshCatalog({ signal, progress }));

  async function refresh() {
    const cat = await store.catalog().catch(() => null);
    listRow.describe(cat ? `Downloaded ${new Date(cat.fetchedAt).toLocaleString()} from ${new URL(cat.mirror).host}; signature checked with the TeX Live key.` : 'Not downloaded yet. Refresh downloads it (about 3 MB) from a CTAN mirror.');
    listRow.row.querySelector('.ide-setting-input').replaceChildren(button(cat ? 'Refresh' : 'Download list', refreshList));
    const wanted = [...fromSources(context.sources()), ...fromLog(context.compileLog())];
    const rows = await store.resolve(wanted, new Set(context.sources().map(s => s.path)));
    const missing = rows.filter(r => r.state === 'missing');
    needsRow.describe(rows.length ? `${rows.length} file${rows.length === 1 ? '' : 's'} from \\usepackage, \\documentclass and the last compile log. Source scanning is a hint: macros can load other files.` : 'No package requirements found in the sources or the last compile log.');
    needs.replaceChildren(...rows.map(r => node('li', { 'data-state': r.state }, node('code', { textContent: r.file }), ` — ${LABEL[r.state]}`,
      r.package && r.state !== 'missing' ? ` (${r.package}${r.revision ? ' r' + r.revision : ''})` : null, r.reason ? `: ${r.reason}` : null,
      r.state === 'missing' ? ` — package ${r.package}${r.install.length > 1 ? ` with ${r.install.length - 1} dependenc${r.install.length === 2 ? 'y' : 'ies'}` : ''}, ${kb(r.bytes)}, licence ${r.license} ` : null,
      r.state === 'missing' ? confirmInstall([r.package], r) : null)));
    needsRow.row.querySelector('.ide-setting-input').replaceChildren(missing.length > 1 ? confirmInstall([...new Set(missing.map(r => r.package))], { install: [...new Set(missing.flatMap(r => r.install))], bytes: missing.reduce((s, r) => s + r.bytes, 0) }, 'Install all missing') : node('span'));
    const list = await store.installed();
    const total = keep => list.filter(p => p.keep === keep).reduce((s, p) => s + p.size, 0);
    installedRow.row.querySelector('.ide-setting-input').replaceChildren(node('span', { textContent: `Cache ${kb(total('cache'))} · Offline ${kb(total('offline'))}` }),
      button('Clear cache', busy('Clearing the cache…', async () => { const gone = await store.evict({ all: true, compiling: context.compiling() }); if (context.compiling()) throw Error('A compile is running; try again when it finishes'); return gone; })));
    defaultRow.row.querySelector('.ide-setting-input').replaceChildren(choice('New libraries a compile needs', [['ask', 'Ask each time'], ['cache', 'Cache'], ['offline', 'Offline']], remembered() ?? 'ask', v => remember(v === 'ask' ? null : v)));
    have.replaceChildren(...list.map(p => node('li', {}, node('code', { textContent: p.name }), ` r${p.revision}, ${kb(p.size)}, licence ${p.license} `,
      choice(`Keep ${p.name}`, [['cache', 'Cache'], ['offline', 'Offline']], p.keep, keep => busy(`Setting ${p.name} to ${KEEP_LABEL[keep]}…`, () => store.setKeep(p.name, keep))()), ' ',
      p.hasPrevious ? button('Previous version', busy(`Switching ${p.name} back…`, () => store.rollback(p.name))) : null, ' ',
      button('Remove', async () => {
        if (p.neededBy.length && !confirm(`${p.neededBy.join(', ')} depend${p.neededBy.length === 1 ? 's' : ''} on ${p.name}. Projects using them will stop compiling. Remove anyway?`)) return;
        await busy(`Removing ${p.name}…`, () => store.uninstall(p.name, { compiling: context.compiling() }))();
      }))));
    if (!list.length) have.replaceChildren(node('li', { textContent: 'Nothing installed yet.' }));
  }
  /** Install button that first shows the exact set, size and licences, then needs a second click. */
  function confirmInstall(names, plan, label = 'Install') {
    const wrap = node('span');
    const go = keep => busy(`Installing ${names.join(', ')}…`, (signal, progress) => store.install(names, { signal, progress, keep }));
    const ask = () => {
      const saved = remembered(), cancel = button('Cancel', () => wrap.replaceChildren(button(label, ask))), text = `Install ${plan.install.join(', ')} (${kb(plan.bytes)} download)? `;
      if (saved) return wrap.replaceChildren(text, button(`Confirm install (${KEEP_LABEL[saved]})`, go(saved), true), ' ', cancel, ' (change under New libraries a compile needs)');
      const keepIt = node('input', { type: 'checkbox' }), pick = keep => () => { if (keepIt.checked) remember(keep); return go(keep)(); };
      wrap.replaceChildren(text, button('Cache', pick('cache'), true), ' ', button('Download for offline', pick('offline')), ' ', node('label', {}, keepIt, ' Remember my choice'), ' ', cancel);
    };
    wrap.append(button(label, ask)); return wrap;
  }
  await refresh();
  return [note, listRow.row, needsRow.row, node('div', { className: 'ide-setting' }, needs), installedRow.row, node('div', { className: 'ide-setting' }, have), defaultRow.row];
}

/** After a compile: `log` of a failure that names missing files gets a button that opens Settings › Packages; null clears it. */
export async function compileHint(log) {
  document.getElementById('olx-package-hint')?.remove();
  const files = log ? fromLog(log) : []; if (!files.length) return;
  const rows = await store.resolve(files), text = hintText(rows); if (!text) return; // only what can be installed: an unknown file (often the project's own) is a source error
  const status = document.querySelector('#local-status'); if (!status) return;
  status.after(node('button', { type: 'button', id: 'olx-package-hint', className: 'btn btn-primary btn-sm', textContent: text, title: `${files.join(', ')} not found; opens Settings › Packages, where nothing installs until you confirm`,
    onclick: async () => {
      const settings = [...document.querySelectorAll('button')].find(b => (b.getAttribute('aria-label') ?? b.textContent).trim() === 'Settings'); settings?.click();
      for (let i = 0; i < 40 && !document.getElementById('ide-settings-tabs-tab-packages'); i++) await new Promise(r => setTimeout(r, 50));
      document.getElementById('ide-settings-tabs-tab-packages')?.click();
    } }));
}
