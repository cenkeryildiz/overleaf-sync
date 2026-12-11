// SPDX-License-Identifier: AGPL-3.0-only
// SIZE-03 (user, 11 Dec 2026): the three BusyTeX tiers are nested (recommended holds every basic file, extra every recommended file)
// and the pipeline loads tiers on top of each other, so each tier is rewritten to hold only what differs from the tier below; the
// pipeline patch `patchTierClosure` (sdk-patch.mjs) makes a higher tier always bring the lower ones, in order, so the visible files are
// those of today's tier. Also dropped: AFM metrics (no engine here reads them for compiling) and the large icon/emoji packs, which
// the package installer offers from CTAN instead (Cache or Offline). Same MiniLZ4 format, taken from the shipped runtime; every kept
// file is read back from the new tier and compared with the original before anything is replaced.
import assert from 'node:assert/strict';
import { readFileSync, writeFileSync, renameSync, unlinkSync, existsSync } from 'node:fs';
import { createHash } from 'node:crypto';
import { join, resolve } from 'node:path';
import { fileURLToPath } from 'node:url';
import vm from 'node:vm';

export const TIERS = ['basic', 'recommended', 'extra'];
export const ICON_PACKS = ['utfsym', 'openmoji', 'worldflags', 'hwemoji', 'twemojis', 'tablericons', 'vscodeicons', 'bootstrapicons', 'realhats', 'lucide-icons', 'figchild', 'euromoney'];

/** True for a bundle path (anything containing texmf-dist/) this build leaves out. */
export function dropped(path, packs = ICON_PACKS) {
  const at = path.indexOf('texmf-dist/'); if (at < 0) return false;
  const parts = path.slice(at + 11).split('/');
  return /\.afm$/i.test(path) || parts.slice(0, -1).some(part => packs.includes(part));
}

/** MiniLZ4 exactly as the compiler runtime ships it. */
export function miniLz4(runtime) {
  const start = runtime.indexOf('var MiniLZ4 = (function() {'), end = runtime.indexOf('return exports;', start);
  assert(start > 0 && end > start, 'MiniLZ4 not found in busytex.js');
  const context = vm.createContext({ ArrayBuffer, Uint8Array, Int32Array, Uint32Array, Math, console: { log() {} }, assert: (ok, message) => assert(ok, String(message)) });
  return vm.runInContext(runtime.slice(start, end) + 'return exports; })(); MiniLZ4', context);
}

function readTier(dir, name, lz4, given = null) {
  const js = given?.js ?? readFileSync(join(dir, `texlive-${name}.js`), 'utf8'), data = given?.data ?? readFileSync(join(dir, `texlive-${name}.data`));
  const packed = js.match(/var compressedData = (\{.*?\})\s*;\n/), meta = js.slice(js.lastIndexOf('loadPackage({"files"') + 12).match(/^(\{.*\})\);/s);
  assert(packed && meta, `texlive-${name}.js has an unexpected layout`);
  const compressed = JSON.parse(packed[1]), metadata = JSON.parse(meta[1]), { offsets, sizes, successes } = compressed, CHUNK = lz4.CHUNK_SIZE;
  assert.equal(metadata.remote_package_size, data.length, `texlive-${name}.data size differs from its loader`);
  let current = -1; const chunk = new Uint8Array(CHUNK);
  const read = ({ start, end }) => {
    const out = Buffer.allocUnsafe(end - start);
    for (let pos = start, o = 0; pos < end;) {
      const i = Math.floor(pos / CHUNK);
      if (i !== current) {
        const raw = data.subarray(offsets[i], offsets[i] + sizes[i]);
        if (successes[i]) assert(lz4.uncompress(raw, chunk) > 0, `corrupt chunk ${i} in texlive-${name}.data`); else chunk.set(raw);
        current = i;
      }
      const off = pos - i * CHUNK, take = Math.min(CHUNK - off, end - pos);
      out.set(chunk.subarray(off, off + take), o); pos += take; o += take;
    }
    return out;
  };
  return { name, js, metadata, compressed, read, files: new Map(metadata.files.map(f => [f.filename, f])) };
}

const sha = bytes => createHash('sha256').update(bytes).digest('hex');

/** Rewrites the three tiers in `dir` in place (each file replaced only after its read-back check). Returns bytes before and after. */
export function dedupeTiers(dir, { packs = ICON_PACKS } = {}) {
  const lz4 = miniLz4(readFileSync(join(dir, 'busytex.js'), 'utf8')), tiers = TIERS.map(name => readTier(dir, name, lz4));
  const before = TIERS.reduce((s, name) => s + readFileSync(join(dir, `texlive-${name}.data`)).length, 0), result = { before, after: 0, tiers: {} };
  const outputs = [];
  tiers.forEach((tier, index) => {
    const below = tiers[index - 1], kept = [], skippedSty = [], droppedSty = new Set();
    for (const file of tier.metadata.files) {
      if (dropped(file.filename, packs)) { if (file.filename.endsWith('.sty')) droppedSty.add(file.filename.slice(file.filename.lastIndexOf('/') + 1, -4).toLowerCase()); continue; }
      const bytes = tier.read(file), lower = below?.files.get(file.filename);
      if (lower && lower.end - lower.start === bytes.length && below.read(lower).equals(bytes)) { if (file.filename.endsWith('.sty')) skippedSty.push(file.filename); continue; }
      kept.push({ filename: file.filename, bytes, digest: sha(bytes) });
    }
    const stream = Buffer.concat(kept.map(k => k.bytes)), files = []; let at = 0;
    for (const k of kept) { files.push({ filename: k.filename, start: at, end: at + k.bytes.length }); at += k.bytes.length; }
    const packed = lz4.compressPackage(stream.buffer.slice(stream.byteOffset, stream.byteOffset + stream.length)), data = Buffer.from(packed.data);
    const compressedData = { data: null, cachedOffset: packed.cachedOffset, cachedIndexes: [-1, -1], cachedChunks: [null, null], offsets: packed.offsets, sizes: packed.sizes, successes: packed.successes };
    const metadata = { files, remote_package_size: data.length, package_uuid: 'sha256-' + sha(data) };
    // The resolver reads \ProvidesPackage comments and .sty file names from this script: keep those of files now served by a lower
    // tier (so it decides exactly as before) and remove those of dropped packages (so the installer offers them instead).
    const head = tier.js.slice(0, tier.js.indexOf('\n  var Module')).split('\n').filter(line => !droppedSty.has(line.match(/\\ProvidesPackage\{(.+?)\}/)?.[1]?.toLowerCase().trim()));
    let body = tier.js.slice(tier.js.indexOf('\n  var Module'))
      .replace(/var compressedData = \{.*?\}\s*;\n/, () => `var compressedData = ${JSON.stringify(compressedData)};\n`);
    // Tiers unpack in the order their loaders were registered (basic, recommended, extra), not in the order their data arrives:
    // a later tier's ls-R, maps and formats must replace the earlier ones (pipeline patch patchTierClosure keeps that order).
    const gate = (text, from, to) => { assert.equal(text.split(from).length - 1, 1, `texlive-${tier.name}.js: loader anchor changed`); return text.replace(from, to); };
    body = gate(gate(body, '    async function runWithFS(Module) {\n',
      "    async function runWithFS(Module) {\n      var olxPrev = Module['olxTierChain'] || Promise.resolve(), olxDone; Module['olxTierChain'] = new Promise(resolve => olxDone = resolve);\n"),
      '      async function processPackageData(arrayBuffer) {\n',
      '      async function processPackageData(arrayBuffer) { try { await olxPrev; await processPackageDataNow(arrayBuffer); } finally { olxDone(); } }\n      async function processPackageDataNow(arrayBuffer) {\n');
    const tail = body.lastIndexOf('loadPackage({"files"');
    const script = [...head, ...skippedSty.map(path => `// "filename": "${path}"`)].join('\n') + body.slice(0, tail) + 'loadPackage(' + JSON.stringify(metadata) + body.slice(tail).replace(/^loadPackage\(\{.*\}\);/s, ');');
    outputs.push({ tier, data, script, kept });
    result.tiers[tier.name] = { files: kept.length, bytes: data.length };
  });
  for (const { tier, data, script, kept } of outputs) {   // write beside, read back every kept file, then replace
    const dataPath = join(dir, `texlive-${tier.name}.data`), jsPath = join(dir, `texlive-${tier.name}.js`);
    writeFileSync(dataPath + '.new', data, { flag: 'wx' }); writeFileSync(jsPath + '.new', script, { flag: 'wx' });
    try {
      const back = readTier(dir, tier.name, lz4, { js: script, data });
      for (const k of kept) assert.equal(sha(back.read(back.files.get(k.filename))), k.digest, `${k.filename} differs after repacking`);
    } catch (error) { unlinkSync(dataPath + '.new'); unlinkSync(jsPath + '.new'); throw error; }
  }
  for (const { tier, data } of outputs) {
    for (const ext of ['data', 'js']) renameSync(join(dir, `texlive-${tier.name}.${ext}.new`), join(dir, `texlive-${tier.name}.${ext}`));
    result.after += data.length;
  }
  for (const name of TIERS) {   // the file lists the package installer reads (store.mjs) and the catalog copies: without dropped files
    const list = join(dir, `texlive-${name}.txt`); if (existsSync(list)) writeFileSync(list, readFileSync(list, 'utf8').split('\n').filter(line => !dropped(line, packs)).join('\n'));
  }
  return result;
}

if (process.argv[1] && resolve(process.argv[1]) === fileURLToPath(import.meta.url)) console.log(JSON.stringify(dedupeTiers(process.argv[2])));
