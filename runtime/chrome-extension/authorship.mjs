// SPDX-License-Identifier: AGPL-3.0-only
// AG-07: who wrote which characters, as [length, key] spans. Keys: d typed directly, a:<agent> AI, b before history, u unknown.
// In a shared session every log entry carries its source (d or a:<agent>); anything else from a peer is refused.
// RC-06: which sources and keys are valid, and whether a peer's spans fit a text, are latex-core policy decisions (runtime/core/src/policy/authorship.rs).
import { run } from './core.mjs';
const MAX_SPANS = 2000; // what a snapshot sends; the same bound policy/authorship.rs applies to what a peer sends
export const validSource = value => typeof value === 'string' && run('policy.validSource', { value });
export const validKey = value => typeof value === 'string' && run('policy.validKey', { value });
export const total = spans => spans.reduce((sum, [length]) => sum + length, 0);
export const whole = (length, key = 'b') => length ? [[length, key]] : [];

/** Spans after one replacement. */
export function splice(spans, at, removed, added, key) {
  const out = [], push = (length, k) => { if (!length) return; if (out.at(-1)?.[1] === k) out.at(-1)[0] += length; else out.push([length, k]); };
  let position = 0, placed = false;
  for (const [length, k] of spans) {
    const start = position, end = position + length; position = end;
    push(Math.max(0, Math.min(end, at) - start), k);
    if (!placed && end >= at) { push(added, key); placed = true; }
    push(Math.max(0, end - Math.max(start, at + removed)), k);
  }
  if (!placed) push(added, key);
  return out;
}
/** Spans after one text operation ({p,i} / {p,d} components in order). */
export const applyOps = (spans, ops, key) => ops.reduce((now, c) => c.i !== undefined ? splice(now, c.p, 0, c.i.length, key) : splice(now, c.p, c.d.length, 0, key), spans);
/** A peer's spans for a text of this length, or null when they do not fit it. */
export const checked = (spans, length) => run('policy.checkedSpans', { spans, length });
/** What a snapshot may carry: too many spans are left out, never shortened. */
export const portable = spans => spans.length <= MAX_SPANS ? spans : null;
