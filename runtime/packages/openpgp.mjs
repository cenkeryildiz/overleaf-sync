// SPDX-License-Identifier: AGPL-3.0-only
// TEX-PKG-01: verify TeX Live's detached OpenPGP signature (v4, RSA) on texlive.tlpdb.sha512 with Web Crypto, against keys
// from the texlive.asc shipped in the app. Only what TeX Live uses is supported; anything else is refused.
// Armor and packet parsing live in runtime/core/src/pkg/openpgp.rs; the SHA-1 fingerprint, key objects and RSA verification stay on Web Crypto.
const { call } = await import('../core.mjs').catch(() => import('../chrome-extension/core.mjs'));
const b64url = bytes => btoa(String.fromCharCode(...bytes)).replace(/\+/g, '-').replace(/\//g, '_').replace(/=+$/, '');
const hex = bytes => [...bytes].map(b => b.toString(16).padStart(2, '0')).join('');
export const dearmor = armored => call('pkg.pgp_dearmor', { armored }).bytes;
/** RSA keys (primary and subkeys) of an armored public key block: [{fingerprint, n, e}]. */
export async function rsaKeys(armored) {
  const { result, bytes } = call('pkg.pgp_keys', { armored }), keys = [];
  for (const { o, f, n, e } of result.keys) {
    keys.push({ fingerprint: hex(new Uint8Array(await crypto.subtle.digest('SHA-1', bytes.subarray(o, o + f)))), n: bytes.slice(o + f, o + f + n), e: bytes.slice(o + f + n, o + f + n + e) });
  }
  return keys;
}
/** True only when `signatureArmored` is a valid v4 RSA signature over `message` (string) by one of `keys`. */
export async function verifyDetached(message, signatureArmored, keys) {
  const { result: { type, hash, issuer, hashedEnd, hashed }, bytes: parsed } = call('pkg.pgp_signature', { armored: signatureArmored });
  const key = keys.find(k => issuer && k.fingerprint.endsWith(issuer)); if (!key) return false;
  const value = parsed.subarray(hashed), size = key.n.length, signature = new Uint8Array(size); if (value.length > size) return false; signature.set(value, size - value.length);
  const text = type === 1 ? new TextEncoder().encode(message.replace(/\r?\n/g, '\r\n')) : new TextEncoder().encode(message);   // type 1: canonical text
  const trailer = new Uint8Array(6); trailer.set([4, 0xff]); new DataView(trailer.buffer).setUint32(2, hashedEnd);
  const data = new Uint8Array(text.length + hashedEnd + 6); data.set(text); data.set(parsed.subarray(0, hashed), text.length); data.set(trailer, text.length + hashedEnd);
  const cryptoKey = await crypto.subtle.importKey('jwk', { kty: 'RSA', n: b64url(key.n), e: b64url(key.e), alg: { 'SHA-256': 'RS256', 'SHA-384': 'RS384', 'SHA-512': 'RS512' }[hash], ext: true }, { name: 'RSASSA-PKCS1-v1_5', hash }, false, ['verify']);
  return crypto.subtle.verify('RSASSA-PKCS1-v1_5', cryptoKey, signature, data);
}
