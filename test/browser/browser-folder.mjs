// SPDX-License-Identifier: AGPL-3.0-only
// Import first in suites that create projects: "This Mac" asks for a folder, and a headless picker cancels at once.
// Every Playwright context then gets a picker that returns a new, empty folder in the origin's private file system,
// which has the same handle API (permissions granted, createWritable, isSameEntry). local-disk.browser.mjs keeps the real picker.
import { createRequire } from 'node:module';
const { chromium } = createRequire(import.meta.url)(process.env.PLAYWRIGHT_MODULE || 'playwright');
const picker = () => {
  let count = 0;
  globalThis.showDirectoryPicker = async () => (await navigator.storage.getDirectory()).getDirectoryHandle(`picked-${Date.now()}-${count++}`, { create: true });
};
const prepared = async context => { await context.addInitScript(picker); return context; };
const launchPersistentContext = chromium.launchPersistentContext.bind(chromium), launch = chromium.launch.bind(chromium);
chromium.launchPersistentContext = async (...args) => prepared(await launchPersistentContext(...args));
chromium.launch = async (...args) => {
  const browser = await launch(...args), newContext = browser.newContext.bind(browser);
  browser.newContext = async (...options) => prepared(await newContext(...options));
  return browser;
};
