// End-to-end platform checks (Phase 2.3): exports without third-party services, the CSP, and
// nothing leaving the origin.
import { test, expect } from '@playwright/test';

test.describe('platform', () => {
  let errors, external;

  test.beforeEach(async ({ page, baseURL }) => {
    errors = []; external = [];
    page.on('pageerror', (e) => errors.push('pageerror: ' + e.message));
    page.on('console', (m) => { if (m.type() === 'error') errors.push('console: ' + m.text()); });
    page.on('request', (r) => {
      const u = r.url();
      if (!u.startsWith(baseURL) && !u.startsWith('data:') && !u.startsWith('blob:')) external.push(u);
    });
    await page.addInitScript(() => {
      window.__violations = [];
      document.addEventListener('securitypolicyviolation', (e) => window.__violations.push(e.violatedDirective + ' ' + e.blockedURI));
    });
    await page.goto('index.html');
    await page.waitForFunction(() => window.app && window.app.started);
  });

  test.afterEach(async ({ page }) => {
    expect(await page.evaluate(() => window.__violations)).toEqual([]);
    expect(errors).toEqual([]);
    expect(external).toEqual([]);
  });

  async function savedPainting(page, canShare) {
    await page.evaluate((canShare) => {
      window.__shared = [];
      navigator.canShare = () => canShare;
      navigator.share = (data) => { window.__shared.push(data.files.map((f) => [f.name, f.type, f.size > 0])); return Promise.resolve(); };
      app.gallery.open(); app.gallery.__newProject();
    }, canShare);
    const box = await page.locator('#canvas').boundingBox();
    await page.mouse.move(box.x + 250, box.y + 250); await page.mouse.down();
    await page.mouse.move(box.x + 350, box.y + 290, { steps: 10 }); await page.mouse.up();
    await page.evaluate(() => app.gallery.open());
    await page.locator('#save-name').fill('sunset');
    await page.locator('#save-yes-btn').click();
    await expect(page.locator('#save')).toBeHidden();
    // a held press selects the painting and slides the thumbnails down to show its menu
    const tile = await page.locator('#gallery-files .fileItem .img').nth(1).boundingBox();
    await page.mouse.move(tile.x + tile.width / 2, tile.y + tile.height / 2);
    await page.mouse.down();
    await page.waitForTimeout(700);
    await page.mouse.up();
    await expect(page.locator('#gallery-edit')).toBeVisible();
    await page.locator('#gallery-export-btn').click();
    await expect(page.locator('#gallery-export')).toBeVisible();
  }

  test('export: Image and Project download; Share stays hidden where files cannot be shared', async ({ page }) => {
    await savedPainting(page, false);
    await expect(page.locator('#gallery-export-share-btn')).toBeHidden();
    const image = page.waitForEvent('download');
    await page.locator('#gallery-export-gallery-btn').click();
    expect((await image).suggestedFilename()).toBe('sunset.png');
    const project = page.waitForEvent('download');
    await page.locator('#gallery-export-project-btn').click();
    expect((await project).suggestedFilename()).toBe('sunset.paletta');
  });

  test('export: Share hands the PNG to the system share sheet', async ({ page }) => {
    await savedPainting(page, true);
    await page.locator('#gallery-export-share-btn').click();
    expect(await page.evaluate(() => window.__shared)).toEqual([[['sunset.png', 'image/png', true]]]);
  });

  test('the reference panel Browse button opens a file chooser (no inline handler)', async ({ page }) => {
    await page.evaluate(() => { app.gallery.open(); app.gallery.__newProject(); app.reference.open(); });
    await expect(page.locator('#reference')).toBeVisible();
    const chooser = page.waitForEvent('filechooser', { timeout: 3000 });
    await page.locator('#reference-file-browse-btn').click();
    expect(await chooser).toBeTruthy();
  });

  test('the CSP is in place and blocks remote scripts', async ({ page }) => {
    const blocked = await page.evaluate(() => new Promise((resolve) => {
      const s = document.createElement('script');
      s.src = 'https://example.invalid/x.js';
      s.onerror = () => resolve(true);
      s.onload = () => resolve(false);
      document.head.appendChild(s);
    }));
    expect(blocked).toBe(true);
    expect(await page.evaluate(() => window.__violations.splice(0))).toEqual(['script-src-elem https://example.invalid/x.js']);
    errors.splice(0); external.splice(0);                    // the expected violation logs an error
  });
});
