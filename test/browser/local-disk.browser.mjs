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
async function chooseFolder(path) {
  await new Promise(resolve => setTimeout(resolve,500));
  const picker = execFileSync('osascript',['-e',`tell application "System Events"
    tell process "Chromium"
      set frontmost to true
      keystroke "g" using {command down, shift down}
      delay 0.3
      keystroke ${quoted(path)}
      key code 36
      delay 0.4
      key code 36
      delay 1.0
      repeat with axNode in (entire contents of window 1)
        try
          if role of axNode is "AXButton" and (name of axNode is "Edit files" or name of axNode is "Allow" or name of axNode is "Allow this time" or name of axNode is "Allow on every visit") then
            click axNode
            exit repeat
          end if
        end try
      end repeat
      return "Picker sheets remaining: " & (count of sheets of window 1)
    end tell
  end tell`],{timeout:15000,encoding:"utf8"});
  console.log(picker.trim());
}
const context = await chromium.launchPersistentContext(profile, { executablePath: executable, headless:false,
  args:['--disable-extensions-except='+extension,'--load-extension='+extension], viewport:{width:1280,height:900} });
let page;
try {
  await context.addInitScript(() => {
    chrome.runtime.connectNative = () => { throw Error('Native services disabled in the synthetic filesystem check'); };
  });
  const worker = context.serviceWorkers()[0] || await context.waitForEvent('serviceworker');
  const id = worker.url().split('/')[2], base='chrome-extension://'+id;
  page = await context.newPage();
  const errors=[]; page.on('pageerror',error=>errors.push(error.message));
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
  for(let n=0;n<100 && readFileSync(join(project,'main.tex'),'utf8')!==changed;n++) await page.waitForTimeout(100);
  assert.equal(readFileSync(join(project,'main.tex'),'utf8'),changed);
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
  await page.getByRole('textbox',{name:'New local project name',exact:true}).fill('First save location');
  assert.deepEqual(await page.getByRole('combobox',{name:'Save project to',exact:true}).locator('option').evaluateAll(nodes=>nodes.map(n=>n.value)),['disk','github']);
  await page.getByRole('button',{name:'Create local project',exact:true}).click();
  await chooseFolder(fresh); await page.waitForURL(/native-workspace\.html#/,{timeout:30000});
  assert.notEqual(new URL(page.url()).hash,projectID);
  assert(existsSync(join(fresh,'main.tex')));
  console.log('New project asked for its folder and saved main.tex; Mac/GitHub destination selector verified');
  console.log('Page errors:',errors.length); assert.equal(errors.length,0);
} catch(error) {
  if(page) console.log('Browser status:',await page.locator('#status').textContent().catch(()=>''));
  if(page) await page.screenshot({path:join(work,'disk-failure.png')}).catch(()=>{});
  throw error;
} finally {
  await context.close(); rmSync(profile,{recursive:true,force:true});
  rmSync(project,{recursive:true,force:true});rmSync(fresh,{recursive:true,force:true});
}
