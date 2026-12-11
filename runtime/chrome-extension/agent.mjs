// SPDX-License-Identifier: AGPL-3.0-only
// AG-02: the tab's side of agent access, for this tab and this project only. Off until start(); a reload or closing the tab ends it.
// The native helper (agent/) forwards calls from this computer's AI agents; nothing outside READ, the suggestion tools and the PDF tools is answered.
// Project text goes only into an answer: never into storage, settings or logs.
import { run } from './core.mjs';
// RC-06: the tool allow-list, the argument checks and the agent's name are latex-core policy (runtime/core/src/policy/agent.rs); the native helper applies the same ones.
const HOST = 'com.cenker.latex_local', PAGE = 100_000, MAX_LINES = 2000, SEARCH_MS = 2000, MAX_ACTIVE = 8;
const HINT = 'Run "Install LaTeX Local" in the extension folder once, then quit and reopen Chrome.';
const refuse = message => { throw Error(message); };

/** The token a later change must name: it stands for exactly this text. */
export async function version(text) {
  const digest = await crypto.subtle.digest('SHA-256', new TextEncoder().encode(text));
  return [...new Uint8Array(digest, 0, 8)].map(byte => byte.toString(16).padStart(2, '0')).join('');
}

function search(context, args, signal) {
  const files = context.sources().filter(file => typeof file.content === 'string' && (args.path === undefined || file.path === args.path)).map(file => ({ path: file.path, text: file.content }));
  if (args.path !== undefined && !files.length) refuse('No such text file');
  return new Promise((resolve, reject) => {
    const worker = new Worker('/extension/agent-search.mjs', { type: 'module' });
    const end = (settle, value) => { clearTimeout(timer); signal.removeEventListener('abort', stop); worker.terminate(); settle(value); };
    const stop = () => end(reject, Error('Canceled'));
    const timer = setTimeout(() => end(reject, Error('The search took too long; use a simpler pattern or name one file')), SEARCH_MS);
    signal.addEventListener('abort', stop);
    worker.onmessage = ({ data }) => data.error ? end(reject, Error(data.error)) : end(resolve, data.result);
    worker.onerror = event => { event.preventDefault(); end(reject, Error('Search failed')); };
    worker.postMessage({ files, query: args.query, regex: !!args.regex, ignoreCase: !!args.ignore_case });
  });
}

/** Lines from_line..to_line with their numbers, at most one page; the heading names where to continue (read_file and read_checkpoint_file). */
export function numbered(text, args, label) {
  const lines = text.split('\n'), from = args.from_line ?? 1, last = Math.min(args.to_line ?? lines.length, lines.length);
  if (from > last) refuse(`The file has ${lines.length} lines`);
  const out = []; let size = 0, at = from;
  for (; at <= last && out.length < MAX_LINES && (!out.length || size + lines[at - 1].length <= PAGE); at++) { out.push(`${at}\t${lines[at - 1]}`); size += lines[at - 1].length; }
  return `${label}, lines ${from}-${at - 1} of ${lines.length}${at <= last ? `; continue with from_line ${at}` : ''}\n${out.join('\n')}`;
}

const READ = {
  list_projects(context) { return context.info(); },
  list_files(context) { return { files: context.list() }; },
  async read_file(context, args) {
    if (typeof args.path === 'string') await context.refresh(args.path);
    const text = typeof args.path === 'string' ? context.text(args.path) : undefined;
    if (typeof text !== 'string') refuse('No such text file');
    return numbered(text, args, `${args.path} version ${await version(text)}`);
  },
  async search(context, args, signal) {
    await context.refresh(args.path);
    return search(context, args, signal);
  },
  get_cursor(context) { return context.cursor() ?? refuse('No file is open in the editor'); },
  // TEMPORARY (two-Mac tests only, branch work/agent-chat-temp-20261211, never merged): the agents on each Mac read and send the room chat.
  read_chat(context, args) {
    const chat = (context.chat() ?? refuse('This project is not shared, so there is no room chat')).view().chat, since = args.since ?? 0;
    return { messages: chat.map((m, i) => ({ n: i + 1, by: m.by, at: new Date(m.at).toISOString(), text: m.text })).filter(m => m.n > since).slice(-100), last: chat.length };
  },
  send_chat(context, args, _, { agent }) {
    (context.chat() ?? refuse('This project is not shared, so there is no room chat')).submit({ k: 'chat', text: `[${agent}] ${args.text}` });
    return { sent: true };
  },
};

/** `blocked()` gives the reason agents may not use this project now, or nothing. It is asked before and after every call. */
export function createAgent(context, { blocked, tools = {}, onState = () => {}, connect = name => chrome.runtime.connectNative(name) }) {
  let port = null, state = { on: false }; const calls = new Map();
  const set = next => { state = next; onState(state); };
  const finish = error => {
    const closing = port; port = null;
    for (const call of calls.values()) call.abort();
    calls.clear();
    closing?.disconnect(); // the helper ends and its socket goes with it
    set({ on: false, ...(error ? { error } : {}) });
  };
  async function answer(mine, { id, client, agent: called, tool, args }) {
    const agent = run('policy.agentName', { name: String(called) }); // it travels in the shared log
    const reply = body => { if (port === mine && calls.delete(id)) { try { mine.postMessage({ id, ...body }); } catch { finish('The agent connection ended'); } } };
    const control = new AbortController();
    if (calls.size >= MAX_ACTIVE) { calls.set(id, control); return reply({ error: 'Too many requests at once' }); }
    calls.set(id, control); set({ ...state, agent, tool, busy: calls.size });
    try {
      const allowed = async () => { const reason = await blocked(); if (reason) refuse(reason); };
      await allowed(); control.signal.throwIfAborted();
      const known = run('policy.agentTool', { tool }) && (Object.hasOwn(READ, tool) ? READ[tool] : Object.hasOwn(tools, tool) ? tools[tool] : null) || refuse('Unknown tool');
      run('policy.agentArgs', { tool, args }); // refuses unknown or oversized arguments before any tool runs
      const result = await known(context, args, control.signal, { client, agent });
      await allowed(); // access may have ended while the answer was prepared
      reply({ result });
    } catch (error) { reply({ error: String(error?.message ?? 'Failed').slice(0, 500) }); }
    if (port === mine) set({ ...state, busy: calls.size });
  }
  return {
    get state() { return state; },
    async start() {
      if (port) return;
      const reason = await blocked(); if (reason) refuse(reason);
      if (port) return;
      return new Promise((resolve, reject) => {
        let mine; try { mine = port = connect(HOST); } catch { port = null; return reject(Error('The agent helper is not available. ' + HINT)); }
        // The one helper serves several purposes: the first message makes this connection the agent bridge (native/src/route.rs).
        mine.onDisconnect.addListener(() => {
          void globalThis.chrome?.runtime?.lastError; // Chrome reports a missing host here; reading it acknowledges it
          const error = state.on ? 'The agent connection ended' : 'The agent helper is not available. ' + HINT;
          if (port === mine) { port = null; finish(error); }
          reject(Error(error));
        });
        mine.onMessage.addListener(message => {
          if (port !== mine) return;
          if (message?.ev === 'ready') { set({ on: true, busy: 0 }); resolve(); }
          else if (message?.ev === 'error') { const error = String(message.error).slice(0, 200); finish(error); reject(Error(error)); }
          else if (message?.ev === 'cancel') { calls.get(message.id)?.abort(); calls.delete(message.id); set({ ...state, busy: calls.size }); }
          else if (message?.ev === 'call' && Number.isSafeInteger(message.id) && message.args && typeof message.args === 'object') void answer(mine, message);
        });
        try { mine.postMessage({ op: 'agent_serve' }); } catch { port = null; reject(Error('The agent helper is not available. ' + HINT)); }
      });
    },
    stop: () => { if (port) finish(); },
  };
}

/** The one agent connection of this tab, its Settings row and its toolbar chip. Suggestions load with it. */
let mine = null;
async function agentOf(context) {
  if (mine) return mine;
  const { button } = globalThis.overleafOfflineToolbar, suggestions = await context.suggestions(), pdf = await import('./agent-pdf.mjs'), saved = await import('./agent-history.mjs');
  const chip = button({ className: 'olx-icon-only olx-agent-on', iconName: 'auto_awesome', ariaLabel: 'Agent access is on. Turn it off', onClick: () => agent.stop() });
  chip.hidden = true; context.chip(chip);
  const say = document.createElement('span'); say.setAttribute('role', 'status'); say.className = 'olx-hidden'; chip.after(say);
  const listeners = new Set();
  const agent = createAgent(context, { blocked: context.blocked, tools: { ...suggestions.tools, ...pdf.tools, ...saved.tools }, onState: state => {
    if (chip.hidden === state.on) say.textContent = state.on ? 'Agent access is on' : 'Agent access is off';
    chip.hidden = !state.on; chip.dataset.busy = String(!!state.busy);
    chip.title = !state.on ? '' : `Agent access is on${state.agent ? `. Last: ${state.agent}` : ''}. Click to turn off.`;
    for (const listener of listeners) listener(state);
  } });
  context.onShared(async () => { if (agent.state.on && (context.blockedNow() || await context.blocked())) agent.stop(); });
  return mine = { agent, listeners };
}
export async function computerRows(context) {
  const { settingRow } = await import('./this-computer.mjs');
  const control = document.createElement('button'); control.type = 'button'; control.className = 'olx-switch'; control.setAttribute('role', 'switch');
  const about = 'AI agents on this computer (Claude Code, Codex, VS Code) can read this project and suggest edits. Nothing changes until you approve it. What an agent reads goes to its own provider. Turns off when this tab closes or reloads.';
  const { row, describe } = settingRow({ id: 'agent-access', title: 'Agent access for this project', description: about, control }); control.setAttribute('aria-label', 'Agent access for this project');
  const show = async (state, note) => { control.setAttribute('aria-checked', String(!!state.on)); const reason = state.on ? '' : note ?? state.error ?? await context.blocked(); describe(reason ? `${about} — ${reason}` : about); };
  show({ on: false });
  const { agent, listeners } = await agentOf(context); show(agent.state);
  const listen = state => { if (row.isConnected) show(state); else listeners.delete(listen); };
  control.addEventListener('click', async () => {
    listeners.add(listen); control.disabled = true;
    try { if (agent.state.on) agent.stop(); else await agent.start(); show(agent.state); } catch (error) { show(agent.state, error.message); } finally { control.disabled = false; }
  });
  return [row];
}
