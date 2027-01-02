// End-to-end device-pixel checks (Phase 3.4): a new painting is the window in device pixels, shown 1:1.
import { test, expect } from '@playwright/test';

async function newPainting(page) {
  await page.goto('index.html');
  await page.waitForFunction(() => window.app && window.app.started);
  return page.evaluate(() => {
    app.gallery.open();
    const size = [+app.gallery.newProjWidth.value, +app.gallery.newProjHeight.value];
    app.gallery.__newProject();
    const d = app.device, t = d.cvTransform, dpr = window.devicePixelRatio;
    // the canvas corner on screen, in device pixels (the transform scales about the canvas centre)
    const corner = [(t.tx + d.canvasWidth * (1 - t.s) / 2) * dpr, (t.ty + d.canvasHeight * (1 - t.s) / 2) * dpr];
    return { size, canvas: [d.canvasWidth, d.canvasHeight], s: t.s, corner };
  });
}

const onDevicePixel = (v) => Math.abs(v - Math.round(v)) < 1e-6;

test.describe('device pixels', () => {
  test.describe('DPR 2', () => {
    test.use({ viewport: { width: 800, height: 600 }, deviceScaleFactor: 2 });

    test('a new painting is the window in device pixels, shown 1:1; a size-12 stroke is 12 CSS px wide', async ({ page }) => {
      const r = await newPainting(page);
      expect(r.size).toEqual([1600, 1200]);
      expect(r.canvas).toEqual([1600, 1200]);
      expect(r.s).toBe(0.5);
      expect(r.corner.every(onDevicePixel), `${r.corner}`).toBe(true);

      // on Smooth paper: the pencil's grain on the default Canvas leaves the weave's valleys bare, whole columns of them
      await page.evaluate(() => {
        const d = app.device;
        d.doc.setPaper({ surface: 'smooth', texture: 0 }, d.bgColor);
        d.setPaintTool(1); d.setBrushSize(1, 12); d.setBrushColor(0x000000); d.setBrushOpacity(100);
      });
      await page.mouse.move(200, 300); await page.mouse.down();
      await page.mouse.move(600, 300, { steps: 20 }); await page.mouse.up();
      const n = await page.evaluate(() => {
        const d = app.device, px = d.layers[d.activeLayerIndex].colorBuffer, W = d.canvasWidth;
        let n = 0; for (let y = 540; y < 660; y++) if (px[800 + y * W] >>> 24) n++;
        return n;
      });
      expect(Math.abs(n * r.s - 12), `${n} canvas px`).toBeLessThanOrEqual(1);
    });
  });

  test.describe('DPR 2, a window larger than the largest canvas', () => {
    test.use({ viewport: { width: 1280, height: 800 }, deviceScaleFactor: 2 });

    test('the default is scaled down uniformly to the 2048 cap and fitted on device pixels', async ({ page }) => {
      const r = await newPainting(page);
      expect(r.size).toEqual([2048, 1280]);
      expect(r.s).toBe(0.625);
      expect(r.corner.every(onDevicePixel), `${r.corner}`).toBe(true);
    });
  });

  test.describe('DPR 1.5', () => {
    test.use({ viewport: { width: 853, height: 480 }, deviceScaleFactor: 1.5 });

    test('a fractional ratio rounds the size and still shows it 1:1, on device pixels', async ({ page }) => {
      const r = await newPainting(page);
      expect(r.size).toEqual([1280, 720]);
      expect(r.s).toBe(1 / 1.5);
      expect(r.corner.every(onDevicePixel), `${r.corner}`).toBe(true);
    });
  });
});
