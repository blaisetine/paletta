// End-to-end settings checks (Phase 2.5): remembered settings, refit on resize, the home-screen note.
import { test, expect } from '@playwright/test';
import path from 'node:path';
import { fileURLToPath } from 'node:url';

const ROOT = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..');

async function boot(page) {
  await page.goto('index.html');
  await page.waitForFunction(() => window.app && window.app.started);
}

test.describe('settings', () => {
  test('tool sizes, opacity, colour, swatches and the reference panel are remembered', async ({ page }) => {
    await boot(page);
    await page.evaluate(() => { app.gallery.open(); app.gallery.__newProject(); });
    await page.evaluate(() => {
      app.device.setBrushSize(0, 40);                 // brush
      app.device.setBrushSize(2, 12);                 // eraser
      app.device.setBrushOpacity(55);
      app.colorPicker.open();
      app.colorPicker.setColor(0x00ff00);
      document.getElementById('colorPicker-tabs-swatches').click();
      app.device.paintTool = 3;                       // eyedropper: a swatch click stores the colour
    });
    await page.locator('#colorPicker-swatches .swatch').nth(2).click();
    await page.evaluate(() => { app.device.paintTool = 0; app.toolbar.close(app.colorPicker); app.reference.open(); });
    await page.locator('#reference-file').setInputFiles(path.join(ROOT, 'paletta.png'));
    await page.waitForFunction(() => app.reference.file !== null);
    await page.evaluate(() => app.reference.updateTransform({ tx: 5, ty: 6, s: 1.5, r: 0.25 }));   // as the hand tool would
    const grip = await page.locator('#reference-resize').boundingBox();
    await page.mouse.move(grip.x + grip.width / 2, grip.y + grip.height / 2); await page.mouse.down();
    await page.mouse.move(grip.x + 60, grip.y + 40, { steps: 5 }); await page.mouse.up();
    const size = await page.evaluate(() => { const r = document.getElementById('reference').getBoundingClientRect(); return [r.width, r.height]; });
    await page.evaluate(() => app.reference.updateTransform({ tx: 5, ty: 6, s: 1.5, r: 0.25 }));   // the resize re-fits the image
    await page.waitForTimeout(800);                    // writes are debounced

    await boot(page);
    const r = await page.evaluate(async () => {
      app.gallery.open(); app.gallery.__newProject(); app.reference.open();
      await new Promise((resolve) => { const t = setInterval(() => { if (app.reference.cvTransform) { clearInterval(t); resolve(); } }, 20); });
      const box = document.getElementById('reference').getBoundingClientRect();
      return { brush: app.device.getBrushSize(0), eraser: app.device.getBrushSize(2), pencil: app.device.getBrushSize(1),
               opacity: app.device.getBrushOpacity(), color: app.device.getBrushColor() & 0xffffff,
               picker: app.colorPicker.colorHSV.h, swatch: app.colorPicker.getSwatches()[2],
               image: app.reference.file instanceof Blob, view: app.reference.cvTransform, size: [box.width, box.height] };
    });
    expect(r).toEqual({ brush: 40, eraser: 12, pencil: 4, opacity: 55, color: 0x00ff00, picker: 120, swatch: '#00ff00',
                        image: true, view: { tx: 5, ty: 6, s: 1.5, r: 0.25 }, size });
  });

  test('malformed remembered values fall back to the defaults', async ({ page }) => {
    await boot(page);
    await page.evaluate(async () => {
      await app.storage.setSetting('tool.sizes', ['huge', 9999]);
      await app.storage.setSetting('tool.opacity', 400);
      await app.storage.setSetting('brush.color', -5);
      await app.storage.setSetting('swatches', 'red');
      await app.storage.setSetting('reference.view', { tx: 'x' });
    });
    await boot(page);
    expect(await page.evaluate(() => ({ brush: app.device.getBrushSize(0), opacity: app.device.getBrushOpacity(),
      color: app.device.getBrushColor() & 0xffffff, swatches: app.colorPicker.getSwatches().filter(Boolean).length })))
      .toEqual({ brush: 24, opacity: 100, color: 0, swatches: 0 });
  });

  test('a resize refits the automatic view and keeps a zoomed one reachable; the new-painting size follows', async ({ page }) => {
    await page.setViewportSize({ width: 1280, height: 720 });
    await boot(page);
    await page.evaluate(() => { app.gallery.open(); app.gallery.__newProject(); });   // 1280×720
    await page.setViewportSize({ width: 800, height: 600 });
    await page.waitForFunction(() => app.device.cvTransform.s === 0.625);
    expect(await page.evaluate(() => [app.device.viewIsFit, app.gallery.newProjWidth.value, app.gallery.newProjHeight.value]))
      .toEqual([true, '800', '600']);

    await page.mouse.move(700, 500);
    await page.keyboard.down('Control'); await page.mouse.wheel(0, -200); await page.keyboard.up('Control');
    const zoomed = await page.evaluate(() => ({ ...app.device.cvTransform, fit: app.device.viewIsFit }));
    expect(zoomed.fit).toBe(false);
    await page.setViewportSize({ width: 400, height: 300 });
    await page.waitForFunction(() => window.innerWidth === 400);
    await page.evaluate(() => new Promise((r) => requestAnimationFrame(() => requestAnimationFrame(r))));
    const after = await page.evaluate(() => {
      const t = app.device.cvTransform;
      return { s: t.s, r: t.r, cx: t.tx + app.device.canvasWidth / 2, cy: t.ty + app.device.canvasHeight / 2 };
    });
    expect([after.s, after.r]).toEqual([zoomed.s, zoomed.r]);
    expect(after.cx >= 0 && after.cx <= 400 && after.cy >= 0 && after.cy <= 300).toBe(true);

    // a size the user typed stays
    await page.locator('#gallery-width').evaluate((el) => { el.value = '640'; el.dispatchEvent(new Event('input')); });
    await page.setViewportSize({ width: 900, height: 700 });
    await page.waitForFunction(() => window.innerWidth === 900);
    await page.evaluate(() => new Promise((r) => requestAnimationFrame(() => requestAnimationFrame(r))));
    expect(await page.evaluate(() => app.gallery.newProjWidth.value)).toBe('640');
  });

  test('installed (standalone) with no paintings: one note about the app’s separate storage', async ({ page }) => {
    await page.addInitScript(() => Object.defineProperty(navigator, 'standalone', { value: true }));
    await boot(page);
    await expect(page.locator('.toast', { hasText: 'keeps its own paintings' })).toBeVisible();
    await boot(page);
    await page.waitForTimeout(300);
    await expect(page.locator('.toast', { hasText: 'keeps its own paintings' })).toHaveCount(0);
  });
});
