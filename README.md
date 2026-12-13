# LaTeX Local

[![Repository checks](https://github.com/cenkeryildiz/overleaf-sync/actions/workflows/build.yml/badge.svg)](https://github.com/cenkeryildiz/overleaf-sync/actions/workflows/build.yml)

**[Download — Chrome / macOS](https://github.com/cenkeryildiz/overleaf-sync/releases/download/latest/LaTeX-Local-Chrome-macOS-arm64.zip)**

A LaTeX editor that runs as a Chrome extension. It edits and compiles PDFs on your own computer, with no account and no application server. You don't need a separate TeX installation for offline work.

## What it does

- **Write and compile offline.** The bundled compiler updates the PDF as you type. If a compile fails, your source and the last good PDF are kept.
- **Projects as ordinary folders.** Start a blank project, import files or a ZIP, or open a folder on your Mac. Edits save to the real `.tex` files. The main document is detected automatically; you can change it and the compiler under Settings > Compiler. If a file is deleted from the folder outside Chrome, the editor tells you and offers to put it back or remove it from the project.
- **History.** Every saved version can be compared and restored. Deleted files and recovery copies are kept too.
- **GitHub storage (optional).** Keep a project in a private repository that saves automatically. You can open it on another computer and invite co-owners.
- **Sharing (optional).** Edit together with people on the same network or over the internet, with no server. The computers connect directly.
- **AI agents (optional).** Claude Code, Codex and VS Code can read the open project and suggest edits that you approve. Turn this on per project under Settings > AI access.
- **Python and R (optional).** Run Python or R cells and check equations with the environment you choose under Settings > Python & R.

## Install

1. Unzip the download to a permanent folder. In `chrome://extensions`, turn on Developer mode, choose **Load unpacked** and select that folder.
2. For the optional features (folders on your Mac, GitHub, sharing, AI agents, Python/R), double-click **Install LaTeX Local** in the same folder once, then quit and reopen Chrome.

Keep the folder in place, and export important projects before replacing or removing an installation. To update, replace the folder's contents with the new download, then reload LaTeX Local in `chrome://extensions`.

Tested on Chrome on macOS (Apple silicon).

## Development

Development needs Node.js 22+ and Rust with the WebAssembly target:

```sh
rustup target add wasm32-unknown-unknown
npm ci
npm run typecheck
npm test
npm run validate
```

`runtime/chrome-extension/` and `runtime/core/` hold the extension and its Rust core and helper; `runtime/browser-recovery/` and `runtime/participant-compile/` supply the editor and compiler. The installable folder is built by `runtime/chrome-extension/package.mjs`; see the [release guide](docs/RELEASE.md). `integrations/`, `runtime/participant-compile/hosting/`, `runtime/fast-preview/`, `runtime/live-caret/`, `runtime/incremental-preview/` and `runtime/session-*` are optional Overleaf CE+ server components and are not needed to use the extension.

See [LICENSE](LICENSE) and [third-party notices](THIRD_PARTY_NOTICES.md) for the terms that apply to each component.
