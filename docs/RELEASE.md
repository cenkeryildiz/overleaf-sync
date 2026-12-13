# Release contract

LaTeX Local has one GitHub Release, on the rolling tag `latest`. Each release replaces it. The download URL never changes: https://github.com/cenkeryildiz/overleaf-sync/releases/download/latest/LaTeX-Local-Chrome-macOS-arm64.zip. The release notes name the source commit of the ZIP.

The supported target is Chrome on macOS arm64. Repository CI on Linux/macOS/Windows checks the source; it does not qualify the browser on those platforms.

For an explicitly authorized release:

1. Run `npm ci`, `npm run typecheck`, `npm test` and `npm run validate` on the committed source.
2. Build the folder with `node runtime/chrome-extension/package.mjs <empty folder>`, which uses the pinned asset image. Zip it as `LaTeX-Local-Chrome-macOS-arm64.zip` and write `SHA256SUMS`. Check the folder and ZIP for credentials, private inputs, source maps and unsafe paths.
3. Move the `latest` tag to the released commit and replace both assets of the `latest` release (`gh release upload latest … --clobber`), with notes naming the commit. Download the public URL anonymously and compare its hash with `SHA256SUMS`.

Keep the same Chrome extension key and project storage across releases. Users should export important work, keep the installation folder in place, and reload the extension after replacing its contents. A release does not authorize a website/server deployment, licence or repository-visibility change, or paid usage.
