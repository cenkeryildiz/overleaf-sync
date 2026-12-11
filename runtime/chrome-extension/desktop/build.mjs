// SPDX-License-Identifier: MIT
import { mkdirSync, writeFileSync, copyFileSync } from 'node:fs';
import { execFileSync } from 'node:child_process';
import { resolve, join } from 'node:path';
const destination = resolve(process.argv[2] || ''), here = import.meta.dirname;
if (process.platform !== 'darwin' || !destination.endsWith('.app')) throw Error('Usage: node build.mjs <LaTeX Local.app> on macOS');
const contents = join(destination, 'Contents');
mkdirSync(join(contents, 'MacOS'), { recursive: true }); mkdirSync(join(contents, 'Resources'), { recursive: true });
execFileSync('/usr/bin/swiftc', ['-O', '-framework', 'AppKit', '-framework', 'UniformTypeIdentifiers', '-framework', 'CoreServices', join(here, 'Launcher.swift'), '-o', join(contents, 'MacOS', 'LaTeXLocal')], { stdio: 'inherit' });
writeFileSync(join(contents, 'Info.plist'), `<?xml version="1.0" encoding="UTF-8"?>
<!DOCTYPE plist PUBLIC "-//Apple//DTD PLIST 1.0//EN" "http://www.apple.com/DTDs/PropertyList-1.0.dtd">
<plist version="1.0"><dict>
<key>CFBundleIdentifier</key><string>org.latexlocal.desktop</string>
<key>CFBundleName</key><string>LaTeX Local</string><key>CFBundleDisplayName</key><string>LaTeX Local</string>
<key>CFBundleExecutable</key><string>LaTeXLocal</string><key>CFBundlePackageType</key><string>APPL</string>
<key>CFBundleVersion</key><string>1</string><key>CFBundleShortVersionString</key><string>1.0</string>
<key>LSUIElement</key><true/><key>NSHighResolutionCapable</key><true/>
<key>CFBundleDocumentTypes</key><array><dict><key>CFBundleTypeName</key><string>LaTeX source</string>
<key>CFBundleTypeRole</key><string>Editor</string><key>LSHandlerRank</key><string>Owner</string>
<key>LSItemContentTypes</key><array><string>org.latexlocal.tex</string></array>
<key>CFBundleTypeExtensions</key><array><string>tex</string></array></dict></array>
<key>UTExportedTypeDeclarations</key><array><dict><key>UTTypeIdentifier</key><string>org.latexlocal.tex</string>
<key>UTTypeDescription</key><string>LaTeX source</string><key>UTTypeConformsTo</key><array><string>public.plain-text</string><string>public.source-code</string></array>
<key>UTTypeTagSpecification</key><dict><key>public.filename-extension</key><array><string>tex</string></array></dict></dict></array>
</dict></plist>`);
copyFileSync(join(here, 'LICENSE'), join(contents, 'Resources', 'LICENSE'));
execFileSync('/usr/bin/codesign', ['--force', '--sign', '-', destination], { stdio: 'inherit' });
process.stdout.write(destination + '\n');
