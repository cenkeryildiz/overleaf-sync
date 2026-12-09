// SPDX-License-Identifier: AGPL-3.0-only
// latex-core in the browser (and in Node tests): loads core.wasm beside this file once, then `call` is synchronous.
// Generated copies live beside the modules that use them (scripts/build-core.mjs); edit runtime/core/core.mjs.
// Not for service workers: they cannot use top-level await; call through a page or worker there.
const url = new URL('./core.wasm', import.meta.url);
const bytes = url.protocol === 'file:' ? (await import('node:fs')).readFileSync(url) : await fetch(url).then(r => { if (!r.ok) throw Error(`Cannot load core.wasm from ${url}: HTTP ${r.status}`); return r.arrayBuffer(); });
const { exports: wasm } = new WebAssembly.Instance(new WebAssembly.Module(bytes), {});
const encoder = new TextEncoder(), decoder = new TextDecoder();

/** Runs `op` ("module.name") with JSON `args` and optional input bytes. Returns { result, bytes }; throws Error(message) on refusal. */
export function call(op, args = null, input = new Uint8Array(0)) {
  const header = encoder.encode(JSON.stringify({ op, args })), len = 4 + header.length + input.length;
  const ptr = wasm.core_alloc(len);
  let view = new Uint8Array(wasm.memory.buffer, ptr, len);
  new DataView(wasm.memory.buffer).setUint32(ptr, header.length, true); view.set(header, 4); view.set(input, 4 + header.length);
  const packed = wasm.core_call(ptr, len), out = Number(packed >> 32n) >>> 0, n = Number(packed & 0xffffffffn);
  view = new Uint8Array(wasm.memory.buffer, out, n);                 // memory may have grown: take a fresh view
  const h = new DataView(wasm.memory.buffer).getUint32(out, true);
  const reply = JSON.parse(decoder.decode(view.subarray(4, 4 + h))), bytes = view.slice(4 + h);   // slice: a copy that outlives the free
  wasm.core_free(out, n);
  if ('err' in reply) throw Error(reply.err);
  return { result: reply.ok, bytes };
}
/** JSON-only shorthand. */
export const run = (op, args) => call(op, args).result;
