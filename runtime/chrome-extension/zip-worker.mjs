// SPDX-License-Identifier: AGPL-3.0-only
import { ZipReader } from './zipjs/zip-core-reader.js';
import { BlobReader } from './zipjs/core/io.js';
import { hasBom } from './local-disk-core.mjs';
// core.mjs awaits its wasm at top level: with static imports onmessage would be set only after that, and Chrome drops the
// message posted meanwhile (the import then times out). So the handler is set first and waits for the modules.
const ready = Promise.all([import('./lan-transfer.mjs'), import('./core.mjs')]); // latex-core decides what an import may contain (runtime/core/src/zip.rs); zip.js reads the archive
let encode, run, call, limits;
// JSON cannot carry a lone surrogate: a name travels repaired, with a flag the core refuses.
const wire = name => ({ name: name.toWellFormed(), ill: !name.isWellFormed() });
// binary files stay byte for byte; a text file's byte order mark is dropped from its text and kept as `bom` so an export writes the same bytes
const resource = (path, bytes) => call('zip.classify', null, bytes).result.text ? { path, content: new TextDecoder().decode(bytes), ...(hasBom(bytes) ? { bom: true } : {}) } : { path, data: encode(bytes) };
self.onmessage = async ({ data: files }) => {
  try {
    if (!limits) { const [transfer, core] = await ready; ({ encode } = transfer); ({ run, call } = core); limits = run('zip.limits'); }
    const resources = [], folders = []; let history;
    run('zip.checkInput', { count: files.length, total: files.reduce((sum, file) => sum + file.size, 0) });
    if (files.length === 1 && /\.zip$/i.test(files[0].name)) {
      const reader = new ZipReader(new BlobReader(files[0]), { useWebWorkers: false, useCompressionStream: true, checkSignature: true, strictness: 'strict' });
      try {
        const listed = []; // metadata only; the data is read below
        for await (const file of reader.getEntriesGenerator()) if (listed.push(file) > limits.maxEntries) break; // the core refuses the overflow
        const plan = run('zip.planImport', { archive: true, entries: listed.map(file => ({ ...wire(file.filename), size: file.uncompressedSize, encrypted: file.encrypted, symlink: file.symlink, mode: file.unixExternalUpper })) });
        folders.push(...plan.folders);
        for (const { i, kind, path } of plan.items) {
          const file = listed[i];
          if (kind === 'history') {
            const chunks = []; let size = 0;
            try {
              await file.getData(new WritableStream({ write(chunk) { size += chunk.length; if (size > limits.historyBytes) throw Error('too large'); chunks.push(chunk); } }), { checkSignature: true, useWebWorkers: false, useCompressionStream: true });
              history = JSON.parse(await new Blob(chunks).text());
            } catch { history = undefined; }
            continue;
          }
          // The entry is written into one buffer of its declared size (already claimed against the budget by the plan), so a lying
          // header cannot unpack more than it claimed and no per-chunk copy list is kept.
          const bytes = new Uint8Array(file.uncompressedSize); let size = 0;
          await file.getData(new WritableStream({ write(chunk) {
            if (size + chunk.length > bytes.length) throw Error('ZIP entry is larger than declared');
            bytes.set(chunk, size); size += chunk.length;
          } }), { checkSignature: true, useWebWorkers: false, useCompressionStream: true });
          if (size !== bytes.length) throw Error('ZIP entry is smaller than declared');
          resources.push(resource(path, bytes));
        }
      } finally { await reader.close(); }
    } else {
      const plan = run('zip.planImport', { archive: false, entries: files.map(file => wire(file.webkitRelativePath || file.name)) });
      for (const { i, path } of plan.items) resources.push(resource(path, new Uint8Array(await files[i].arrayBuffer())));
    }
    self.postMessage({ resources, folders, history });
  } catch (error) { self.postMessage({ error: error.message }); }
};
