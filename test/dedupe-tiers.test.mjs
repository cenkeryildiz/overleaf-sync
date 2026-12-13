// SPDX-License-Identifier: AGPL-3.0-only
// SIZE-03: which bundle files are left out, and that a higher TeX tier always brings the lower ones in order.
import test from 'node:test';
import assert from 'node:assert/strict';
import { dropped } from '../runtime/chrome-extension/dedupe-tiers.mjs';
import { patchTierClosure, patchRequestedTiers } from '../runtime/participant-compile/sdk-patch.mjs';

test('AFM metrics and icon packs are dropped; everything else stays', () => {
  for (const path of ['/texlive/texmf-dist/fonts/afm/public/lm/lmr10.afm', '/texlive/texmf-dist/tex/latex/openmoji/openmoji-color-all.pdf', 'build/texlive-extra/texmf-dist/tex/latex/utfsym/usym261E.tikz', '/texlive/texmf-dist/tex/latex/twemojis/twemojis.sty'])
    assert.equal(dropped(path), true, path);
  for (const path of ['/texlive/texmf-dist/fonts/type1/public/lm/lmr10.pfb', '/texlive/texmf-dist/tex/latex/circuitikz/circuitikz.sty', '/texlive/texmf-dist/tex/latex/base/openmoji.txt', '/texlive/texmf.cnf', 'build/texlive-extra'])
    assert.equal(dropped(path), false, path);
});

test('loading extra also loads recommended and basic first; nothing is loaded twice', () => {
  const pipeline = '    async reload_module_if_needed(cond, env, project_dir, data_packages_js) {\n        return data_packages_js;\n    }\n';
  const reload = new Function(`return { ${patchTierClosure(pipeline)} }`)().reload_module_if_needed;
  const call = list => reload(false, {}, '/p', list);
  return Promise.all([
    call(['/r/texlive-extra.js']).then(v => assert.deepEqual(v, ['/r/texlive-basic.js', '/r/texlive-recommended.js', '/r/texlive-extra.js'])),
    call(['/r/texlive-basic.js', '/r/texlive-recommended.js']).then(v => assert.deepEqual(v, ['/r/texlive-basic.js', '/r/texlive-recommended.js'])),
    call(['/r/texlive-basic.js']).then(v => assert.deepEqual(v, ['/r/texlive-basic.js'])),
    call(['/r/texlive-extra.js', '/r/texlive-recommended.js']).then(v => assert.deepEqual(v, ['/r/texlive-basic.js', '/r/texlive-recommended.js', '/r/texlive-extra.js'])),   // compile() hands them over sorted by name
  ]);
});

test('an explicit tier list is mounted besides the tiers the \\usepackage lines need', () => {
  const line = "        data_packages_js = Array.from(new Set(filter_map(v => v.used && v.source != 'local' && v.source != null, false))).sort();\n";
  const pick = new Function('data_packages_js', 'filter_map', patchRequestedTiers(line) + 'return data_packages_js;');
  assert.deepEqual(pick(['/r/texlive-recommended.js'], () => []), ['/r/texlive-recommended.js']);   // package-free itemize retry
  assert.deepEqual(pick(null, () => ['/r/texlive-extra.js']), ['/r/texlive-extra.js']);   // default: unchanged
  assert.throws(() => patchRequestedTiers(patchRequestedTiers(line)), /anchor changed/);
});
