// SPDX-License-Identifier: AGPL-3.0-only
// GH-09: the editor's Settings dialog by topic. Left tabs: Editor, Compiler, Network sharing, GitHub, AI access, Python & R, Advanced; a search box
// on top filters every setting by its label across all tabs; each setting carries a scope tag (this project / this computer / everyone in the session).
// The dialog's own tabs stay React's and are never moved: the topics only decide which panes are shown together. Editor shows the dialog's Editor,
// Spelling and language, References and Appearance panes; Compiler shows its Compiler pane above our TeX and package rows. Our rows still come
// from the same modules, with the same behaviour and storage (`computerRows`, `packageRows`, `githubRows`); this file only routes them to a topic.
import { settingRow } from './this-computer.mjs';

const PREFIX = 'ide-settings-tabs-tab-', PANE = 'ide-settings-tabs-tabpane-';
const EDITOR = ['editor', 'spelling_and_language', 'references', 'appearance']; // native panes shown together under Editor (their own tabs are hidden)
const SCOPE = { project: 'This project', computer: 'This computer', session: 'Everyone in the session' };
// Where a setting applies, by topic pane (default) and by row (exceptions). The dialog's own settings are saved in the open project's record.
const PANE_SCOPE = { packages: 'computer', sharing: 'computer', 'this-computer': 'computer', advanced: 'computer' };
const ROW_SCOPE = { 'setting-computer-project-consent': 'project', 'setting-packages-needed': 'project', 'setting-olx-help-compile': 'session',
  'setting-github-account': 'computer', 'setting-github-people': 'session', 'setting-github-transfer': 'session' };

/** Row sources: the modules that already build rows. `topic(row)` says which tab a row belongs to; `name` titles the row shown if the module cannot load. */
const SOURCES = {
  compile: { name: 'TeX installation and shared compiling', url: '/extension/lan-compile-ui.mjs', rows: m => m.computerRows(), topic: row => row.id === 'setting-olx-tex-choice' ? 'packages' : 'sharing' },
  packages: { name: 'Packages', url: '/extension/packages-ui.mjs', rows: (m, context) => m.packageRows(context), topic: () => 'packages' },
  github: { name: 'GitHub storage', url: '/extension/github-ui.mjs', rows: (m, context) => m.githubRows(context), topic: () => 'github' },
  agent: { name: 'Agent access', url: '/extension/agent.mjs', rows: (m, context) => m.computerRows(context), topic: () => 'agents' },
  research: { name: 'Python, R and Jupyter', url: '/extension/cells-ui.mjs', rows: (m, context) => m.computerRows(context), topic: () => 'this-computer' },
  format: { name: 'Settings format', rows: (_, context) => advancedRows(context), topic: () => 'advanced' },
};
/** Our tabs, in order, after the dialog's Editor tab. `native`: dialog panes shown above the rows; `heading` titles the rows when they follow native panes. */
const TOPICS = [
  { id: 'packages', label: 'Compiler', symbol: 'picture_as_pdf', native: ['compiler'], heading: 'TeX and packages', sources: ['compile', 'packages'] },
  { id: 'sharing', label: 'Network sharing', symbol: 'group', sources: ['compile'] },
  { id: 'github', label: 'GitHub', symbol: 'cloud', sources: ['github'] },
  { id: 'agents', label: 'AI access', symbol: 'auto_awesome', sources: ['agent'] },
  { id: 'this-computer', label: 'Python & R', symbol: 'terminal', sources: ['research'] },
  { id: 'advanced', label: 'Advanced', symbol: 'tune', sources: ['format'] },
];

const el = (tag, props = {}, ...children) => { const node = Object.assign(document.createElement(tag), props); node.append(...children); return node; };
const STYLE = `.olx-settings-search{position:sticky;top:0;z-index:2;padding:0 0 10px;background:var(--bs-modal-bg,#fff)}
.olx-settings-search input{width:100%}.olx-settings-search-status{margin:4px 0 0;font-size:12px;color:var(--content-secondary,#495365);min-height:1em}
.olx-scope{display:inline-block;margin:2px 0 2px 8px;padding:0 7px;border:1px solid var(--border-primary,#c9ccd1);border-radius:9px;font-size:11px;line-height:16px;color:var(--content-secondary,#495365)}
.olx-pane-title{margin:18px 0 8px;font-size:16px;font-weight:600}[data-olx-hide]{display:none!important}
.ide-settings-tab-content,.ide-settings-tab-nav{overscroll-behavior:contain}`; // scrolling past the end of the list must not scroll the editor behind

/** Settings row for the helper's saved-settings format (Advanced): read-only, it only reports what the helper did with the saved record. */
async function advancedRows(context) {
  const row = settingRow({ id: 'settings-format', title: 'Settings format', control: el('span') });
  const SAFE = 'AI access, Python & R, TeX choices and sharing helper settings stay on this computer and start off; nothing synced or shared can turn them on.';
  let host = context.host, own = null; if (!host) { own = host = (await import('/extension/lan-compile.mjs')).texHost(); }
  try {
    const { settings } = await host.status();
    row.describe(!settings ? `This computer’s helper is older than the settings format. ${SAFE}`
      : settings.state === 'migrated' ? `Format ${settings.version}. The saved settings were upgraded just now; every value and permission was kept. ${SAFE}`
      : settings.state === 'newer' ? `Saved by a newer version (format ${settings.version}). They are left untouched. ${SAFE}`
      : settings.state === 'kept' ? `The saved settings could not be upgraded (unreadable or interrupted), so the previous values are kept unchanged. ${SAFE}`
      : `Format ${settings.version}. ${settings.state === 'none' ? 'Nothing is saved on this computer yet.' : 'Up to date.'} ${SAFE}`);
  } catch (error) { row.describe(error.lost ? 'Needs the LaTeX Local helper: double-click "Install LaTeX Local" in the extension folder, then quit and reopen Chrome.' : error.message); }
  finally { own?.close(); }
  return [row.row];
}

/** Rebuilds the open Settings dialog by topic (idempotent; cheap when the dialog is absent). Nothing is loaded or contacted until a tab or the search needs it. */
export function install(context) {
  const nav = document.querySelector('.ide-settings-tab-nav'), content = document.querySelector('.ide-settings-tab-content');
  if (!nav || !content || document.getElementById('olx-settings-search')) return;
  if (!document.getElementById('olx-settings-style')) document.head.append(el('style', { id: 'olx-settings-style', textContent: STYLE }));
  const nativeTab = key => document.getElementById(PREFIX + key), nativePane = key => document.getElementById(PANE + key);
  const keyOf = tab => tab.id.slice(PREFIX.length);
  const grouped = nativeTab('editor') ? [...EDITOR.slice(1), 'compiler'] : []; // an unfamiliar dialog is left as it is, with our tabs added at the end

  // ---- tabs and panes
  for (const topic of TOPICS) {
    const tab = el('button', { type: 'button', id: PREFIX + topic.id, className: 'ide-settings-tab-link ide-settings-tab-link-button nav-link', tabIndex: -1 });
    tab.setAttribute('role', 'tab'); tab.setAttribute('aria-controls', PANE + topic.id); tab.setAttribute('aria-selected', 'false'); tab.dataset.olxTopic = topic.id;
    const icon = el('span', { className: 'material-symbols ide-settings-tab-link-icon', translate: false, textContent: topic.symbol }); icon.setAttribute('aria-hidden', 'true');
    tab.append(icon, el('span', { textContent: topic.label }), el('div', { className: 'flex-grow-1' }));
    const pane = el('div', { id: PANE + topic.id, className: 'tab-pane' }); pane.setAttribute('role', 'tabpanel'); pane.setAttribute('aria-labelledby', tab.id); pane.style.display = 'none';
    const section = el('div', { className: 'ide-settings-section' }); pane.append(section); content.append(pane);
    Object.assign(topic, { tab, pane, section, filled: null });
  }
  const tabs = TOPICS.map(topic => topic.tab), first = nav.querySelector('a.ide-settings-tab-link-anchor');
  if (nativeTab('editor')) nativeTab('editor').after(...tabs); else first ? first.before(...tabs) : nav.append(...tabs);
  for (const key of grouped) { // their panes move under Editor / Compiler; a title tells which setting group a stacked pane is
    const tab = nativeTab(key), pane = nativePane(key); if (tab) tab.style.display = 'none';
    if (pane && !pane.querySelector('.olx-pane-title')) pane.prepend(el('h3', { className: 'olx-pane-title', textContent: tab?.querySelector(':scope > span:last-of-type')?.textContent.trim() ?? key }));
  }
  for (const topic of TOPICS) if (topic.heading) topic.section.append(el('h3', { className: 'olx-pane-title', textContent: topic.heading }));

  // ---- search box
  const input = el('input', { id: 'olx-settings-search', type: 'search', className: 'form-control form-control-sm', placeholder: 'Search settings', autocomplete: 'off', spellcheck: false });
  input.setAttribute('aria-label', 'Search settings');
  const status = el('p', { className: 'olx-settings-search-status' }); status.setAttribute('role', 'status');
  const box = el('div', { className: 'olx-settings-search' }, input, status); box.setAttribute('role', 'search'); content.prepend(box);

  // ---- rows
  const sources = new Map(), load = topic => topic.filled ??= (async () => {
    const out = [];
    for (const name of topic.sources) {
      const source = SOURCES[name];
      if (!sources.has(name)) sources.set(name, (async () => { try { return { rows: await source.rows(source.url ? await import(source.url) : null, context) }; } catch (error) { return { error }; } })());
      const { rows, error } = await sources.get(name);
      out.push(...(error ? [settingRow({ id: `${topic.id}-${name}-unavailable`, title: source.name, description: error.message, control: el('span') }).row] : rows.filter(row => source.topic(row) === topic.id)));
    }
    topic.section.append(...out); tag();
  })();
  /** The scope tag after each setting's label (once). */
  function tag() {
    for (const row of content.querySelectorAll('.ide-setting')) {
      const label = row.querySelector('.ide-setting-title'); if (!label || row.querySelector('.olx-scope')) continue;
      const pane = row.closest('.tab-pane'), key = pane?.id.slice(PANE.length); if (key === 'project_notifications') continue;
      const scope = ROW_SCOPE[row.id] ?? PANE_SCOPE[key] ?? 'project';
      label.after(el('span', { className: 'olx-scope', textContent: SCOPE[scope] }));
    }
  }

  // ---- which panes show
  let current = null, query = '', token = 0; const suppressed = []; // `current`: our selected topic, else the dialog's own tab is selected
  const nativeActive = () => [...nav.querySelectorAll('[role=tab].active')].find(tab => !tab.dataset.olxTopic) ?? null;
  function view(key = nativeActive()?.id.slice(PREFIX.length)) {
    const shown = new Set((current ? [...(current.native ?? []).map(nativePane), current.pane] : (EDITOR.includes(key) ? EDITOR : [key]).map(nativePane)).filter(Boolean));
    tag();
    for (const mark of content.querySelectorAll('[data-olx-hide]')) mark.removeAttribute('data-olx-hide');
    const words = query.split(/\s+/).filter(Boolean); let found = 0;
    for (const pane of content.children) {
      if (pane === box) continue;
      if (!words.length) { pane.style.display = shown.has(pane) ? 'block' : 'none'; continue; }
      let any = false;
      for (const section of pane.querySelectorAll('.ide-settings-section')) {
        let sectionAny = false, keep = false; // titleless units (our lists, notes) follow the setting before them
        for (const unit of section.children) {
          if (unit.matches('.ide-settings-section-title, .olx-pane-title')) continue;
          const label = unit.querySelector('.ide-setting-title');
          if (label) keep = !unit.hidden && words.every(word => label.textContent.toLowerCase().includes(word)), found += keep ? 1 : 0;
          if (keep) sectionAny = true; else unit.setAttribute('data-olx-hide', '');
        }
        if (!sectionAny) section.setAttribute('data-olx-hide', ''); else any = true;
      }
      pane.style.display = any ? 'block' : 'none';
    }
    status.textContent = !words.length ? '' : found ? `${found} setting${found === 1 ? '' : 's'} found` : `No setting matches “${query}”`;
  }
  const clearSearch = () => { if (!query && !input.value) return; input.value = ''; query = ''; token++; };

  // ---- selecting a tab (the dialog's own tabs keep React's state; we only borrow their highlight while one of ours is selected)
  function select(topic) {
    clearSearch();
    for (const tab of nav.querySelectorAll('[role=tab].active')) if (!tab.dataset.olxTopic) { suppressed.push([tab, tab.tabIndex]); tab.classList.remove('active'); tab.setAttribute('aria-selected', 'false'); tab.tabIndex = -1; }
    for (const other of TOPICS) { const on = other === topic; other.tab.classList.toggle('active', on); other.tab.setAttribute('aria-selected', String(on)); other.tab.tabIndex = on ? 0 : -1; }
    current = topic; view(); load(topic).then(() => view());
  }
  function leave(key) { // a dialog tab was chosen: give back what we borrowed, React does the rest
    clearSearch();
    for (const [tab, index] of suppressed.splice(0)) { tab.classList.add('active'); tab.setAttribute('aria-selected', 'true'); tab.tabIndex = index; }
    for (const topic of TOPICS) { topic.tab.classList.remove('active'); topic.tab.setAttribute('aria-selected', 'false'); topic.tab.tabIndex = -1; }
    current = null; view(key); requestAnimationFrame(() => view());
  }
  nav.addEventListener('click', event => {
    const tab = event.target instanceof Element ? event.target.closest('[role=tab]') : null; if (!tab || !nav.contains(tab)) return;
    const topic = TOPICS.find(t => t.tab === tab); if (topic) select(topic); else leave(keyOf(tab));
  }, true);
  // Arrow keys, Home and End move between all visible tabs (the dialog's own handler cannot see ours) and select as they go, like its own tabs do.
  nav.addEventListener('keydown', event => {
    const tab = event.target instanceof Element ? event.target.closest('[role=tab]') : null; if (!tab || !/^(Arrow(Up|Down|Left|Right)|Home|End)$/.test(event.key)) return;
    const list = [...nav.querySelectorAll('[role=tab]')].filter(t => t.style.display !== 'none'), at = list.indexOf(tab); if (at < 0) return;
    const next = event.key === 'Home' ? list[0] : event.key === 'End' ? list.at(-1) : list[(at + (/Down|Right/.test(event.key) ? 1 : -1) + list.length) % list.length];
    event.preventDefault(); event.stopPropagation(); next.focus(); next.click();
  }, true);

  // ---- searching: every topic loads once, then rows are hidden or shown in place
  input.addEventListener('input', async () => {
    const mine = ++token; query = input.value.trim().toLowerCase();
    if (query) { status.textContent = 'Searching…'; await Promise.all(TOPICS.map(load)); if (mine !== token) return; }
    view();
  });
  input.addEventListener('keydown', event => { if (event.key === 'Escape' && input.value) { event.preventDefault(); event.stopPropagation(); input.value = ''; input.dispatchEvent(new Event('input')); } }); // Escape clears first, then closes the dialog

  // ---- first view: a dialog opened on a pane that now lives under another tab goes to that tab
  const start = nativeActive()?.id.slice(PREFIX.length);
  if (start === 'compiler') TOPICS[0].tab.click(); else if (grouped.includes(start)) nativeTab('editor').click(); else view(start);
}
