// End-to-end smoke test: drives the real app in Chromium.
import { test, expect } from '@playwright/test';
import path from 'node:path';

const ROOT = path.resolve(import.meta.dirname, '..');

test.describe('smoke', () => {
  let errors, external;

  test.beforeEach(async ({ page, baseURL }) => {
    errors = []; external = [];
    page.on('pageerror', (e) => errors.push('pageerror: ' + e.message));
    page.on('console', (m) => { if (m.type() === 'error') errors.push('console: ' + m.text()); });
    page.on('request', (r) => {
      const u = r.url();
      if (!u.startsWith(baseURL) && !u.startsWith('data:') && !u.startsWith('blob:') && !u.startsWith('ws:')) external.push(u);
    });
    await page.goto('index.html');
    await page.waitForFunction(() => window.app && window.app.device && window.app.device.canvas);
    const created = await page.evaluate(() => {
      app.gallery.open();
      app.gallery.newProjBgColor.value = '#ff8000';
      app.gallery.__newProject();
      return { layers: app.device.layers.length, bg: (app.device.bgColor >>> 0).toString(16) };
    });
    expect(created).toEqual({ layers: 1, bg: 'ff0080ff' });   // A|B|G|R byte order
  });

  test.afterEach(async () => {
    expect(errors).toEqual([]);
    expect(external).toEqual([]);                            // no third-party requests (E13)
  });

  const checksum = (page) => page.evaluate(() => {
    let s = 0;
    for (const l of app.device.layers) for (const v of l.colorBuffer) s = (s + v) % 1e9;
    return s;
  });

  async function scribble(page, dx) {
    const box = await page.locator('#canvas').boundingBox();
    const cx = box.x + box.width / 2 + dx, cy = box.y + box.height / 2;
    await page.mouse.move(cx - 80, cy - 40);
    await page.mouse.down();
    for (let i = 0; i <= 20; i++) await page.mouse.move(cx - 80 + i * 8, cy - 40 + Math.sin(i / 3) * 30);
    for (let i = 20; i >= 5; i--) await page.mouse.move(cx - 80 + i * 8, cy - 30 + Math.sin(i / 3) * 30);
    await page.mouse.up();
    await page.waitForTimeout(150);
  }

  test('stroke, undo and redo are exact', async ({ page }) => {
    const s0 = await checksum(page);
    await scribble(page, 0);
    const s1 = await checksum(page);
    expect(s1).not.toBe(s0);
    await page.evaluate(() => app.history.prev());
    expect(await checksum(page)).toBe(s0);
    await page.evaluate(() => app.history.next());
    expect(await checksum(page)).toBe(s1);
  });

  test('add layer, merge down, add and delete top, undo: device follows the panel', async ({ page }) => {
    await page.evaluate(() => app.layerPanel.addLayer(true));
    await scribble(page, 40);
    const r = await page.evaluate(() => {
      const lp = app.layerPanel;
      lp.mergeLayer(lp.activeLayerIndex);
      const n1 = lp.layers.length;
      lp.addLayer(true); lp.deleteLayer(lp.activeLayerIndex);
      const n2 = lp.layers.length;
      app.history.prev(); app.history.prev(); app.history.prev();
      return { n1, n2, n3: lp.layers.length, ok: app.device.colorBuffer === lp.layers[lp.activeLayerIndex].colorBuffer };
    });
    expect(r).toEqual({ n1: 1, n2: 1, n3: 2, ok: true });
  });

  test('image import adds a painted layer', async ({ page }) => {
    await page.locator('#imageTool-file').setInputFiles(path.join(ROOT, 'paletta.png'));
    await page.waitForFunction(() => app.layerPanel.layers.length === 2);
    expect(await page.evaluate(() => app.device.colorBuffer.some((v) => v !== 0))).toBe(true);
  });
});
