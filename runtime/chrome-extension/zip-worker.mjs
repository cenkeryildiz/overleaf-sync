// SPDX-License-Identifier: AGPL-3.0-only
import { ZipReader } from './zipjs/zip-core-reader.js';
import { BlobReader } from './zipjs/core/io.js';
import { pathKey, encode } from './lan-transfer.mjs'; // the same path-collision and base64 rules as the LAN transfer
const safe = path => typeof path === 'string' && path.length > 0 && path.length <= 1024 &&
  !/[\\\x00-\x1f\x7f:]/.test(path) && path.split('/').every(part => part && part !== '.' && part !== '..');
// The history member written by project-zip.mjs: never a project file; anything wrong with it means no history, not a failed import.
const HISTORY = '.latex-local/history.json', HISTORY_BYTES = 12 * 1024 * 1024;
// A GitHub snapshot (github-snapshot.mjs) also carries these; they describe the snapshot and are never project files. GitHub's own
// "Download ZIP" wraps everything in one folder, which is dropped when it holds the snapshot marker.
const MARKER = '.latex-local/project.json', SNAPSHOT_ONLY = [MARKER, '.latex-local/snapshot.json', '.latex-local/output.pdf', '.latex-local/review.json']; // the public review log comes back through Open from GitHub, not a ZIP
function resource(path, bytes) {
  try {
    const content = new TextDecoder('utf-8', { fatal: true }).decode(bytes);
    if (!content.includes('\0') && content.isWellFormed() && content.length <= 2000000) return { path, content };
  } catch { /* Preserve binary files byte for byte. */ }
  return { path, data: encode(bytes) };
}
self.onmessage = async ({ data: files }) => {
  try {
    const resources = [], folders = [], names = new Set(), keys = new Set(); let reserved = 0, history;
    const name = path => {
      const directory = path.endsWith('/'), normalized = directory ? path.slice(0, -1) : path;
      // pathKey: names that differ only in case or Unicode form are one file on a case-insensitive disk
      if (!safe(normalized) || !normalized.isWellFormed() || keys.has(pathKey(normalized)) || names.size >= 1000) throw Error('Invalid, duplicate or excessive project paths');
      names.add(normalized); keys.add(pathKey(normalized)); return { path: normalized, directory };
    };
    if (!files.length || files.length > 1000 || files.reduce((sum, file) => sum + file.size, 0) > 64 * 1024 * 1024) throw Error('Import supports at most 1000 entries and 64 MB');
    if (files.length === 1 && /\.zip$/i.test(files[0].name)) {
      const reader = new ZipReader(new BlobReader(files[0]), { useWebWorkers: false, useCompressionStream: true, checkSignature: true, strictness: 'strict' });
      try {
        const listed = []; // metadata only; the data is read below
        for await (const file of reader.getEntriesGenerator()) { if (listed.push(file) > 1000) throw Error('Invalid, duplicate or excessive project paths'); }
        const wrapper = listed.length && listed.every(file => file.filename.split('/')[0] === listed[0].filename.split('/')[0] && file.filename.includes('/')) &&
          listed.some(file => file.filename === `${listed[0].filename.split('/')[0]}/${MARKER}`) ? listed[0].filename.split('/')[0] + '/' : '';
        const snapshot = wrapper ? true : listed.some(file => file.filename === MARKER);
        for (const file of listed) {
          if (wrapper && file.filename === wrapper) continue; // the wrapper folder itself
          const entry = name(wrapper ? file.filename.slice(wrapper.length) : file.filename);
          if (snapshot && SNAPSHOT_ONLY.includes(entry.path)) continue;
          if (entry.path === HISTORY && !entry.directory) {
            if (file.encrypted || !(file.uncompressedSize <= HISTORY_BYTES)) continue;
            const chunks = []; let size = 0;
            try {
              await file.getData(new WritableStream({ write(chunk) { size += chunk.length; if (size > HISTORY_BYTES) throw Error('too large'); chunks.push(chunk); } }), { checkSignature: true, useWebWorkers: false, useCompressionStream: true });
              history = JSON.parse(await new Blob(chunks).text());
            } catch { history = undefined; }
            continue;
          }
          if (entry.directory && entry.path === HISTORY.split('/')[0]) continue;
          // Only regular files and folders: a symbolic link, device or other unix entry is no project file.
          const unixType = file.unixExternalUpper & 0xF000;
          if (file.symlink || (unixType && unixType !== (entry.directory ? 0x4000 : 0x8000))) throw Error('Unsupported ZIP entry type');
          if (file.encrypted || !Number.isSafeInteger(file.uncompressedSize) || file.uncompressedSize > 64 * 1024 * 1024 - reserved) throw Error('Encrypted or oversized ZIP entry');
          if (entry.directory) { if (file.uncompressedSize) throw Error('Invalid directory entry'); folders.push(entry.path); continue; }
          // The declared sizes of all entries are claimed against the 64 MB budget first; the entry is then written into one buffer of its
          // declared size, so a lying header cannot unpack more than it claimed and no per-chunk copy list is kept.
          reserved += file.uncompressedSize;
          const bytes = new Uint8Array(file.uncompressedSize); let size = 0;
          await file.getData(new WritableStream({ write(chunk) {
            if (size + chunk.length > bytes.length) throw Error('ZIP entry is larger than declared');
            bytes.set(chunk, size); size += chunk.length;
          } }), { checkSignature: true, useWebWorkers: false, useCompressionStream: true });
          if (size !== bytes.length) throw Error('ZIP entry is smaller than declared');
          resources.push(resource(entry.path, bytes));
        }
        if (!names.size) throw Error('Empty ZIP archive');
      } finally { await reader.close(); }
    } else {
      for (const file of files) {
        const entry = name(file.webkitRelativePath || file.name);
        resources.push(resource(entry.path, new Uint8Array(await file.arrayBuffer())));
      }
    }
    // a file may not also be a folder of another entry (an explicit folder entry of that name is fine)
    const folderKeys = new Set(folders.map(pathKey));
    for (const key of keys) for (let i = key.indexOf('/'); i > 0; i = key.indexOf('/', i + 1)) if (keys.has(key.slice(0, i)) && !folderKeys.has(key.slice(0, i))) throw Error('Conflicting project paths');
    self.postMessage({ resources, folders, history });
  } catch (error) { self.postMessage({ error: error.message }); }
};
