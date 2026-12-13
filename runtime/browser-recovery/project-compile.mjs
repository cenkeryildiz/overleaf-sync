// SPDX-License-Identifier: AGPL-3.0-only
import { BusyTexRunner, PdfLatex, XeLatex, LuaLatex } from './busytex-sdk.mjs';
export { navigation, forward, backward } from './synctex-parser.mjs';
/** The first error TeX reports in a log, with its source line when TeX gives one. */
export function texError(log) {
  const lines = String(log ?? '').split('\n'), at = lines.findIndex(line => line.startsWith('! ') && !line.startsWith('!  ==> Fatal'));
  if (at < 0) return null;
  const line = lines.slice(at + 1, at + 12).map(text => text.match(/^l\.(\d+)/)?.[1]).find(Boolean);
  return { message: lines[at].slice(2).replace(/\.$/, '').trim(), ...(line ? { line: Number(line) } : {}) };
}
export async function fingerprint(project, files) {
  const source = { main: project.main, compiler: project.compiler, resources: [...files].sort((a, b) => a.path.localeCompare(b.path)).map(file => ({ path: file.path, ...(typeof file.content === 'string' ? { content: file.content } : { data: file.data }) })) };
  return [...new Uint8Array(await crypto.subtle.digest('SHA-256', new TextEncoder().encode(JSON.stringify(source))))].map(b => b.toString(16).padStart(2, '0')).join('');
}
// SIZE-02 (b): an idle compiler holds its WebAssembly heap and the preloaded TeX tree (hundreds of MiB) and wasm memory cannot shrink, so the worker is terminated
// after this long without a compile; the next compile restarts it (about a second) and typing restarts it early (see warm()).
export const COMPILER_IDLE_MS = 60000;
const CATALOG = ['/recovery/busytex/texlive-recommended.js', '/recovery/busytex/texlive-extra.js'];
const MISSING_FILE = /^!pdfTeX error: .*cannot open|^! LaTeX Error: File `[^']+\.(?:cls|clo|def|fd|cfg|tex)' not found|^! Font .* not loadable/m;
export class LocalCompiler {
  runner; ready; carry; idle; tiers; busy = 0; progress = () => {};
  stop() { clearTimeout(this.idle); this.runner?.terminate(); this.runner = this.ready = undefined; }
  rest() { clearTimeout(this.idle); if (this.runner && !this.busy) this.idle = setTimeout(() => { if (!this.busy) this.stop(); }, COMPILER_IDLE_MS); }
  // Starts the one shared initialize (the SDK is unsafe to initialize concurrently); a failed start is retried by the next compile.
  warm() {
    const runner = this.runner ||= new BusyTexRunner({ busytexBasePath: '/recovery/busytex', engineMode: 'combined', initRetries: 0,
      preloadDataPackages: ['/recovery/busytex/texlive-basic.js'], catalogDataPackages: CATALOG,
      onDownloadProgress: p => this.progress(`Loading local compiler: ${Math.floor(p.percent)}%`) });
    const ready = this.ready ||= runner.initialize(true).then(() => performance.mark('compile:initialized'));
    ready.catch(() => { if (this.ready === ready) this.stop(); });
    this.rest();
    return ready;
  }
  async compile(project, resources, progress, signal) {
    if (signal.aborted) throw Error('Compilation canceled. Source files are retained.');
    performance.mark('compile:start'); // measurement only (OPT-01)
    this.progress = progress;
    let deadline, abort;
    clearTimeout(this.idle); this.busy++;
    try {
      return await Promise.race([(async () => {
        await this.warm(); const runner = this.runner;
        if (signal.aborted) throw Error('Compilation canceled');
        const files = resources.map(file => ({ path: file.path, content: file.content ?? Uint8Array.from(atob(file.data), c => c.charCodeAt(0)) }));
        const root = files.find(file => file.path === project.main);
        if (typeof root?.content !== 'string') throw Error('Main source is missing');
        const Tool = { pdflatex: PdfLatex, xelatex: XeLatex, lualatex: LuaLatex }[project.compiler];
        if (!Tool) throw Error('Unsupported compiler');
        // Auxiliary files from this project's previous compile let an unchanged structure finish in one pass; sources win.
        const key = [project.id, project.main, project.compiler, !!project.draft].join('\n');
        const carried = this.carry?.key === key ? this.carry.files.filter(file => !files.some(source => source.path === file.path)) : [];
        // draft (Overleaf's "Fast" compile mode): the same options Overleaf's own compile service passes, so images are drawn as boxes
        const input = project.draft ? '\\PassOptionsToPackage{draft}{graphicx}\\PassOptionsToPackage{draft}{graphics}' + root.content : root.content;
        const run = extra => new Tool(runner).compile({ input, mainTexPath: project.main, dataPackagesJs: this.tiers,
          additionalFiles: [...files.filter(file => file !== root), ...extra], rerun: true, shellEscape: false, remoteEndpoint: '', shellHandlerScripts: [] });
        let result = await run(carried);
        if (carried.length && !(result.success && result.pdf && result.synctex)) { this.carry = undefined; result = await run([]); }
        // TeX tiers are chosen from \usepackage lines only, so a file needed without one (itemize's TS1 bullet → cm-super-ts1.enc) can be
        // in a tier that was not loaded: retry once with every tier, and keep them for this session's later compiles.
        if (!result.success && !this.tiers && MISSING_FILE.test(result.log ?? '')) { this.tiers = CATALOG; this.carry = undefined; result = await run([]); }
        const carry = result.success ? result.logs?.at(-1)?.carry : null;
        this.carry = carry ? { key, files: Object.entries(carry).map(([path, content]) => ({ path, content })) } : undefined;
        performance.mark('compile:result');
        if (!result.success || !result.pdf || !result.synctex) { const first = texError(result.log); throw Object.assign(Error(first ? `LaTeX error${first.line ? ' on line ' + first.line : ''}: ${first.message}. The log on the right explains how to fix it; your files and previous PDF are retained.` : 'Compilation failed. A package, font or source may be unsupported. Your files and previous PDF are retained.'), { log: result.log, latex: !!first }); }
        return result;
      })(), new Promise((_, reject) => {
        abort = () => { this.stop(); reject(Error('Compilation canceled. Source files are retained.')); };
        signal.addEventListener('abort', abort, { once: true });
        deadline = setTimeout(() => { this.stop(); reject(Error('Compilation exceeded two minutes. Source files are retained.')); }, 120000);
      })]);
    } catch (error) { this.stop(); throw error; }
    finally { clearTimeout(deadline); signal.removeEventListener('abort', abort); this.busy--; this.rest(); }
  }
}
