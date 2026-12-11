// SPDX-License-Identifier: MIT
// Keep JSONC comments/formatting outside the exact four settings we change.
export function jsonView(text) {
  const out = text.split(''); let quoted = false;
  for (let i = 0; i < out.length; i++) {
    if (quoted) { if (out[i] === '\\') i++; else if (out[i] === '"') quoted = false; continue; }
    if (out[i] === '"') { quoted = true; continue; }
    if (out[i] === '/' && out[i+1] === '/') {
      while (i < out.length && !/[\r\n]/.test(out[i])) out[i++] = ' '; i--; continue;
    }
    if (out[i] === '/' && out[i+1] === '*') {
      const end = text.indexOf('*/', i+2); if (end < 0) throw Error('Unclosed settings comment');
      while (i <= end+1) { if (!/[\r\n]/.test(out[i])) out[i] = ' '; i++; } i--;
    }
  }
  quoted = false;
  for (let i = 0; i < out.length; i++) {
    if (quoted) { if (out[i] === '\\') i++; else if (out[i] === '"') quoted = false; continue; }
    if (out[i] === '"') quoted = true;
    else if (out[i] === ',') { let j = i+1; while (/\s/.test(out[j] || '') && j < out.length) j++; if (out[j] === ']' || out[j] === '}') out[i] = ' '; }
  }
  return out.join('');
}
function fields(view) {
  const result = new Map(); let i = view.indexOf('{')+1;
  while (i < view.length) {
    while (/[\s,]/.test(view[i] || '') && i < view.length) i++;
    if (view[i] === '}') return result;
    const keyAt = i++; while (i < view.length) { if (view[i] === '\\') i+=2; else if (view[i++] === '"') break; }
    const key = JSON.parse(view.slice(keyAt,i));
    while (/[\s:]/.test(view[i] || '') && i < view.length) i++;
    const start = i; let depth = 0, quoted = false;
    for (; i < view.length; i++) {
      const c = view[i];
      if (quoted) { if (c === '\\') i++; else if (c === '"') quoted = false; continue; }
      if (c === '"') quoted = true;
      else if ((c === ',' || c === '}') && depth === 0) break;
      else if (c === '[' || c === '{') depth++;
      else if (c === ']' || c === '}') depth--;
    }
    result.set(key, { start, end: i });
  }
  throw Error('Invalid settings object');
}
export function configureSettings(text, application) {
  const view = jsonView(text), parsed = JSON.parse(view), positions = fields(view), edits = [];
  const newline = text.includes('\r\n') ? '\r\n' : '\n';
  const add = (key, value, item = false) => {
    const at = positions.get(key);
    if (item && at) {
      if (!Array.isArray(parsed[key])) throw Error(key + ' must be an array');
      const existing = parsed[key].find(x => x.name === value.name);
      if (existing) { if (JSON.stringify(existing) !== JSON.stringify(value)) throw Error(value.name + ' already has different settings'); return; }
      edits.push({ start: at.start+1, end: at.start+1, value: newline+'        '+JSON.stringify(value)+',' });
    } else if (at) edits.push({ ...at, value: JSON.stringify(value) });
    else edits.push({ start: view.indexOf('{')+1, end: view.indexOf('{')+1,
      value: newline+'    '+JSON.stringify(key)+': '+JSON.stringify(item ? [value] : value)+',' });
  };
  add('latex-workshop.latex.tools', { name: 'latex-local-open', command: '/usr/bin/open', args: ['-a', application, '%DOC_EXT%'] }, true);
  add('latex-workshop.latex.recipes', { name: 'Open in LaTeX Local', tools: ['latex-local-open'] }, true);
  add('latex-workshop.latex.recipe.default', 'Open in LaTeX Local');
  add('latex-workshop.latex.autoBuild.run', 'never'); // Chrome source saves must not open another tab through a file-change build.
  for (const edit of edits.sort((a,b) => b.start-a.start)) text = text.slice(0,edit.start)+edit.value+text.slice(edit.end);
  JSON.parse(jsonView(text)); return text;
}
