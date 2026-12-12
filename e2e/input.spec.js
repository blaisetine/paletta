// End-to-end input checks (Phase 1.4): real mouse input on panels and the canvas, and synthetic
// pointer sequences for what Playwright cannot drive natively (pen, multi-touch, cancel).
import { test, expect } from '@playwright/test';

test.describe('input', () => {
  let errors;

  test.beforeEach(async ({ page }) => {
    errors = [];
    page.on('pageerror', (e) => errors.push('pageerror: ' + e.message));
    page.on('console', (m) => { if (m.type() === 'error') errors.push('console: ' + m.text()); });
    await page.goto('index.html');
    await page.waitForFunction(() => window.app && window.app.started);
    await page.evaluate(() => {
      app.gallery.open();
      app.gallery.__newProject();
      // pointer helpers: dispatch a PointerEvent at canvas-relative CSS coordinates
      window.__ptr = (type, id, pointerType, x, y, extra = {}) => {
        const r = window.__screen || app.device.canvas.getBoundingClientRect(); // fingers stay put on screen while the view moves
        const target = extra.target || app.device.canvas;
        target.dispatchEvent(new PointerEvent(type, {
          pointerId: id, pointerType, isPrimary: !!extra.primary, clientX: r.left + x, clientY: r.top + y,
          pressure: type === 'pointerup' ? 0 : 0.5, buttons: type === 'pointerup' || type === 'pointercancel' ? 0 : 1,
          bubbles: true, cancelable: true, composed: true,
        }));
      };
      window.__sum = () => { let s = 0; for (const l of app.device.layers) for (const v of l.colorBuffer) s = (s + v) % 1e9; return s; };
    });
  });

  test.afterEach(async () => {
    expect(errors).toEqual([]);
  });

  test.afterEach(async () => {
    expect(errors).toEqual([]);                              // CSP violations are console errors too
  });

  test('mouse: layer panel buttons and the visibility icon work (no pointer capture on panels)', async ({ page }) => {
    await page.evaluate(() => app.layerPanel.open());
    await page.locator('#layers-add').click();
    expect(await page.evaluate(() => app.layerPanel.layers.length)).toBe(2);
    await page.locator('#layers-duplicate').click();
    expect(await page.evaluate(() => app.layerPanel.layers.length)).toBe(3);
    await page.locator('#layers-merge').click();
    expect(await page.evaluate(() => app.layerPanel.layers.length)).toBe(2);
    await page.locator('#layers-delete').click();
    expect(await page.evaluate(() => app.layerPanel.layers.length)).toBe(1);
    await page.locator('.layer-visible').first().click();
    expect(await page.evaluate(() => app.layerPanel.layers[0].visible)).toBe(false);
  });

  test('mouse: a swatch click sets the brush colour; the start button toggles the toolbar; the image tool opens a file chooser', async ({ page }) => {
    await page.evaluate(() => {
      app.colorPicker.open();
      document.getElementById('colorPicker-tabs-swatches').click();
      document.querySelector('#colorPicker-swatches .swatch').style.backgroundColor = 'rgb(10, 200, 30)';
    });
    await page.locator('#colorPicker-swatches .swatch').first().click();
    expect(await page.evaluate(() => app.device.brushColor)).toBe(0x1ec80a);        // B|G|R, like the pixels
    await page.evaluate(() => app.toolbar.close(app.colorPicker));
    const shown = () => page.evaluate(() => app.toolbar.__visible);
    expect(await shown()).toBe(true);                     // a new project opens with the toolbar shown
    await page.locator('#startButton').click();
    expect(await shown()).toBe(false);
    await page.locator('#startButton').click();
    expect(await shown()).toBe(true);
    const chooser = page.waitForEvent('filechooser', { timeout: 3000 });
    await page.locator('#toolbar-imageTool').click();     // the button centre, where a user taps
    expect(await chooser).toBeTruthy();
  });

  test('mouse: a stroke is drawn through the frame queue and committed as one record', async ({ page }) => {
    const before = await page.evaluate(() => ({ sum: __sum(), index: app.history.index }));
    const box = await page.locator('#canvas').boundingBox();
    await page.mouse.move(box.x + 60, box.y + 60);
    await page.mouse.down();
    for (let i = 1; i <= 25; i++) await page.mouse.move(box.x + 60 + i * 6, box.y + 60 + i * 3);
    await page.mouse.up();
    const after = await page.evaluate(() => ({ sum: __sum(), index: app.history.index, queued: app.device.sampleQueue.length }));
    expect(after.sum).not.toBe(before.sum);
    expect(after.index).toBe(before.index + 1);
    expect(after.queued).toBe(0);
  });

  test('batched samples draw the same pixels as per-move drawing, with one putImageData per frame', async ({ page }) => {
    const r = await page.evaluate(() => {
      const ctx = app.device.context;
      const put = ctx.putImageData.bind(ctx);
      let puts = 0;
      ctx.putImageData = (...a) => { puts++; put(...a); };
      const screen = () => { const d = ctx.getImageData(0, 0, ctx.canvas.width, ctx.canvas.height).data; let s = 0; for (let i = 0; i < d.length; i++) s = (s * 31 + d[i]) % 1e9; return s; };
      const stroke = (drainEach) => {
        puts = 0;
        __ptr('pointerdown', 61, 'pen', 40, 200, { primary: true });
        for (let k = 1; k <= 24; k++) {
          __ptr('pointermove', 61, 'pen', 40 + k * 9, 200 + (k % 5) * 7);
          if (drainEach) app.device.__drainSamples();
        }
        __ptr('pointerup', 61, 'pen', 256, 228);
        return { layer: __sum(), screen: screen(), puts };
      };
      const s0 = __sum();
      const direct = stroke(true);
      app.history.prev();
      const undone = __sum() === s0;
      const batched = stroke(false);
      return { drew: direct.layer !== s0, undone, sameLayer: batched.layer === direct.layer, sameScreen: batched.screen === direct.screen,
               directPuts: direct.puts >= 24, batchedPuts: batched.puts };
    });
    expect(r).toEqual({ drew: true, undone: true, sameLayer: true, sameScreen: true, directPuts: true, batchedPuts: 1 });
  });

  test('palm first, then pen: the palm stroke is discarded and the pen draws', async ({ page }) => {
    const r = await page.evaluate(() => {
      const s0 = __sum(), i0 = app.history.index;
      __ptr('pointerdown', 11, 'touch', 100, 100, { primary: true });
      for (let k = 1; k <= 10; k++) __ptr('pointermove', 11, 'touch', 100 + k * 8, 100 + k * 4);
      app.device.__drainSamples();                       // the palm has painted
      const palmPainted = __sum() !== s0;
      __ptr('pointerdown', 12, 'pen', 300, 200, { primary: true });
      const afterCancel = __sum() === s0;
      for (let k = 1; k <= 10; k++) __ptr('pointermove', 12, 'pen', 300 - k * 10, 200);
      __ptr('pointerup', 12, 'pen', 200, 200);
      __ptr('pointermove', 11, 'touch', 190, 150);       // the palm keeps resting: ignored
      __ptr('pointerup', 11, 'touch', 190, 150);
      return { palmPainted, afterCancel, penDrew: __sum() !== s0, records: app.history.index - i0 };
    });
    expect(r).toEqual({ palmPainted: true, afterCancel: true, penDrew: true, records: 1 });
  });

  test('a touch within 500 ms of the pen lifting paints nothing', async ({ page }) => {
    const r = await page.evaluate(() => {
      const s0 = __sum(), i0 = app.history.index;
      __ptr('pointerdown', 71, 'pen', 60, 260, { primary: true });
      for (let k = 1; k <= 8; k++) __ptr('pointermove', 71, 'pen', 60 + k * 10, 260);
      __ptr('pointerup', 71, 'pen', 140, 260);
      const s1 = __sum();
      __ptr('pointerdown', 72, 'touch', 200, 100, { primary: true });   // the resting hand, right after
      for (let k = 1; k <= 8; k++) __ptr('pointermove', 72, 'touch', 200 + k * 10, 100 + k * 5);
      __ptr('pointerup', 72, 'touch', 280, 140);
      return { penDrew: s1 !== s0, palmIgnored: __sum() === s1, records: app.history.index - i0 };
    });
    expect(r).toEqual({ penDrew: true, palmIgnored: true, records: 1 });
  });

  test('pinch within 250 ms becomes a view gesture; then a one-finger stroke draws', async ({ page }) => {
    const r = await page.evaluate(() => {
      const s0 = __sum(), i0 = app.history.index, scale0 = app.device.cvTransform.s;
      window.__screen = app.device.canvas.getBoundingClientRect();
      __ptr('pointerdown', 21, 'touch', 200, 200, { primary: true });
      __ptr('pointermove', 21, 'touch', 204, 202);
      __ptr('pointerdown', 22, 'touch', 260, 200);
      for (let k = 1; k <= 10; k++) { __ptr('pointermove', 21, 'touch', 204 - k * 5, 202); __ptr('pointermove', 22, 'touch', 260 + k * 5, 200); }
      __ptr('pointerup', 22, 'touch', 310, 200);
      __ptr('pointerup', 21, 'touch', 154, 202);
      const pinch = { unchanged: __sum() === s0, records: app.history.index - i0, zoomed: app.device.cvTransform.s > scale0,
                      handToolReleased: app.handTool.target === null };
      window.__screen = null;
      __ptr('pointerdown', 31, 'touch', 120, 120, { primary: true });
      for (let k = 1; k <= 10; k++) __ptr('pointermove', 31, 'touch', 120 + k * 6, 120);
      __ptr('pointerup', 31, 'touch', 180, 120);
      return { ...pinch, strokeDrew: __sum() !== s0, strokeRecords: app.history.index - i0 };
    });
    expect(r).toEqual({ unchanged: true, records: 0, zoomed: true, handToolReleased: true, strokeDrew: true, strokeRecords: 1 });
  });

  test('pinch works on a locked layer too', async ({ page }) => {
    const zoomed = await page.evaluate(() => {
      app.layerPanel.toggleLayerLocked(0);
      const scale0 = app.device.cvTransform.s;
      window.__screen = app.device.canvas.getBoundingClientRect();
      __ptr('pointerdown', 41, 'touch', 200, 200, { primary: true });
      __ptr('pointerdown', 42, 'touch', 240, 200);
      for (let k = 1; k <= 5; k++) __ptr('pointermove', 42, 'touch', 240 + k * 10, 200);
      __ptr('pointerup', 42, 'touch', 290, 200);
      __ptr('pointerup', 41, 'touch', 200, 200);
      return app.device.cvTransform.s > scale0 && app.handTool.target === null;
    });
    expect(zoomed).toBe(true);
  });

  test('pointercancel mid-stroke keeps the stroke (committed, not reverted)', async ({ page }) => {
    const r = await page.evaluate(() => {
      const s0 = __sum(), i0 = app.history.index;
      __ptr('pointerdown', 51, 'pen', 100, 150, { primary: true });
      for (let k = 1; k <= 10; k++) __ptr('pointermove', 51, 'pen', 100 + k * 10, 150);
      __ptr('pointercancel', 51, 'pen', 200, 150);
      return { drew: __sum() !== s0, records: app.history.index - i0, stencilClear: app.device.stencilBuffer.every((w) => w === 0) };
    });
    expect(r).toEqual({ drew: true, records: 1, stencilClear: true });
  });

  test('ctrl+wheel zooms at the cursor and keeps the canvas point under it', async ({ page }) => {
    const box = await page.locator('#canvas').boundingBox();
    const px = box.x + box.width * 0.3, py = box.y + box.height * 0.6;
    const before = await page.evaluate(([x, y]) => ({ ...app.device.toCanvasCoords(x, y), s: app.device.cvTransform.s }), [px, py]);
    await page.mouse.move(px, py);
    await page.keyboard.down('Control');
    await page.mouse.wheel(0, -100);
    await page.keyboard.up('Control');
    await page.waitForTimeout(100);
    const after = await page.evaluate(([x, y]) => ({ p: app.device.toCanvasCoords(x, y), s: app.device.cvTransform.s }), [px, py]);
    expect(after.s).toBeGreaterThan(before.s);                          // zoomed in
    expect(Math.abs(after.p.x - before.x)).toBeLessThan(1.5);
    expect(Math.abs(after.p.y - before.y)).toBeLessThan(1.5);
  });
});
