# LaTeX Local

[![Build and release](https://github.com/cenkeryildiz/overleaf-sync/actions/workflows/build.yml/badge.svg)](https://github.com/cenkeryildiz/overleaf-sync/actions/workflows/build.yml)

**[Download latest release — Chrome / macOS](https://github.com/cenkeryildiz/overleaf-sync/releases/latest/download/LaTeX-Local-Chrome-macOS-arm64.zip)** · [All releases](https://github.com/cenkeryildiz/overleaf-sync/releases)

A LaTeX editor that runs as a Chrome extension. It edits and compiles PDFs on your own computer, with no account and no server. You don't need a separate TeX installation for offline work.

## What it does

- **Write and compile offline.** The bundled compiler updates the PDF as you type. If a compile fails, your source and the last good PDF are kept.
- **Projects as ordinary folders.** Start a blank project, import files or a ZIP, or open a folder on your Mac. Edits save to the real `.tex` files. The main document is detected automatically; you can change it and the compiler under Settings > Compiler. If a file is deleted from the folder outside Chrome, the editor tells you and offers to put it back or remove it from the project.
- **History.** Every saved version can be compared and restored (Local only menu > History). Deleted files and recovery copies are kept too.
- **GitHub storage (optional).** Save a project to a private repository: from Local only menu > Save to GitHub, or automatically every few minutes. You can also open it on another computer and invite co-owners.
- **Sharing (optional).** Edit together with people on the same network or over the internet, with no server. The computers connect directly.
- **AI agents (optional).** Claude Code, Codex and VS Code can read the open project and suggest edits that you approve. Turn this on per project under Settings > AI access.
- **Python and R (optional).** Run Python or R cells and check equations with the environment you choose under Settings > Python & R.

## Install

1. Unzip to a permanent folder. In `chrome://extensions`, turn on Developer mode, choose **Load unpacked** and select that folder.
2. For the optional features (folders anywhere on your Mac, GitHub, sharing, AI agents, Python/R), double-click **Install LaTeX Local** in the same folder once, then quit and reopen Chrome.

Keep the folder in place, and export important projects before replacing or removing an installation.

Verified on Chrome on macOS (Apple silicon). Other platforms are not qualified yet.

## Development

The newest source is on `main`; the published ZIP matches its [release tag](https://github.com/cenkeryildiz/overleaf-sync/releases).

- [Current plan and progress](docs/COLLABORATIVE_LATEX_PLAN.md)
- [Release process](docs/RELEASE.md)
- [Separate hosting/developer guide](runtime/participant-compile/hosting/README.md)

See [LICENSE](LICENSE) and [third-party notices](THIRD_PARTY_NOTICES.md) for the terms that apply to each component.
