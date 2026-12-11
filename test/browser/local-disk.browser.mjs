// SPDX-License-Identifier: AGPL-3.0-only
// Real macOS folder picker and original-file writes; optional native services are disabled, not the filesystem API.
import assert from 'node:assert/strict';
import { createRequire } from 'node:module';
import { execFileSync } from 'node:child_process';
import { mkdirSync, writeFileSync, readFileSync, rmSync, existsSync } from 'node:fs';
import { join, resolve } from 'node:path';
const { chromium } = createRequire(import.meta.url)(process.env.PLAYWRIGHT_MODULE || 'playwright');
const root = resolve(import.meta.dirname,'../..'), work = join(root,'.desktop-work');
const extension = resolve(process.env.LATEX_EXTENSION_PATH || join(work,'extension'));
const executable = process.env.PLAYWRIGHT_EXECUTABLE || chromium.executablePath();
const profile = join(work,'disk-profile'), project = join(work,'synthetic-project'), fresh = join(work,'new-project');
const source = '\\documentclass{article}\n\\begin{document}\nOriginal source.\\input{sections/part}\n\\end{document}\n';
mkdirSync(join(project,'sections'),{recursive:true}); mkdirSync(fresh,{recursive:true});
writeFileSync(join(project,'main.tex'),source); writeFileSync(join(project,'sections/part.tex'),'A dependency.\n');
const quoted = value => '"'+value.replaceAll('\\','\\\\').replaceAll('"','\\"')+'"';
// The sheet sometimes selects on the first Return; the loop handles both states. Chrome's prompt ignores AXPress, so click its centre.
async function chooseFolder(path) {
  await new Promise(resolve => setTimeout(resolve,1000));
  const pick = path ? `keystroke "g" using {command down, shift down}
    delay 0.5
    keystroke ${quoted(path)}
    delay 0.3
    key code 36
    delay 1.5` : 'delay 0.5';
  // Any window that is not a browser tab window is Chrome's permission prompt (its title varies by prompt kind).
  const result = execFileSync('osascript',['-e',`tell application "System Events" to tell process "Chromium"
    set frontmost to true
    ${pick}
    set prompt to missing value
    repeat 60 times
      repeat with w in windows
        if (name of w as text) does not end with "- Chromium" then set prompt to contents of w
      end repeat
      if prompt is not missing value then exit repeat
      try
        if exists sheet 1 of sheet 1 of window 1 then
          key code 36
        else
          click button "Select" of sheet 1 of window 1
        end if
      end try
      delay 0.25
    end repeat
    if prompt is missing value then return "no permission prompt; windows: " & (name of every window as text)
    set promptName to name of prompt as text
    set c to entire contents of prompt
    repeat with e in c
      if (role of e as text) is "AXButton" and ((description of e as text) is "Allow" or (description of e as text) is "Allow this time" or (description of e as text) is "Edit files") then
        set {px, py} to position of e
        set {sx, sy} to size of e
        repeat 10 times
          set frontmost to true
          click at {px + sx div 2, py + sy div 2}
          delay 0.5
          if not (exists window promptName) then return "allowed"
        end repeat
        return "click did not close " & promptName
      end if
    end repeat
    set names to {}
    repeat with e in c
      if (role of e as text) is "AXButton" then set end of names to (description of e as text)
    end repeat
    return "no allow button in " & promptName & ": " & (names as text)
  end tell`],{timeout:40000,encoding:'utf8'}).trim();
  assert.equal(result,'allowed');
}
const context = await chromium.launchPersistentContext(profile, { executablePath: executable, headless:false, ignoreDefaultArgs:['--disable-extensions'],
  args:['--disable-extensions-except='+extension,'--load-extension='+extension], viewport:{width:1280,height:900} });
let page; const errors=[];
try {
  await context.addInitScript(() => {
    chrome.runtime.connectNative = () => { throw Error('Native services disabled in the synthetic filesystem check'); };
  });
  const worker = context.serviceWorkers()[0] || await context.waitForEvent('serviceworker');
  const id = worker.url().split('/')[2], base='chrome-extension://'+id;
  page = await context.newPage();
  page.on('pageerror',error=>errors.push(error.message));
  await page.goto(base+'/recovery/project-workspace.html?open='+encodeURIComponent(join(project,'main.tex')));
  await page.getByRole('button',{name:'Choose this project’s folder',exact:true}).waitFor();
  assert.equal(await page.evaluate(()=>typeof showDirectoryPicker),'function');
  await page.getByRole('button',{name:'Choose this project’s folder',exact:true}).click();
  await chooseFolder(project);
  await page.waitForURL(/native-workspace\.html#/,{timeout:30000});
  const projectID = new URL(page.url()).hash;
  const editor=page.locator('.cm-content[contenteditable="true"]').first();
  await editor.waitFor({timeout:30000});
  const changed=source.replace('Original source.','Chrome edit saved to disk.');
  const started=Date.now(); await editor.fill(changed);
  // The editor may keep a trailing empty line after fill(); disk must equal what the browser stored, byte for byte.
  const stored = () => page.evaluate(async()=>(await overleafLocalProjects.read(location.hash.slice(1))).files.find(f=>f.path==='main.tex').content);
  for(let n=0;n<100 && !(readFileSync(join(project,'main.tex'),'utf8').includes('Chrome edit saved to disk.') && readFileSync(join(project,'main.tex'),'utf8')===await stored());n++) await page.waitForTimeout(100);
  assert.equal(readFileSync(join(project,'main.tex'),'utf8'),await stored());
  assert.match(readFileSync(join(project,'main.tex'),'utf8'),/Chrome edit saved to disk\./);
  console.log('Real Chrome edit saved to original file; latency ms',Date.now()-started);
  writeFileSync(join(project,'main.tex'),source.replace('Original source.','Outside edit is protected.'));
  await editor.fill(changed.replace('Chrome edit saved to disk.','Conflicting browser edit.'));
  await page.waitForFunction(()=>document.querySelector('#local-status')?.textContent.includes('changed outside Chrome'),null,{timeout:10000});
  assert.match(readFileSync(join(project,'main.tex'),'utf8'),/Outside edit is protected/);
  const cached=await page.evaluate(async()=>{
    const state=await overleafLocalProjects.read(location.hash.slice(1));return state.files.find(f=>f.path==='main.tex').content;
  });
  assert.match(cached,/Conflicting browser edit/);
  assert.equal(readFileSync(join(project,'sections/part.tex'),'utf8'),'A dependency.\n');
  // The pending browser edit must prevent a reopen from silently replacing it with the outside version.
  await page.goto(base+'/recovery/project-workspace.html?open='+encodeURIComponent(join(project,'main.tex')));
  await page.waitForFunction(()=>document.querySelector('#status')?.textContent.includes('browser recovery'),null,{timeout:10000});
  assert.match(page.url(),/project-workspace/);
  console.log('Outside edit and browser recovery both preserved on save and reopen');
  await page.goto(base+'/recovery/project-workspace.html');
  await page.getByRole('button', { name: 'Blank project', exact: true }).click();
  assert.deepEqual(await page.getByRole('radiogroup',{name:'Save project to',exact:true}).locator('input').evaluateAll(nodes=>nodes.map(n=>[n.value,n.checked])),[['disk',true],['github',false]]);
  await page.getByRole('button', { name: 'Next', exact: true }).click(); await page.getByRole('textbox',{name:'New local project name',exact:true}).fill('First save location');
  await page.getByRole('button',{name:'Create local project',exact:true}).click();
  await chooseFolder(fresh); await page.waitForURL(/native-workspace\.html#/,{timeout:30000});
  assert.notEqual(new URL(page.url()).hash,projectID);
  assert(existsSync(join(fresh,'main.tex')));
  console.log('New project asked for its folder and saved main.tex; Mac/GitHub destination selector verified');
  console.log('Page errors:',errors.length); assert.equal(errors.length,0);
} catch(error) {
  if(page) console.log('Browser status:',await page.locator('#status').textContent().catch(()=>''),'/ save status:',await page.locator('#local-status').textContent().catch(()=>''));
  console.log('Page errors:',errors);
  throw error;
} finally {
  await context.close(); rmSync(profile,{recursive:true,force:true});
  rmSync(project,{recursive:true,force:true});rmSync(fresh,{recursive:true,force:true});
}
