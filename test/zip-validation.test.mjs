// RC-01: ZIP import/export validation. Hostile archives are built by hand (projectZip refuses to write them); the worker runs as in the extension.
import test from 'node:test';
import assert from 'node:assert/strict';
import { deflateRawSync, crc32 } from 'node:zlib';
import { projectZip } from '../runtime/browser-recovery/project-zip.mjs';

globalThis.self = globalThis; const answers = []; globalThis.postMessage = message => answers.push(message);
await import('../runtime/chrome-extension/zip-worker.mjs');
const importZip = async blob => { answers.length = 0; await globalThis.onmessage({ data: [new File([blob], 'p.zip')] }); return answers[0]; };

const u16 = n => Buffer.from([n & 255, n >> 8 & 255]), u32 = n => { const b = Buffer.alloc(4); b.writeUInt32LE(n >>> 0); return b; };
/** entries: { name, data?, mode? (unix st_mode), deflate?, declared? (uncompressed size written in the headers), flags? } */
function zip(entries, { truncate = 0 } = {}) {
  const parts = [], central = []; let offset = 0;
  for (const e of entries) {
    const name = Buffer.from(e.name), raw = Buffer.from(e.data ?? ''), body = e.deflate ? deflateRawSync(raw) : raw, size = e.declared ?? raw.length, flags = e.flags ?? 0x800;
    const head = Buffer.concat([u32(0x04034b50), u16(20), u16(flags), u16(e.deflate ? 8 : 0), u16(0), u16(0), u32(crc32(raw)), u32(body.length), u32(size), u16(name.length), u16(0), name]);
    central.push(Buffer.concat([u32(0x02014b50), u16(e.mode ? 0x031e : 20), u16(20), u16(flags), u16(e.deflate ? 8 : 0), u16(0), u16(0), u32(crc32(raw)), u32(body.length), u32(size),
      u16(name.length), u16(0), u16(0), u16(0), u16(0), u32(e.mode ? (e.mode << 16) >>> 0 : 0), u32(offset), name]));
    parts.push(head, body); offset += head.length + body.length;
  }
  const dir = Buffer.concat(central);
  const all = Buffer.concat([...parts, dir, u32(0x06054b50), u16(0), u16(0), u16(entries.length), u16(entries.length), u32(dir.length), u32(offset), u16(0)]);
  return new Blob([truncate ? all.subarray(0, all.length - truncate) : all]);
}
const fails = async (blob, pattern) => { const got = await importZip(blob); assert.match(got.error ?? '', pattern); assert.equal(got.resources, undefined, 'nothing is handed over after a rejection'); };

test('exact round trip of Unicode names, source, binary bytes and many small files', async () => {
  const bytes = Uint8Array.from({ length: 70000 }, (_, i) => (i * 31 + (i >> 8)) & 255), files = [
    { path: 'main.tex', content: 'Hé 😀 \\section{中文}\r\n\tend\n' }, { path: 'ünï/😀 中文.bib', content: '@a{b}' }, { path: 'img/all.bin', data: Buffer.from(bytes).toString('base64') }, { path: 'empty.txt', content: '' },
    ...Array.from({ length: 300 }, (_, i) => ({ path: `d${i % 7}/f${i}.tex`, content: `line ${i}\n`.repeat(40) }))];
  const got = await importZip(await projectZip(files));
  assert.equal(got.error, undefined); assert.deepEqual(got.resources.map(r => r.path), files.map(f => f.path));
  for (const [i, f] of files.entries()) assert.deepEqual(got.resources[i], f.data ? { path: f.path, data: f.data } : { path: f.path, content: f.content });
});

test('export refuses names that collide on a case-insensitive disk, file/folder clashes and ill-formed paths', async () => {
  const x = path => ({ path, content: 'x' });
  for (const list of [[x('A.tex'), x('a.tex')], [x('caf\u00e9.tex'), x('cafe\u0301.tex')], [x('a'), x('a/b.tex')], [x('b/c.tex'), x('B')], [x('bad\ud800.tex')], [x('../x')]])
    await assert.rejects(projectZip(list), /Invalid project file/, JSON.stringify(list.map(f => f.path)));
  assert.equal((await importZip(await projectZip([x('a/b.tex'), x('a/c.tex')]))).error, undefined);
});

test('import rejects hostile or unsupported entries before handing anything over', async () => {
  const ok = { name: 'main.tex', data: 'x' };
  await fails(zip([ok, { name: '../evil.tex', data: 'x' }]), /Unsafe filename|Invalid, duplicate/);
  await fails(zip([ok, { name: '/abs.tex', data: 'x' }]), /Unsafe filename|Invalid, duplicate/);
  await fails(zip([ok, { name: 'a\\b.tex', data: 'x' }]), /Unsafe filename|Invalid, duplicate/);
  await fails(zip([ok, { name: 'a/./b.tex', data: 'x' }]), /Unsafe filename|Invalid, duplicate/);
  await fails(zip([ok, { name: 'main.tex', data: 'y' }]), /Ambiguous archive|Invalid, duplicate/);
  await fails(zip([ok, { name: 'Main.TEX', data: 'y' }]), /Unsafe filename|Invalid, duplicate/);
  await fails(zip([{ name: 'caf\u00e9.tex', data: 'x' }, { name: 'cafe\u0301.tex', data: 'y' }]), /Unsafe filename|Invalid, duplicate/);
  await fails(zip([ok, { name: 'main.tex/inner.tex', data: 'y' }]), /Conflicting project paths/);
  await fails(zip([ok, { name: 'link.tex', data: 'main.tex', mode: 0o120777 }]), /Unsupported ZIP entry/);
  await fails(zip([ok, { name: 'dev', data: '', mode: 0o020666 }]), /Unsupported ZIP entry/);
  await fails(zip([ok, { name: 'secret.tex', data: 'x', flags: 0x801 }]), /Encrypted or oversized/);
  assert.equal((await importZip(zip([ok, { name: 'run.sh', data: '#!', mode: 0o100755 }, { name: 'dir/', mode: 0o040755 }, { name: 'dir/a.tex', data: 'y' }]))).error, undefined, 'regular files, executables and folders are fine');
});

test('archive bombs and lying headers are stopped by the declared budget and by the written size', async () => {
  const zeros = Buffer.alloc(40 * 1024 * 1024);
  await fails(zip([{ name: 'bomb.bin', data: Buffer.alloc(70 * 1024 * 1024), deflate: true }]), /Encrypted or oversized|exceeds 64 MB/); // declared over the bound: refused before any inflate
  await fails(zip([{ name: 'a.bin', data: zeros, deflate: true }, { name: 'b.bin', data: zeros, deflate: true }]), /Encrypted or oversized/); // each fits; together they do not
  await fails(zip([{ name: 'liar.bin', data: zeros, deflate: true, declared: 100 }]), /larger than declared|ZIP|size|Invalid|crc|signature/i); // claims 100 bytes, inflates to 40 MB
  await fails(zip([{ name: 'short.bin', data: 'abcdef', declared: 600 }]), /./);
  const ok = await importZip(zip([{ name: 'big.bin', data: Buffer.alloc(30 * 1024 * 1024, 7), deflate: true }]));
  assert.equal(ok.error, undefined); assert.equal(ok.resources[0].data.length, Math.ceil(30 * 1024 * 1024 / 3) * 4);
});

test('truncated or garbage archives fail cleanly', async () => {
  const good = zip([{ name: 'main.tex', data: 'x'.repeat(1000), deflate: true }, { name: 'b.tex', data: 'y' }]);
  for (const cut of [1, 22, 40, 200]) await fails(zip([{ name: 'main.tex', data: 'x'.repeat(1000), deflate: true }, { name: 'b.tex', data: 'y' }], { truncate: cut }), /./);
  await fails(new Blob([Buffer.from('PK\x03\x04 not a real archive')]), /./);
  assert.equal((await importZip(good)).error, undefined);
});

test('a UTF-8 byte order mark is kept on import and written back on export; the review log is a backup member an import leaves out', async () => {
  const raw = Buffer.concat([Buffer.from([0xEF, 0xBB, 0xBF]), Buffer.from('caf\u00e9\n')]);
  const got = await importZip(zip([{ name: 'main.tex', data: raw }, { name: 'plain.tex', data: 'x' }, { name: 'refs.bib', data: Buffer.concat([Buffer.from([0xEF, 0xBB, 0xBF]), Buffer.from([0xEF, 0xBB, 0xBF]), Buffer.from('y')]) }]));
  assert.deepEqual(got.resources, [{ path: 'main.tex', content: 'caf\u00e9\n', bom: true }, { path: 'plain.tex', content: 'x' }, { path: 'refs.bib', content: '\ufeffy', bom: true }], 'only the first mark is the file\'s own');
  const out = await projectZip(got.resources, undefined, '{"format":"latex-local-review"}'), body = Buffer.from(await out.arrayBuffer());
  assert.ok(body.includes(raw), 'the exported bytes are the imported bytes'); assert.ok(body.includes('.latex-local/review.json'), 'the review log member is written');
  const back = await importZip(out); assert.deepEqual(back.resources, got.resources, 'import -> export -> import is exact, and the review member is no project file');
  assert.deepEqual((await importZip(zip([{ name: 'main.tex', data: 'x' }, { name: '.latex-local/review.json', data: '{}' }]))).resources.map(r => r.path), ['main.tex']);
});
