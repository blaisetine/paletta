// The palette knife in the app: its toolbar button, a smear with the mouse, its remembered size.
import { test, expect } from '@playwright/test';

async function boot(page) {
  await page.goto('index.html');
  await page.waitForFunction(() => window.app && window.app.started);
}

test.describe('palette knife', () => {
  test('the button shows the knife and selects it; a mouse drag smears red into white without adding paint', async ({ page }) => {
    await boot(page);
    await page.evaluate(() => { app.gallery.open(); app.gallery.__newProject(); });
    const button = page.locator('#toolbar-paletteKnifeTool');
    expect(await button.evaluate((el) => getComputedStyle(el).backgroundImage)).toMatch(/palette-knife-button\.png/);
    await button.click();
    await expect(button).toHaveClass(/is-selected/);
    expect(await page.evaluate(() => app.device.paintTool)).toBe(5);

    // paint a red block with the pencil, then drag the knife from it into the white layer paint
    const result = await page.evaluate(() => {
      const d = app.device, canvas = d.canvas, r = canvas.getBoundingClientRect(), s = d.cvTransform.s;
      const px = d.layers[d.activeLayerIndex].colorBuffer, W = d.canvasWidth;
      for (let y = 250; y < 350; y++) for (let x = 0; x < 500; x++) px[x + y * W] = x < 200 ? 0xff1e14dc : 0xffffffff;
      const send = (type, x, y) => canvas.dispatchEvent(new PointerEvent(type, {
        pointerId: 4, pointerType: 'mouse', isPrimary: true, clientX: r.left + x * s, clientY: r.top + y * s,
        buttons: type === 'pointerup' ? 0 : 1, bubbles: true, cancelable: true, composed: true }));
      d.setBrushSize(5, 30);
      send('pointerdown', 150, 300);
      for (let x = 155; x <= 450; x += 5) send('pointermove', x, 300);
      send('pointerup', 450, 300);
      const g = (x) => (px[x + 300 * W] >> 8) & 255;
      return { near: g(215), far: g(440), alpha: px[215 + 300 * W] >>> 24, untouched: px[100 + 260 * W] === 0xff1e14dc };
    });
    expect(result.near, JSON.stringify(result)).toBeLessThan(200);       // red carried into the white
    expect(result.far, JSON.stringify(result)).toBeGreaterThanOrEqual(250);
    expect(result.alpha).toBe(255);
    expect(result.untouched).toBe(true);
  });

  test('its size is remembered with the other tools', async ({ page }) => {
    await boot(page);
    await page.evaluate(() => app.device.setBrushSize(5, 41));
    await page.waitForTimeout(800);                          // writes are debounced
    await boot(page);
    expect(await page.evaluate(() => [app.device.getBrushSize(5), app.device.getBrushSize(0)])).toEqual([41, 24]);
  });
});
