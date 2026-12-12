// End-to-end offline checks (Phase 2.4): the service worker, served under a subpath as on GitHub Pages.
import { test, expect } from '@playwright/test';

test.use({ serviceWorkers: 'allow', baseURL: 'http://127.0.0.1:4173/paletta/' });

async function controlled(page) {
  await page.goto('index.html');
  await page.waitForFunction(() => window.app && window.app.started);
  await page.evaluate(() => navigator.serviceWorker.ready);
  await page.reload();                                   // the first visit installs; the next is served by it
  await page.waitForFunction(() => window.app && window.app.started && !!navigator.serviceWorker.controller);
}

const stroke = async (page) => {
  await page.evaluate(() => { app.gallery.open(); app.gallery.__newProject(); });
  const before = await page.evaluate(() => app.device.colorBuffer.reduce((s, v) => (s + v) % 1e9, 0));
  const box = await page.locator('#canvas').boundingBox();
  await page.mouse.move(box.x + 240, box.y + 240); await page.mouse.down();    // clear of the start button
  await page.mouse.move(box.x + 360, box.y + 290, { steps: 12 }); await page.mouse.up();
  return before !== await page.evaluate(() => app.device.colorBuffer.reduce((s, v) => (s + v) % 1e9, 0));
};

test.describe('offline', () => {
  test('after one visit the app starts and paints with the network off, query strings included', async ({ page, context }) => {
    await controlled(page);
    expect(await page.evaluate(() => navigator.serviceWorker.controller.scriptURL)).toMatch(/\/paletta\/sw\.js$/);
    await context.setOffline(true);
    await page.goto('./?from=homescreen');
    await page.waitForFunction(() => window.app && window.app.started);
    expect(await stroke(page)).toBe(true);
    await context.setOffline(false);
  });

  test('a new version waits, offers a reload, asks to save unsaved work first, then takes over', async ({ page, request }) => {
    await controlled(page);
    const first = await page.evaluate(() => navigator.serviceWorker.controller.scriptURL);
    await page.evaluate(() => { window.__sameDocument = true; });
    await request.get('/__bump-sw');
    await page.evaluate(async () => (await navigator.serviceWorker.getRegistration()).update());
    const notice = page.locator('.toast', { hasText: 'A new version of Paletta is ready.' });
    await expect(notice).toBeVisible();
    await page.waitForTimeout(500);
    expect(await page.evaluate(() => window.__sameDocument)).toBe(true);    // never reloads on its own

    expect(await stroke(page)).toBe(true);                // unsaved work
    await notice.locator('button', { hasText: 'Reload' }).click();
    await expect(page.locator('#save')).toBeVisible();    // asked first
    expect(await page.evaluate(() => window.__sameDocument)).toBe(true);
    await Promise.all([page.waitForEvent('load'), page.locator('#save-no-btn').click()]);
    await page.waitForFunction(() => window.app && window.app.started);
    expect(await page.evaluate(() => window.__sameDocument)).toBe(undefined);
    const reg = await page.evaluate(async () => { const r = await navigator.serviceWorker.getRegistration(); return { waiting: !!r.waiting, active: !!r.active }; });
    expect(reg).toEqual({ waiting: false, active: true });
    expect(first).toMatch(/sw\.js$/);
  });
});
