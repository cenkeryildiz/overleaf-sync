# Third-party notices

The proprietary license applies only to original materials whose rights are held by Cenker YILDIZ. It does not relicense dependencies or upstream server software.

This repository contains documentation, release tooling, and modified CE+ source in `integrations/ce-plus-oidc/`, `runtime/fast-preview/` `runtime/browser-recovery/` and `runtime/synctex-selection/`. Those directories and their modifications are licensed under AGPL-3.0-only with their included license and provenance; the proprietary notice does not apply to them. This Git repository does not contain compiler binaries or a full Overleaf distribution. The standalone offline artifact separately includes the pinned browser compiler and CE+ UI, their bundled licenses, upstream source references and exact build/patch recipes in SOURCE.txt.

The release pattern was inspected in [data-file-viewer](https://github.com/cenkeryildiz/data-file-viewer/blob/48510a0aa3ef762101d6db53267ca6843cd6dc16/.github/workflows/build.yml). Its application code has not been copied. GitHub Actions used by CI retain their respective upstream licenses.

Before adding dependencies or vendored code, record the exact revision, license, copyright notice, modifications, distribution location and any source-delivery obligations in `docs/dependencies.md`. In particular:

- Overleaf CE+ is separately licensed upstream; preserve its applicable AGPL terms and distribution/source obligations.
- Overleaf Workshop is AGPL-3.0; this proprietary companion currently incorporates none of its source. Prefer existing extension interfaces; resolve distribution/licensing scope explicitly before any source-derived integration.
- Audit upstream OT/reference-code reuse before copying or deriving implementation code. A separate process is not automatic proof of license compatibility.
- Preserve the MIT notice if any jujuleaf code is reused.
- Include required notices for compiler binaries, fonts and packages in the artifacts containing them.

The TeX package image recipe in `runtime/texlive-course/` derives from the pinned CE+ image and uses individually licensed TeX Live packages; revisions/licenses are recorded there. No private document, source ZIP or PDF is included in the recipe, source archive or tests. The image itself is not published.

The local recovery comparison includes the unchanged jsdiff 5.2.2 browser bundle (BSD-3-Clause); see runtime/browser-recovery/DIFF-LICENSE.txt and docs/dependencies.md for attribution and exact provenance.

Offline PDF rendering reuses the pinned CE+ PDF.js5.1.91 distribution under Apache-2.0; the built UI ships its full license and individual CMap/font notices. runtime/browser-recovery/synctex-parser.mjs reuses LaTeX Workshop10.20.0's MIT SyncTeX parser with the original Thomas Durieux notice preserved; only its module exports are adapted for the browser. BusyTeX/CodeMirror licenses above continue to apply unchanged.

runtime/browser-recovery/client-zip.mjs is client-zip2.5.1, Copyright2020David Junger, MIT; full terms are in CLIENT-ZIP-LICENSE.txt and shipped with the offline static assets. It supplies streaming ZIP container generation only; this application makes no upstream performance claim.

Standalone packaging modifies the pinned CE+ CodeMirror bundle's input sanitizer to use Unicode regular-expression mode, preserving valid astral characters while replacing NUL and lone surrogates. The native editor, OT implementation and their original license/notices remain applicable. This patch does not change or resolve the application's existing distribution-license boundary.

## TeX package installation (Stage 5)

- `extension/packages/xzwasm.min.js`: xzwasm 0.1.2 by Steve Sanderson (MIT), containing xz-embedded (public domain) and walloc (MIT, Igalia, S.L.). Modified: the embedded WebAssembly is decoded with `atob` instead of `fetch(data:)`, which the extension CSP blocks. Full notice: `extension/packages/XZWASM-LICENSE.txt`.
- `extension/packages/texlive.asc`: the TeX Live project's public signing key, used only to verify the downloaded package list.
- Packages a user installs from TeX Live are downloaded on request from CTAN mirrors and stay under their own licences, shown before installation; packages without a redistributable licence are refused.

## What the standalone package ships (S4-10)

Everything in the package folder, with the licence that applies and the file that carries its notice. The root `LICENSE` (proprietary) covers only original materials of Cenker YILDIZ and restricts none of the components below.

| Component | Version / source | Licence | Notice shipped as |
|---|---|---|---|
| Overleaf CE+ editor UI, webpack bundles and their npm dependencies | pinned CE+ image (`SOURCE.txt`) | AGPL-3.0 and the bundled packages' own licences | `recovery/LICENSE`, the bundles' `*.LICENSE.txt` |
| Application modules (`extension/`, `recovery/`), `latex-core` | the source commit in `SOURCE.txt` | AGPL-3.0-only | `LICENSE` notice above; SPDX headers in each file |
| BusyTeX pdfTeX/XeTeX/LuaTeX build and TeX Live resources | TeXlyre BusyTeX 1.4.1 | AGPL-3.0-or-later; TeX Live files under their own licences | `recovery/BUSYTEX-LICENSE.txt`, `recovery/busytex/` manifests |
| PDF.js | 5.1.91 | Apache-2.0 | `recovery/PDFJS-LICENSE.txt` |
| CodeMirror state 6.5.4, view 6.38.6, commands 6.10.1 | pinned CE+ bundle | MIT | `recovery/CODEMIRROR-LICENSES.txt` |
| jsdiff | 5.2.2 | BSD-3-Clause | `recovery/DIFF-LICENSE.txt` |
| client-zip | 2.5.1 | MIT | `recovery/CLIENT-ZIP-LICENSE.txt` |
| LaTeX Workshop SyncTeX parser (adapted exports) | 10.20.0 | MIT | header of `recovery/synctex-parser.mjs` |
| QR Code generator (Project Nayuki) | 1.8.0 (npm `nayuki-qr-code-generator`), unmodified | MIT | header of `extension/qrcodegen.mjs` |
| zip.js reader subset | vendored in `runtime/chrome-extension/zipjs/`, no version recorded | BSD-3-Clause | `extension/ZIPJS-LICENSE.txt` |
| xzwasm (with xz-embedded, public domain, and walloc, MIT) | 0.1.2, patched as described above | MIT | `extension/packages/XZWASM-LICENSE.txt` |
| TeX Live signing key | `extension/packages/texlive.asc` | public key, used only to verify the package list | none required |
| Rust crates in `core.wasm` and the sharing helpers | below | MIT (chosen from each crate's licence expression), and ISC, BSD-3-Clause, CDLA-Permissive-2.0 and Apache-2.0 AND ISC for the HTTPS crates | `RUST-CRATE-LICENSES.txt` |

The package contains no test, fixture, source map, account, credential or server-configuration file; `runtime/chrome-extension/package.mjs` removes maps and test files and refuses a package whose top level or licence files differ from this list.

### Rust crates (`latex-core` and the helper binaries)

`latex-core` (`runtime/core`, built to `core.wasm` and linked into the helpers) depends directly on serde_json 1.0.154, sha2 0.10.9, unicode-normalization 0.1.25 (default features off) and flate2 1.1.5 (default features off, `rust_backend`, which brings miniz_oxide). The helpers add base64 0.22.1, sha1 0.10.7, libc 0.2.177, security-framework 3.7.0 (macOS Keychain) and, for GitHub, ureq 3.4.2 (in-process HTTPS, default features off; `rustls` and `platform-verifier` only, so the system's trust store decides which certificates are accepted). Transitive crates are taken from the committed `Cargo.lock` files. Licence expressions from `cargo tree`:

- MIT OR Apache-2.0: base64, bitflags, block-buffer, cfg-if, core-foundation, core-foundation-sys, cpufeatures, crc32fast, crypto-common, digest, flate2, itoa, libc (0.2.177 and 0.2.191), proc-macro2, quote, security-framework, security-framework-sys, serde, serde_core, serde_derive, serde_json, sha1, sha2, syn, typenum, unicode-normalization.
- MIT: generic-array 0.14.7, simd-adler32 0.3.10, zmij 1.0.23.
- 0BSD OR MIT OR Apache-2.0: adler2 2.0.1. Unlicense OR MIT: memchr (2.8.3 and 2.8.4). MIT OR Zlib OR Apache-2.0: miniz_oxide 0.8.9. Zlib OR Apache-2.0 OR MIT: tinyvec 1.13.3.
- (MIT OR Apache-2.0) AND Unicode-3.0: unicode-ident 1.0.27.
- Added with ureq (R2): MIT OR Apache-2.0: base64 0.23.1, getrandom 0.2.17, http 1.5.0, httparse 1.10.1, log 0.4.34, once_cell 1.21.4, percent-encoding 2.3.2, rustls-pki-types 1.15.1, rustls-platform-verifier 0.7.1, ureq 3.4.2, ureq-proto 0.6.5, utf8-zero 0.8.1; Apache-2.0 OR MIT: zeroize 1.9.1; Apache-2.0 OR ISC OR MIT: rustls 0.23.46; MIT: bytes 1.12.1; ISC: rustls-webpki 0.103.15, untrusted 0.9.0; BSD-3-Clause: subtle 2.6.1; CDLA-Permissive-2.0: webpki-roots 1.0.9 (linked by ureq's `rustls` feature; the helper trusts the system store, not this list); Apache-2.0 AND ISC (with BoringSSL and further notices): ring 0.17.14. Their notices are the last sections of `RUST-CRATE-LICENSES.txt`; ring and the ISC, BSD-3-Clause and CDLA crates are not under the MIT set above.
- proc-macro2, quote, syn and serde_derive run at build time only; they are not in the shipped binaries. No copyleft crate is linked beyond the project's own AGPL-3.0-only crates.

### External services used at run time

None is shipped, operated or paid for by this project, and no agreement exists with their operators; each is used under its operator's own terms and may change or stop without notice (`runtime/chrome-extension/p2p-providers.mjs`).

- Room finder for internet rooms: the public MQTT brokers `broker.emqx.io:8084`, `broker.hivemq.com:8884` and `test.mosquitto.org:8081` (secure WebSocket). They relay only AES-GCM ciphertext under a hashed topic; they see connecting IP addresses, message sizes and timing. The manifest's `connect-src` lists exactly these three hosts for rooms.
- Connection discovery: the public STUN server `stun.l.google.com:19302` (Google). It sees the connecting IP address. No TURN server is configured.
- Package installation (on request only): the CTAN mirrors in the manifest's `connect-src` (ftp.fau.de, mirror.init7.net, ftp.snt.utwente.nl, ctan.mirror.garr.it, mirrors.mit.edu, ctan.math.illinois.edu, mirror.aarnet.edu.au, mirrors.tuna.tsinghua.edu.cn); the package list is verified against the TeX Live key above. GitHub (device-flow sign-in and repository API, `github.com` and `api.github.com`, from the helper's own HTTPS client) only when the user connects a GitHub account.
