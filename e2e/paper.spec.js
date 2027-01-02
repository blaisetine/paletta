// End-to-end checks of the painting's paper (rendering/surface.js): the New painting bar's surfaces, a painting
// saved and opened on its paper, the Paper popup, the eyedropper through the relief, and the exported image.
import { test, expect } from '@playwright/test';
import fs from 'node:fs';

async function boot(page) {
  await page.goto('index.html');
  await page.waitForFunction(() => window.app && window.app.started);
  await page.evaluate(HELPERS);
}

const paper = (page) => page.evaluate(() => ({ ...app.device.doc.paper }));
const layerSums = (page) => page.evaluate(() => app.device.layers.map((l) => l.colorBuffer.reduce((s, v, i) => (s + v * (i % 97 + 1)) % 1e9, 0)));

// A page script: the pixels of a canvas, as a hash and their number of distinct colours.
const HELPERS = `
window.__pixels = (c) => {
  const px = new Uint32Array(c.getContext('2d').getImageData(0, 0, c.width, c.height).data.buffer);
  let h = 0x811c9dc5;
  for (let i = 0; i < px.length; i++) h = Math.imul(h ^ px[i], 16777619) >>> 0;
  return { size: [c.width, c.height], hash: h, colors: new Set(px).size };
};
`;
// The canvas as the screen shows it, its lighting finished.
const shown = (page) => page.evaluate(() => window.__pixels(app.device.getCanvas()));

// A new painting from the bar, on `surface` (by its swatch's name; the one pressed when left out).
async function newPainting(page, surface) {
  await page.evaluate(() => app.gallery.open());
  await page.locator('#gallery-files-newProject .img').click();
  await expect(page.locator('#gallery-new')).toBeVisible();
  if (surface) await page.locator('#gallery-surface').getByRole('button', { name: surface, exact: true }).click();
  await page.locator('#gallery-create-btn').click();
  await expect(page.locator('#mainframe')).toBeVisible();
  await page.evaluate(() => { if (app.info.isOpen) app.info.close(); });        // Help, shown on the first painting
}

// The painting's one layer all in one opaque colour (A|B|G|R), shown.
const flat = (page, color) => page.evaluate((color) => {
  const d = app.device;
  d.layers[d.activeLayerIndex].colorBuffer.fill(color);
  d.layers[d.activeLayerIndex].tiles.fill(1);
  d.backBufferValid = false;
  d.isCanvasDirty = true;
  d.present(0, 0, d.canvasWidth, d.canvasHeight);
}, color);

test.describe('the paper', () => {
  test('the New painting bar offers the surfaces, Canvas first picked; the one picked is remembered, painted on, saved and opened again', async ({ page }) => {
    await boot(page);
    await page.evaluate(() => app.gallery.open());
    await page.locator('#gallery-files-newProject .img').click();
    const swatches = page.locator('#gallery-surface button');
    await expect(swatches).toHaveCount(4);
    expect(await swatches.evaluateAll((b) => b.map((e) => [e.getAttribute('aria-label'), e.getAttribute('aria-pressed')])))
      .toEqual([['Smooth paper', 'false'], ['Canvas', 'true'], ['Fine linen', 'false'], ['Cold-press', 'false']]);
    await page.locator('#gallery-files-newProject .img').click();                // closed again
    await newPainting(page, 'Fine linen');
    expect(await paper(page)).toEqual({ surface: 'linen', texture: 50 });

    const box = await page.locator('#canvas').boundingBox();
    await page.mouse.move(box.x + 240, box.y + 240); await page.mouse.down();
    await page.mouse.move(box.x + 380, box.y + 300, { steps: 12 }); await page.mouse.up();
    const painted = await layerSums(page);
    expect(painted.some((v) => v > 0)).toBe(true);                                 // the stroke painted
    expect(await page.evaluate(() => app.device.isCanvasDirty)).toBe(true);
    await page.evaluate(() => app.gallery.open());
    await page.locator('#save-name').fill('on linen');
    await page.locator('#save-yes-btn').click();
    await expect(page.locator('#save')).toBeHidden();
    await page.waitForTimeout(800);                                                // writes are debounced

    await boot(page);
    await page.evaluate(() => app.gallery.open());
    await page.locator('#gallery-files-newProject .img').click();
    await expect(page.locator('#gallery-surface button[aria-pressed="true"]')).toHaveAttribute('aria-label', 'Fine linen');
    await page.locator('#gallery-files-newProject .img').click();
    await page.locator('#gallery-files .fileItem .img').nth(1).click();
    await page.waitForFunction(() => document.getElementById('mainframe').style.display === 'block');
    expect(await paper(page)).toEqual({ surface: 'linen', texture: 50 });
    expect(await layerSums(page)).toEqual(painted);
  });

  test('the Paper popup changes the surface, its texture and colour on the display, never the paint; not while recording', async ({ page }) => {
    await boot(page);
    await newPainting(page);
    await flat(page, 0xff4080c0);
    const sums = await layerSums(page);
    expect((await shown(page)).colors).toBeGreaterThan(20);                        // Canvas at 50 %: the relief shows

    await page.evaluate(() => app.layerPanel.open());
    await expect(page.locator('#layers-paper-info')).toHaveText('Canvas · texture 50 %');
    await page.locator('#layers-paper').click();
    const popup = page.locator('#layers-paper-popup');
    await expect(popup).toBeVisible();
    await popup.getByRole('button', { name: 'Smooth paper', exact: true }).click();
    expect(await paper(page)).toEqual({ surface: 'smooth', texture: 50 });
    expect((await shown(page)).colors).toBe(1);                                    // Smooth has no relief
    await popup.getByRole('button', { name: 'Cold-press', exact: true }).click();
    const cold = await shown(page);
    expect(cold.colors).toBeGreaterThan(20);
    const slider = page.locator('#layers-paper-texture');
    await slider.focus();
    for (let i = 0; i < 4; i++) await slider.press('ArrowRight');
    expect(await paper(page)).toEqual({ surface: 'coldpress', texture: 70 });
    await expect(page.locator('#layers-paper-texture-value')).toHaveText('70 %');
    expect(await shown(page)).not.toEqual(cold);
    for (let i = 0; i < 14; i++) await slider.press('ArrowLeft');
    expect((await paper(page)).texture).toBe(0);
    expect((await shown(page)).colors).toBe(1);                                    // texture 0: the paint alone
    // a drag on the slider: the texture follows the finger
    const track = await slider.boundingBox();
    await page.mouse.move(track.x + 2, track.y + track.height / 2); await page.mouse.down();
    await page.mouse.move(track.x + track.width * 0.3, track.y + track.height / 2, { steps: 4 });
    await page.mouse.up();
    expect((await paper(page)).texture).toBeGreaterThan(20);
    expect((await shown(page)).colors).toBeGreaterThan(20);
    const dragged = await paper(page);
    // the colour: the paper under transparent paint
    const bg = await page.evaluate(() => app.device.doc.bgColor >>> 0);
    await page.locator('#layers-paper-color').evaluate((e) => { e.value = '#203040'; e.dispatchEvent(new Event('change')); });
    expect(await page.evaluate(() => app.device.doc.bgColor >>> 0)).toBe(0xff403020);
    expect(await layerSums(page)).toEqual(sums);                                    // the paint never changed
    // each change committed is one undo step: the colour, then the whole drag; redo takes them again
    await page.evaluate(() => app.history.prev());
    expect(await page.evaluate(() => app.device.doc.bgColor >>> 0)).toBe(bg);
    await page.evaluate(() => app.history.prev());
    expect(await paper(page)).toEqual({ surface: 'coldpress', texture: 0 });
    await expect(page.locator('#layers-paper-texture-value')).toHaveText('0 %');
    await page.evaluate(() => { app.history.next(); app.history.next(); });
    expect([await paper(page), await page.evaluate(() => app.device.doc.bgColor >>> 0)]).toEqual([dragged, 0xff403020]);
    expect(await layerSums(page)).toEqual(sums);

    // while recording, the popup shows the paper without changing it
    await page.evaluate(() => {
      Object.defineProperty(app.collabUI, 'isRecording', { get: () => true, configurable: true });
      app.layerPanel.paper.render();
    });
    await expect(page.locator('#layers-paper-note')).toBeVisible();
    const before = await paper(page);
    await popup.getByRole('button', { name: 'Canvas', exact: true }).click({ force: true });
    expect(await paper(page)).toEqual(before);
  });

  test('the eyedropper takes the paint, not the relief; the image exported has the relief at full strength, whatever the zoom', async ({ page }) => {
    await boot(page);
    await newPainting(page);
    await flat(page, 0xff4080c0);
    const box = await page.locator('#canvas').boundingBox();
    const picked = await page.evaluate(([x, y]) => {
      const lit = new Set();
      for (let k = 0; k < 24; k++) {
        app.eyeDropper.open(true);
        app.eyeDropper.bind(app.device, { pageX: x + k * 7, pageY: y + k * 3 });
        lit.add(app.eyeDropper.color);
        app.eyeDropper.close();
      }
      return [...lit];
    }, [box.x + 200, box.y + 150]);
    expect(picked).toEqual([0xc08040]);                                             // 0xRRGGBB of A|B|G|R 0xff4080c0

    const full = await shown(page);                                                  // a new painting shows 1:1
    expect(await page.evaluate(() => app.device.cvTransform.s * devicePixelRatio)).toBe(1);
    expect(full.colors).toBeGreaterThan(20);
    // zoomed out to 25 %, the display's relief fades; the image does not
    await page.evaluate(() => { const t = app.device.cvTransform; app.device.updateTransform({ ...t, s: 0.25 / devicePixelRatio }); });
    await page.waitForTimeout(400);
    expect(await shown(page)).not.toEqual(full);

    await page.evaluate(() => app.gallery.open());
    await page.locator('#save-name').fill('relief');
    await page.locator('#save-yes-btn').click();
    await expect(page.locator('#save')).toBeHidden();
    const tile = await page.locator('#gallery-files .fileItem .img').nth(1).boundingBox();
    await page.mouse.move(tile.x + tile.width / 2, tile.y + tile.height / 2);
    await page.mouse.down(); await page.waitForTimeout(700); await page.mouse.up();
    await page.locator('#gallery-export-btn').click();
    const download = page.waitForEvent('download');
    await page.locator('#gallery-export-gallery-btn').click();
    const png = fs.readFileSync(await (await download).path());
    const image = await page.evaluate(async (b64) => {
      const bytes = Uint8Array.from(atob(b64), (ch) => ch.charCodeAt(0));
      const bitmap = await createImageBitmap(new Blob([bytes], { type: 'image/png' }));
      const c = document.createElement('canvas');
      c.width = bitmap.width; c.height = bitmap.height;
      c.getContext('2d').drawImage(bitmap, 0, 0);
      return window.__pixels(c);
    }, png.toString('base64'));
    expect(image).toEqual(full);
  });
});
