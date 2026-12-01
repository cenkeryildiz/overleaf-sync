// SPDX-License-Identifier: AGPL-3.0-only
// AG-02 search, in a worker so that a slow pattern can be stopped without stopping the editor.
const MAX_MATCHES = 200, MAX_TEXT = 300;
addEventListener('message', ({ data: { files, query, regex, ignoreCase } }) => {
  try {
    const pattern = new RegExp(regex ? query : query.replace(/[\\^$.*+?()[\]{}|/]/g, '\\$&'), ignoreCase ? 'iu' : 'u'), matches = [];
    for (const { path, text } of files) for (const [index, line] of text.split('\n').entries()) {
      const found = pattern.exec(line); if (!found) continue;
      if (matches.length === MAX_MATCHES) return postMessage({ result: { matches, more: true } });
      const from = Math.max(0, found.index - 100);
      matches.push({ path, line: index + 1, column: found.index + 1, text: line.slice(from, from + MAX_TEXT).toWellFormed(), ...(line.length > MAX_TEXT ? { shortened: true } : {}) });
    }
    postMessage({ result: { matches, more: false } });
  } catch (error) { postMessage({ error: error instanceof SyntaxError ? 'Invalid regular expression' : 'Search failed' }); }
});
