// SPDX-License-Identifier: AGPL-3.0-only
// The tests drive ONE helper program (latex-local-host): LATEX_LOCAL_HELPER names it. The older per-purpose variables
// (LATEX_LAN_HELPER, LATEX_AGENT_HELPER, LATEX_TEX_HELPER, LATEX_RESEARCH_HELPER) are accepted as aliases for the same binary.
import { resolve } from 'node:path';
export const HOST_NAME = 'com.cenker.latex_local';
export const helperEnv = () => [process.env.LATEX_LOCAL_HELPER, process.env.LATEX_LAN_HELPER, process.env.LATEX_AGENT_HELPER, process.env.LATEX_TEX_HELPER, process.env.LATEX_RESEARCH_HELPER].find(Boolean);
export const helperPath = (fallback) => {
  const path = helperEnv() ?? fallback;
  if (!path) throw Error('Set LATEX_LOCAL_HELPER to the built latex-local-host binary (cargo build --release --manifest-path runtime/chrome-extension/native/Cargo.toml)');
  return resolve(path);
};
/** The one native-messaging registration every browser test profile needs. */
export const hostManifest = (path, root) => JSON.stringify({ name: HOST_NAME, description: 'LaTeX Local helper (test)', path, type: 'stdio', allowed_origins: [root + '/'] });
