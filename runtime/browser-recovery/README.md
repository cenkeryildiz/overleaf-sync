# Offline editor and browser recovery

These modules supply the standalone LaTeX Local Chrome extension. See the [product README](../../README.md) for installation and the [current plan](../../docs/COLLABORATIVE_LATEX_PLAN.md) for acceptance gaps.

## Current standalone workflow

Create a blank project, import files/a ZIP, or open a supported folder. `project-workspace.js` manages the project library; `native-workspace.mjs` connects the native CE+ editor, file tree, toolbar and PDF viewer. `project-store.js` keeps transactional IndexedDB recovery, saved sources, preferences, history and the last PDF. Optional folder access writes ordinary files through the extension's local-disk adapter. The main document is detected when opening/creating a project and can be changed under Settings > Compiler.

`project-compile.mjs` runs the pinned BusyTeX compiler locally, keeps the last good PDF on failure, and reuses saved PDF/SyncTeX only for matching source fingerprints. The compiler worker is released after 60 seconds idle; the next edit restarts it. Auxiliary files survive this release. The extension's `pdf-release.mjs` releases off-screen PDF page views after idle and re-renders them when needed.

Recovery copies remain in the browser profile. Failed storage or conflicting revisions must preserve recoverable source and refuse uncertain writes. Browser clearing, eviction or loss of the device can remove browser-only copies; export important work or explicitly choose folder/GitHub storage. No blanket browser-storage purge occurs on close or logout. The service worker caches digest-pinned public UI/compiler resources, never project text, authenticated HTML, tokens or private PDFs.

## Build and source obligations

`runtime/chrome-extension/package.mjs` copies these modules and uses `apply.mjs` to patch pinned editor assets. `frontend-recovery.patch` preserves the corresponding preferred source. The upstream identity is `yu-i-i/overleaf-cep@ae07e781ab20dac2378420e5cf7a47f7d8bccbb5`, CE+ 6.3.0-ext-v5.1. Unknown input hashes or hook counts are refused; do not apply the generator to another upstream version without updating and verifying its guards.

These modifications retain **AGPL-3.0-only**; see [LICENSE](LICENSE). Modifications: Cenker YILDIZ, 15 November 2026 onward. CodeMirror state 6.5.4/view 6.38.6/commands 6.10.1 retain their MIT notices in `CODEMIRROR-LICENSES.txt`; jsdiff 5.2.2 retains BSD-3-Clause in `DIFF-LICENSE.txt`; client-zip 2.5.1 retains MIT in `CLIENT-ZIP-LICENSE.txt`. The adapted LaTeX Workshop SyncTeX parser keeps its inline MIT notice. Preserve upstream and dependency source/licence obligations in packaged distributions.

Connected-editor preparation/review hooks remain for the optional CE+ server integration and asset-build recipes. Their account-scoped server checkpoints are separate from standalone local history, P2P sharing and private GitHub storage; no server or account is required for offline editing.

## Checks

`test/recovery.test.mjs`, `test/project-launch.test.mjs`, `test/local-disk.test.mjs` and the relevant browser suites cover the implemented storage/editor workflows. `test/browser/size-memory.browser.mjs` records the compiler/PDF memory-release comparison on a synthetic 120-page document. Run browser checks against disposable profiles/projects only. Passing unit/source checks does not qualify physical two-Mac sharing, every TeX document, abrupt power loss, browser eviction or other OS/browser targets.
