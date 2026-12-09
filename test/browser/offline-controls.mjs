// SPDX-License-Identifier: MIT
export async function clickDownloadItem(page, label) {
  await page.getByRole('button', { name: 'File', exact: true }).click();
  await page.locator('a').filter({ hasText: /^Download\s*chevron_right$/ }).hover();
  await page.getByRole('menuitem', { name: label, exact: true }).click();
}
export async function downloadProjectFile(page, label, path) {
  const [download] = await Promise.all([page.waitForEvent('download'), clickDownloadItem(page, label)]);
  await download.saveAs(path);
}
