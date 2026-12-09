// SPDX-License-Identifier: AGPL-3.0-only
// ShareJS text OT ({p,i} / {p,d} components) with the semantics of the native editor's sharejs-text-ot, so the owner's log and the
// editor's own client transform agree. The rules live in latex-core (runtime/core/src/ot.rs, RC-09); this module only packs operations for it.
// Positions are UTF-16 code units, as JavaScript string indices are, so strings cross the boundary as UTF-16LE bytes (a lone surrogate
// survives) and each component as [p, kind, length]: 0 insert, 1 delete, 2 unusable (refused there: comments/track changes are not supported).
import { call } from './core.mjs';

const pack = strings => {
  const units = new Uint16Array(strings.reduce((n, s) => n + s.length, 0)); let at = 0;
  for (const s of strings) for (let k = 0; k < s.length; k++) units[at++] = s.charCodeAt(k);
  return new Uint8Array(units.buffer);
};
const describe = (op, strings) => Array.isArray(op) ? op.map(c => {
  const o = c && typeof c === 'object' ? c : {}, insert = typeof o.i === 'string';
  if (insert === (typeof o.d === 'string')) return [null, 2, 0];
  const s = insert ? o.i : o.d; strings.push(s); return [o.p, insert ? 0 : 1, s.length];
}) : null;
const read = (units, at, n) => { let s = ''; for (let k = 0; k < n; k += 8192) s += String.fromCharCode(...units.subarray(at + k, at + Math.min(n, k + 8192))); return s; };
const units = bytes => new Uint16Array(bytes.buffer, bytes.byteOffset, bytes.length >> 1);
function build(list, u, cursor) {
  return list.map(([p, kind, n]) => { const s = read(u, cursor.at, n); cursor.at += n; return kind ? { p, d: s } : { p, i: s }; });
}
const ops = (name, args, strings) => { const { result, bytes } = call(name, args, pack(strings)); return [result, units(bytes)]; };

export function apply(text, op) {
  const strings = [text], list = describe(op, strings), { bytes } = call('ot.apply', { t: text.length, ops: list }, pack(strings));
  return read(units(bytes), 0, bytes.length >> 1);
}
export function transformX(left, right) {
  const strings = [], l = describe(left, strings), r = describe(right, strings), [result, u] = ops('ot.transform', { l, r }, strings), cursor = { at: 0 };
  return [build(result.l, u, cursor), build(result.r, u, cursor)];
}
/** The op that undoes `op` on the text `op` produced. */
export function invert(op) {
  const strings = [], [result, u] = ops('ot.invert', { ops: describe(op, strings) }, strings);
  return build(result.ops, u, { at: 0 });
}
/** One delete + insert turning `a` into `b` (common prefix and suffix kept), never splitting a surrogate pair. */
export function diff(a, b) {
  const [result, u] = ops('ot.diff', { a: a.length, b: b.length }, [a, b]);
  return build(result.ops, u, { at: 0 });
}
export const ot = Object.freeze({ apply, transformX });
