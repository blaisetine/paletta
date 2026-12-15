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
    // the resize reloads the image and re-fits it when it has loaded: wait for that, or the fit would
    // land after the view set below and replace it
    await page.waitForFunction(() => app.reference.cvTransform.s === 1 && app.reference.cvTransform.r === 0);
    await page.evaluate(() => app.reference.updateTransform({ tx: 5, ty: 6, s: 1.5, r: 0.25 }));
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

  test('Reset settings, once confirmed, puts the settings and the tools back to how Paletta starts, remembered so', async ({ page }) => {
    await boot(page);
    await page.evaluate(() => { app.gallery.open(); app.gallery.__newProject(); });
    const state = () => page.evaluate(() => ({ settings: { ...app.settings.values }, brush: app.device.getBrushSize(0), knife: app.device.getBrushSize(5),
                                               opacity: app.device.getBrushOpacity(0), knifeOpacity: app.device.getBrushOpacity(5),
                                               color: app.device.getBrushColor() & 0xffffff }));
    const fresh = await state();
    await page.evaluate(() => {
      app.device.setBrushSize(0, 50); app.device.setBrushSize(5, 9);           // the brush, the palette knife
      app.device.setBrushOpacity(30, 0); app.device.setBrushOpacity(90, 5);
      app.colorPicker.setColor(0x336699);
      app.settings.open();
    });
    await page.locator('#settings input[name="settings-blending"][value="25"]').check();
    await page.locator('#settings input[name="settings-pen-curve"][value="firm"]').check();
    await page.locator('#settings-pen-size').uncheck();
    const changed = await state();
    expect(changed.settings).toMatchObject({ 'brush.blending': 25, 'pen.curve': 'firm', 'pen.size': false });
    // asked first: nothing changes until Reset is pressed in the message
    await page.locator('#settings-reset').click();
    const ask = page.locator('.toast', { hasText: 'back to how Paletta starts?' });
    await expect(ask).toBeVisible();
    expect(await state()).toEqual(changed);
    await ask.locator('button', { hasText: 'Reset' }).click();
    await expect(page.locator('.toast', { hasText: 'Settings reset.' })).toBeVisible();
    expect(await state()).toEqual({ ...fresh, color: 0x336699 });            // the colour is a choice, not a setting: it stays
    await expect(page.locator('#settings input[name="settings-blending"][value="2.5"]')).toBeChecked();
    await expect(page.locator('#settings-pen-size')).toBeChecked();
    await page.waitForTimeout(800);                                          // writes are debounced
    await boot(page);
    await page.evaluate(() => { app.gallery.open(); app.gallery.__newProject(); });
    expect(await state()).toEqual({ ...fresh, color: 0x336699 });
  });

  test('malformed remembered values fall back to the defaults', async ({ page }) => {
    await boot(page);
    await page.evaluate(async () => {
      await app.storage.setSetting('tool.sizes', ['huge', 9999]);
      await app.storage.setSetting('tool.opacity', 400);
      await app.storage.setSetting('brush.color', -5);
      await app.storage.setSetting('swatches', 'red');
      await app.storage.setSetting('reference.view', { tx: 'x' });
      await app.storage.setSetting('pen.curve', 'extreme');
      await app.storage.setSetting('pen.size', 'yes');
      await app.storage.setSetting('brush.mixing', 'oil');
      await app.storage.setSetting('brush.blending', 400);
    });
    await boot(page);
    expect(await page.evaluate(() => ({ brush: app.device.getBrushSize(0), opacity: app.device.getBrushOpacity(),
      color: app.device.getBrushColor() & 0xffffff, swatches: app.colorPicker.getSwatches().filter(Boolean).length,
      curve: app.device.penCurve, penSize: app.device.pressureSize, mixing: app.device.mixing, loading: app.device.loading })))
      .toEqual({ brush: 24, opacity: 100, color: 0, swatches: 0, curve: 1, penSize: true, mixing: 'paint', loading: 1638 });   // the medium curve and Low blending are the defaults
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

  test('settings panel: the pen pressure curve and toggles apply at once and are remembered', async ({ page }) => {
    await boot(page);
    await page.evaluate(() => { app.gallery.open(); app.gallery.__newProject(); });
    await page.locator('#toolbar-settings').click();
    await expect(page.locator('#settings')).toBeVisible();
    await expect(page.locator('input[name="settings-pen-curve"][value="medium"]')).toBeChecked();   // the default
    await page.locator('#settings label', { hasText: 'Firm' }).click();
    await page.locator('#settings label', { hasText: 'Changes the opacity' }).click();
    await page.locator('#settings-close').click();
    await expect(page.locator('#settings')).toBeHidden();

    // the stated size is the least: pressure 0.5 counts as full, so on the firm curve pressure 0.25 (about
    // an average Apple Pencil touch) adds (1/2)^2 = 1/4 of the size and full pressure doubles it; both at full opacity
    const widths = await page.evaluate(() => {
      const d = app.device, canvas = d.canvas, r = canvas.getBoundingClientRect(), s = d.cvTransform.s;
      d.setPaintTool(1); d.setBrushSize(1, 24); d.setBrushColor(0x000000); d.setBrushOpacity(100);
      const send = (type, x, y, pressure) => canvas.dispatchEvent(new PointerEvent(type, {
        pointerId: 7, pointerType: 'pen', isPrimary: true, clientX: r.left + x * s, clientY: r.top + y * s,
        pressure, buttons: type === 'pointerup' ? 0 : 1, bubbles: true, cancelable: true, composed: true }));
      const line = (y, pressure) => {
        send('pointerdown', 300, y, pressure);
        for (let x = 310; x <= 500; x += 10) send('pointermove', x, y, pressure);
        send('pointerup', 500, y, 0);
      };
      line(300, 0.25); line(420, 1);
      const px = d.layers[d.activeLayerIndex].colorBuffer, W = d.canvasWidth;
      const column = (y0, y1) => { let n = 0, full = 0; for (let y = y0; y < y1; y++) { const a = px[400 + y * W] >>> 24; if (a) n++; if (a === 255) full++; } return { n, full }; };
      return [column(270, 330), column(390, 450)];
    });
    expect(Math.abs(widths[0].n - 30)).toBeLessThanOrEqual(2);
    expect(Math.abs(widths[1].n - 48)).toBeLessThanOrEqual(2);
    expect(widths[0].full).toBeGreaterThanOrEqual(3);       // full opacity at the centre of the thin stroke

    await page.waitForTimeout(800);                          // writes are debounced
    await boot(page);
    expect(await page.evaluate(() => ({ values: app.settings.values, curve: app.device.penCurve,
      size: app.device.pressureSize, opacity: app.device.pressureOpacity,
      checked: document.querySelector('input[name="settings-pen-curve"]:checked').value })))
      .toEqual({ values: { 'brush.mixing': 'paint', 'brush.blending': 2.5, 'pen.curve': 'firm', 'pen.size': true, 'pen.opacity': false, 'view.rotate': true }, curve: 2, size: true, opacity: false, checked: 'firm' });
  });

  test('brush mixing: yellow over blue is green in Paint, a grey in Light; the choice is remembered', async ({ page }) => {
    // a yellow brush stroke into a blue band; the mean colour of its centre line just inside the band's edge,
    // where the brush carries both colours (further in, it has taken up the blue)
    const yellowOverBlue = () => page.evaluate(() => {
      const d = app.device, canvas = d.canvas, r = canvas.getBoundingClientRect(), s = d.cvTransform.s;
      const send = (type, x, y) => canvas.dispatchEvent(new PointerEvent(type, {
        pointerId: 3, pointerType: 'mouse', isPrimary: true, clientX: r.left + x * s, clientY: r.top + y * s,
        buttons: type === 'pointerup' ? 0 : 1, bubbles: true, cancelable: true, composed: true }));
      const line = (x0, x1, y) => { send('pointerdown', x0, y); for (let x = x0 + 5; x <= x1; x += 5) send('pointermove', x, y); send('pointerup', x1, y); };
      d.setBrushOpacity(100);
      d.setPaintTool(1); d.setBrushSize(1, 60); d.setBrushColor(0x0000ff);          // blue (0xRRGGBB)
      for (let y = 260; y <= 340; y += 20) line(250, 550, y);
      d.setPaintTool(0); d.setBrushSize(0, 40); d.setBrushColor(0xffff00);          // yellow
      line(150, 520, 300);
      const px = d.layers[d.activeLayerIndex].colorBuffer, W = d.canvasWidth, sum = [0, 0, 0];
      for (let x = 236; x < 256; x++) { const c = px[x + 300 * W]; sum[0] += c & 255; sum[1] += (c >> 8) & 255; sum[2] += (c >> 16) & 255; }
      return sum.map((v) => Math.round(v / 20));
    });
    await boot(page);
    await page.evaluate(() => { app.gallery.open(); app.gallery.__newProject(); });
    await page.locator('#toolbar-settings').click();
    await expect(page.locator('input[name="settings-mixing"][value="paint"]')).toBeChecked();   // the default
    await page.locator('#settings-close').click();
    const [pr, pg, pb] = await yellowOverBlue();
    expect(pg - Math.max(pr, pb), `paint ${[pr, pg, pb]}`).toBeGreaterThanOrEqual(25);

    await page.locator('#toolbar-settings').click();
    await page.locator('#settings label', { hasText: 'Light' }).click();
    await page.locator('#settings-close').click();
    await page.evaluate(() => { app.gallery.open(); app.gallery.__newProject(); });
    const [lr, lg, lb] = await yellowOverBlue();
    expect(Math.abs(lr - lg), `light ${[lr, lg, lb]}`).toBeLessThanOrEqual(12);   // a grey or blue-grey, not green
    expect(lb, `light ${[lr, lg, lb]}`).toBeGreaterThanOrEqual(lg);

    await page.waitForTimeout(800);                          // writes are debounced
    await boot(page);
    expect(await page.evaluate(() => [app.device.mixing, document.querySelector('input[name="settings-mixing"]:checked').value]))
      .toEqual(['light', 'light']);
  });

  test('blending: Low by default; High applies at once, takes up the blue sooner, and is remembered', async ({ page }) => {
    // a yellow stroke from blank canvas into a blue band; how far into the band it stays more yellow than blue
    const reach = () => page.evaluate(() => {
      const d = app.device, canvas = d.canvas, r = canvas.getBoundingClientRect(), s = d.cvTransform.s;
      const send = (type, x, y) => canvas.dispatchEvent(new PointerEvent(type, {
        pointerId: 3, pointerType: 'mouse', isPrimary: true, clientX: r.left + x * s, clientY: r.top + y * s,
        buttons: type === 'pointerup' ? 0 : 1, bubbles: true, cancelable: true, composed: true }));
      const line = (x0, x1, y) => { send('pointerdown', x0, y); for (let x = x0 + 5; x <= x1; x += 5) send('pointermove', x, y); send('pointerup', x1, y); };
      d.setBrushOpacity(100);
      d.setPaintTool(1); d.setBrushSize(1, 60); d.setBrushColor(0x0000ff);
      for (let y = 260; y <= 340; y += 20) line(250, 550, y);
      d.setPaintTool(0); d.setBrushSize(0, 40); d.setBrushColor(0xffff00);
      line(150, 520, 300);
      // the band starts at x = 220 (a 60 px line from 250); count until the stroke is nearer blue than yellow
      const px = d.layers[d.activeLayerIndex].colorBuffer, W = d.canvasWidth;
      const dist = (c, [r, g, b]) => Math.hypot((c & 255) - r, ((c >> 8) & 255) - g, ((c >> 16) & 255) - b);
      let x = 200;
      while (x < 520 && dist(px[x + 300 * W], [255, 255, 0]) < dist(px[x + 300 * W], [0, 0, 255])) x++;
      return x - 200;
    });
    await boot(page);
    await page.evaluate(() => { app.gallery.open(); app.gallery.__newProject(); });
    await page.locator('#toolbar-settings').click();
    await expect(page.locator('input[name="settings-blending"][value="2.5"]')).toBeChecked();
    await page.locator('#settings-close').click();
    const low = await reach();
    await page.locator('#toolbar-settings').click();
    await page.locator('#settings label', { hasText: 'High' }).click();
    await page.locator('#settings-close').click();
    expect(await page.evaluate(() => app.device.loading)).toBe(16384);
    await page.evaluate(() => { app.gallery.open(); app.gallery.__newProject(); });
    const high = await reach();
    expect(high, `low ${low}, high ${high}`).toBeLessThan(low);

    await page.waitForTimeout(800);                          // writes are debounced
    await boot(page);
    expect(await page.evaluate(() => [app.device.loading, document.querySelector('input[name="settings-blending"]:checked').value]))
      .toEqual([16384, '25']);
  });
});
