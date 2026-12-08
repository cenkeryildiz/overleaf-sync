// SPDX-License-Identifier: AGPL-3.0-only
// AG-04: compile, look at a page, and move between source and PDF. It reuses the editor's compile, PDF.js and navigation; it
// compiles approved text only, because waiting suggestions are never in the source.
const refuse = message => { throw Error(message); };
const only = (args, ...names) => Object.keys(args).every(name => names.includes(name)) || refuse('Unknown argument');
const LOG_TAIL = 2000, MAX_ERRORS = 30, WIDTH = 1100, MAX_IMAGE = 4_000_000, MAX_PAGE_TEXT = 20_000;

/** Errors of a TeX log with the project file and line where TeX gives them. A file outside the project is left out. */
export function logErrors(log, paths) {
  const known = new Set(paths), clean = path => { const name = path.replace(/^\.\//, ''); return known.has(name) ? name : [...known].find(path => name.endsWith('/' + path)); };
  const found = [], open = [], lines = log.split('\n');
  const add = error => { if (found.length < MAX_ERRORS && !found.some(old => old.message === error.message && old.line === error.line && old.file === error.file)) found.push(error); };
  for (let index = 0; index < lines.length; index++) {
    const direct = lines[index].match(/^(\S[^:]*\.\w+):(\d+): (.+)$/);
    if (direct) { add({ ...(clean(direct[1]) ? { file: clean(direct[1]), line: Number(direct[2]) } : {}), message: direct[3] }); continue; }
    if (lines[index].startsWith('!  ==> Fatal error')) continue; // follows the real error
    if (lines[index].startsWith('! ')) {
      let line; for (let next = index + 1; next < Math.min(lines.length, index + 12) && !lines[next].startsWith('! '); next++) { const at = lines[next].match(/^l\.(\d+)/); if (at) { line = Number(at[1]); break; } }
      const file = open.findLast(name => name !== null);
      add({ ...(file && line ? { file, line } : {}), message: lines[index].slice(2) }); continue;
    }
    if (/^l\.\d+/.test(lines[index])) { index++; continue; } // quoted source: its parentheses are not TeX's
    for (const mark of lines[index].matchAll(/\((\.{0,2}\/?[^\s()]*)|\)/g)) if (mark[0] === ')') open.pop(); else open.push(clean(mark[1]) ?? null);
  }
  return found;
}

/** The TeX log of the last run only: the compiler's output repeats every run, with its own wrapper text. */
export function lastLog(log) {
  const at = log.lastIndexOf('\nLOG:\n'); if (at < 0) return log;
  const body = log.slice(at + 6), end = body.indexOf('\n==\n'); return end < 0 ? body : body.slice(0, end);
}

async function compile(context, args, signal) {
  only(args); const { ok, message, log } = await context.compile(signal);
  const errors = ok ? [] : logErrors(log, context.list().map(file => file.path));
  return { success: ok, ...(ok ? {} : { message: errors.length ? 'LaTeX errors in the source; see errors.' : message, errors, log_tail: lastLog(log).slice(-LOG_TAIL).toWellFormed() }), note: 'Suggestions still waiting for approval are not in this PDF.' };
}

async function viewPdf(context, args, signal) {
  only(args, 'page'); const number = args.page ?? 1;
  if (!Number.isSafeInteger(number) || number < 1) refuse('Invalid page');
  const pdf = await context.pdf(); if (!pdf) refuse('There is no compiled PDF yet. Compile first.');
  const pdfjs = await import('/recovery/pdf.mjs'); pdfjs.GlobalWorkerOptions.workerSrc ||= '/recovery/pdf.worker.mjs';
  const loading = pdfjs.getDocument({ data: new Uint8Array(await pdf.blob.arrayBuffer()), isEvalSupported: false });
  try {
    const document_ = await loading.promise; if (number > document_.numPages) refuse(`The last page is ${document_.numPages}`);
    const page = await document_.getPage(number), viewport = page.getViewport({ scale: Math.min(3, WIDTH / page.getViewport({ scale: 1 }).width) });
    if (viewport.width * viewport.height > 16_000_000) refuse('This page is too large to show as an image');
    signal.throwIfAborted();
    const canvas = Object.assign(document.createElement('canvas'), { width: Math.ceil(viewport.width), height: Math.ceil(viewport.height) });
    const task = page.render({ canvasContext: canvas.getContext('2d'), viewport, background: '#fff' }), stop = () => task.cancel();
    signal.addEventListener('abort', stop); try { await task.promise; } finally { signal.removeEventListener('abort', stop); }
    let image = canvas.toDataURL('image/png'); if (image.length > MAX_IMAGE) image = canvas.toDataURL('image/jpeg', 0.85); canvas.width = 0;
    if (image.length > MAX_IMAGE) refuse('This page is too large to show as an image');
    const items = (await page.getTextContent()).items, text = items.map(item => (item.str ?? '') + (item.hasEOL ? '\n' : '')).join('');
    const size = page.getViewport({ scale: 1 }), comma = image.indexOf(',');
    return { image: image.slice(comma + 1), mime: image.slice(5, image.indexOf(';')), text: `Page ${number} of ${document_.numPages}, ${Math.round(size.width)} x ${Math.round(size.height)} points.${pdf.stale ? ' This PDF is older than the source.' : ''}\n${text.slice(0, MAX_PAGE_TEXT).toWellFormed()}${text.length > MAX_PAGE_TEXT ? '\n(The rest of this page\'s text is not included.)' : ''}` };
  } finally { await loading.destroy(); }
}

async function locate(context, args) {
  only(args, 'path', 'line', 'page', 'x', 'y');
  const source = args.path !== undefined || args.line !== undefined, place = args.page !== undefined || args.x !== undefined || args.y !== undefined;
  if (source === place) refuse('Give path and line, or page, x and y');
  if (source && (typeof args.path !== 'string' || !Number.isSafeInteger(args.line) || args.line < 1)) refuse('Invalid path or line');
  if (place && (!Number.isSafeInteger(args.page) || args.page < 1 || !Number.isFinite(args.x) || !Number.isFinite(args.y))) refuse('Invalid page position');
  const found = await context.locate(args); if (!found) refuse('No matching position');
  return found;
}
export const tools = { compile, view_pdf: viewPdf, locate };
