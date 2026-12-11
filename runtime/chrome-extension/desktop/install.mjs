// SPDX-License-Identifier: MIT
import { copyFileSync, cpSync, existsSync, mkdirSync, readFileSync, renameSync, rmSync, writeFileSync, chmodSync } from 'node:fs';
import { createHash } from 'node:crypto';
import { execFileSync } from 'node:child_process';
import { homedir } from 'node:os';
import { dirname, join, resolve } from 'node:path';
import { configureSettings } from './settings.mjs';
const destination = join(homedir(), 'Applications/LaTeX Local.app'), binary = join(destination, 'Contents/MacOS/LaTeXLocal');
const state = join(homedir(),'Library/Application Support/LaTeX Local/desktop-default.json');
const settings = join(homedir(),'Library/Application Support/Code/User/settings.json');
const backup = settings+'.before-latex-local';
const sha = text => createHash('sha256').update(text).digest('hex');
if (process.platform !== 'darwin') throw Error('macOS only');
// --restore undoes an install (also run automatically when an install step fails): prior .tex handler, settings.json, app.
function restore() {
  if (!existsSync(state)) throw Error('No desktop setup state found; nothing to restore');
  const saved = JSON.parse(readFileSync(state,'utf8'));
  if (existsSync(binary)) execFileSync(binary,['--restore-default',saved.type,saved.previous],{stdio:'inherit'});
  if (existsSync(backup)) {
    const current = existsSync(settings) ? sha(readFileSync(settings,'utf8')) : '';
    if (current === saved.settingsAfter) { copyFileSync(backup,settings); rmSync(backup); }
    else if (current === sha(readFileSync(backup,'utf8'))) rmSync(backup);
    else process.stderr.write('settings.json changed since install, so it was left as is; the original is kept at '+backup+'\n');
  }
  rmSync(destination,{recursive:true,force:true}); rmSync(state,{force:true});
}
function install() {
  const source = resolve(process.argv[2] || '');
  if (!source.endsWith('.app') || !existsSync(join(source,'Contents/MacOS/LaTeXLocal'))) throw Error('Build the launcher first, then pass its .app path');
  if (existsSync(destination) || existsSync(state) || existsSync(backup)) throw Error('A prior desktop setup exists; keep it intact and review it before replacing (or run with --restore)');
  const before = readFileSync(settings,'utf8'), after = configureSettings(before,destination);
  // Read-only: the prior default handler is recorded before anything is changed.
  const current = JSON.parse(execFileSync(join(source,'Contents/MacOS/LaTeXLocal'),['--current-default'],{encoding:'utf8'}));
  mkdirSync(dirname(destination),{recursive:true}); mkdirSync(dirname(state),{recursive:true});
  writeFileSync(state,JSON.stringify({...current,settingsAfter:sha(after)}),{mode:0o600});
  try {
    copyFileSync(settings,backup); chmodSync(backup,0o600);
    cpSync(source,destination,{recursive:true});
    execFileSync(binary,['--set-default'],{stdio:'inherit'});
    const temporary = settings+'.latex-local-new';writeFileSync(temporary,after,{mode:0o600});renameSync(temporary,settings);
  } catch (error) {
    try { restore(); } catch (failure) { process.stderr.write('Rollback failed ('+failure.message+'); fix it, then run: node install.mjs --restore\n'); }
    throw error;
  }
  process.stdout.write('LaTeX Local launcher and LaTeX Workshop default are installed. Original settings were kept beside settings.json.\n');
}
if (process.argv[2] === '--restore') restore(); else install();
