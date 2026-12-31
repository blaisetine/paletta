/* global __view */
// End-to-end view checks (UI item 6): the painting cannot be lost off-screen, gestures work beside
// the canvas, zoom limits follow the fit, wheel conventions, late pinches, palm restore and the
// new-painting size fields.
import { test, expect } from '@playwright/test';

/** Opens the app with a new painting; `size` types the width and height first. */
async function open(page, size) {
  await page.goto('index.html');
  await page.waitForFunction(() => window.app && window.app.started);
  await page.evaluate((sz) => {
    app.gallery.open();
    if (sz) {
      app.gallery.newProjWidth.value = sz[0];
      app.gallery.newProjHeight.value = sz[1];
    }
    app.gallery.__newProject();
    // a PointerEvent at window coordinates, on the canvas or the stage beside it
    window.__ptr = (type, id, pointerType, x, y, target = app.device.canvas) => {
      target.dispatchEvent(new PointerEvent(type, {
        pointerId: id, pointerType, isPrimary: id % 10 === 1, clientX: x, clientY: y,
        pressure: type === 'pointerup' ? 0 : 0.5, buttons: type === 'pointerup' ? 0 : 1,
        bubbles: true, cancelable: true, composed: true,
      }));
    };
    window.__sum = () => { let s = 0; for (const l of app.device.layers) for (const v of l.colorBuffer) s = (s + v) % 1e9; return s; };
    window.__view = () => {
      const r = app.device.canvas.getBoundingClientRect(), t = app.device.cvTransform;
      return { left: r.left, right: r.right, top: r.top, bottom: r.bottom, tx: t.tx, ty: t.ty, s: t.s, fit: app.device.viewIsFit };
    };
  }, size);
}

const view = (page) => page.evaluate(() => __view());

test.describe('view', () => {
  let errors;

  test.beforeEach(async ({ page }) => {
    errors = [];
    page.on('pageerror', (e) => errors.push('pageerror: ' + e.message));
    page.on('console', (m) => { if (m.type() === 'error') errors.push('console: ' + m.text()); });
  });

  test.afterEach(async () => {
    expect(errors).toEqual([]);
  });

  test('the hand tool cannot drag the painting off-screen; a double click and the fit button return to the fit', async ({ page }) => {
    await open(page);
    const fit = await view(page);
    await page.evaluate(() => app.handTool.open());
    for (let k = 0; k < 3; k++) {                           // 3000 px to the right, each drag from the left
      await page.mouse.move(100, 300);
      await page.mouse.down();
      await page.mouse.move(1100, 300, { steps: 5 });
      await page.mouse.up();
    }
    const dragged = await view(page);
    expect(dragged.left).toBeLessThanOrEqual(1280 - 64 + 0.01);
    expect(dragged.fit).toBe(false);
    await expect(page.locator('#view-info')).toBeVisible();
    await expect(page.locator('#view-info')).toContainText('100%');
    await page.mouse.dblclick(640, 300);                    // beside the canvas: the stage
    expect(await view(page)).toEqual(fit);
    await expect(page.locator('#view-info')).toBeHidden();

    await page.mouse.move(600, 300);
    await page.mouse.down();
    await page.mouse.move(700, 350, { steps: 3 });
    await page.mouse.up();
    await page.locator('#view-info').click();
    expect(await view(page)).toEqual(fit);
    await page.mouse.move(600, 300);
    await page.mouse.down();
    await page.mouse.move(700, 350, { steps: 3 });
    await page.mouse.up();
    await page.keyboard.press('Control+0');
    expect(await view(page)).toEqual(fit);
  });

  test('a two-finger double tap returns to the fit', async ({ page }) => {
    await open(page);
    const fit = await view(page);
    await page.mouse.move(600, 300);
    await page.keyboard.down('Control');
    await page.mouse.wheel(0, -100);
    await page.keyboard.up('Control');
    expect((await view(page)).fit).toBe(false);
    await page.evaluate(() => {
      for (const base of [10, 20]) {
        __ptr('pointerdown', base + 1, 'touch', 500, 300);
        __ptr('pointerdown', base + 2, 'touch', 560, 300);
        __ptr('pointerup', base + 2, 'touch', 560, 300);
        __ptr('pointerup', base + 1, 'touch', 500, 300);
      }
    });
    expect(await view(page)).toEqual(fit);
  });

  test('wheel: scrolling pans, Shift scrolls sideways, Ctrl and the hand tool zoom by 1.1 a notch', async ({ page }) => {
    await open(page);
    const v0 = await view(page);
    await page.mouse.move(600, 300);
    await page.mouse.wheel(0, 120);
    const v1 = await view(page);
    expect([v1.tx - v0.tx, v1.ty - v0.ty, v1.s]).toEqual([0, -120, v0.s]);
    await page.keyboard.down('Shift');
    await page.mouse.wheel(0, 100);
    await page.keyboard.up('Shift');
    const v2 = await view(page);
    expect([v2.tx - v1.tx, v2.ty - v1.ty]).toEqual([-100, 0]);

    await page.keyboard.press('Control+0');
    await page.keyboard.down('Control');
    await page.mouse.wheel(0, -100);
    await page.keyboard.up('Control');
    const ctrl = (await view(page)).s;
    await page.keyboard.press('Control+0');
    await page.evaluate(() => app.handTool.open());
    await page.mouse.wheel(0, -100);
    const hand = (await view(page)).s;
    expect(ctrl).toBeCloseTo(v0.s * 1.1, 6);
    expect(hand).toBeCloseTo(ctrl, 9);
  });

  test('a stroke may start beside the canvas; a long press there opens no eyedropper', async ({ page }) => {
    await open(page, [640, 480]);
    const v = await view(page);
    const r = await page.evaluate((v) => {
      const s0 = __sum(), stage = app.device.stage, y = (v.top + v.bottom) / 2;
      __ptr('pointerdown', 1, 'mouse', v.left - 40, y, stage);
      const eyedropperTimer = app.device.eyeDropperTimeoutID;
      for (let k = 1; k <= 10; k++) __ptr('pointermove', 1, 'mouse', v.left - 40 + k * 12, y, stage);
      __ptr('pointerup', 1, 'mouse', v.left + 80, y, stage);
      return { drew: __sum() !== s0, eyedropperTimer };
    }, v);
    expect(r).toEqual({ drew: true, eyedropperTimer: null });
  });

  test('a mouse or pen held still before its stroke paints the stroke and keeps the colour (the long-press eyedropper is a finger\'s)', async ({ page }) => {
    await open(page);
    for (const type of ['mouse', 'pen']) {
      await page.evaluate(() => { app.device.setPaintTool(0); app.colorPicker.setColor(0x1e3cc8); });
      const before = await page.evaluate((t) => { const r = { sum: __sum(), index: app.history.index }; __ptr('pointerdown', 1, t, 300, 300); return r; }, type);
      await page.waitForTimeout(1200);                      // longer than EYEDROPPER_TIMEOUT
      const r = await page.evaluate(([t, b]) => {
        for (let k = 1; k <= 20; k++) __ptr('pointermove', 1, t, 300 + k * 12, 300);
        __ptr('pointerup', 1, t, 540, 300);
        return { type: t, drew: __sum() !== b.sum, records: app.history.index - b.index, color: app.device.getBrushColor() & 0xffffff, eyedropper: app.eyeDropper.enabled };
      }, [type, before]);
      expect(r).toEqual({ type, drew: true, records: 1, color: 0x1e3cc8, eyedropper: false });
    }
  });

  test('a late second finger that spreads becomes a pinch and undoes the partial stroke; one that rests does not', async ({ page }) => {
    await open(page);
    const s0 = (await view(page)).s;
    const before = await page.evaluate(() => {
      const r = { sum: __sum(), index: app.history.index };
      __ptr('pointerdown', 1, 'touch', 300, 300);
      for (let k = 1; k <= 6; k++) __ptr('pointermove', 1, 'touch', 300 + k * 5, 300);
      return r;
    });
    await page.waitForTimeout(400);
    const r = await page.evaluate((before) => {
      __ptr('pointerdown', 2, 'touch', 400, 300);
      for (let k = 1; k <= 5; k++) { __ptr('pointermove', 1, 'touch', 330 - k * 5, 300); __ptr('pointermove', 2, 'touch', 400 + k * 5, 300); }
      __ptr('pointerup', 2, 'touch', 425, 300);
      __ptr('pointerup', 1, 'touch', 305, 300);
      return { unchanged: __sum() === before.sum, records: app.history.index - before.index, released: app.handTool.target === null };
    }, before);
    expect(r).toEqual({ unchanged: true, records: 0, released: true });
    expect((await view(page)).s).toBeGreaterThan(s0);

    await page.keyboard.press('Control+0');
    await page.evaluate(() => {
      __ptr('pointerdown', 11, 'touch', 300, 400);
      for (let k = 1; k <= 6; k++) __ptr('pointermove', 11, 'touch', 300 + k * 5, 400);
    });
    await page.waitForTimeout(400);
    const rest = await page.evaluate((before) => {
      __ptr('pointerdown', 12, 'touch', 500, 450);         // a resting finger: no spread
      for (let k = 1; k <= 6; k++) __ptr('pointermove', 11, 'touch', 330 + k * 5, 400);
      __ptr('pointerup', 11, 'touch', 360, 400);
      __ptr('pointerup', 12, 'touch', 500, 450);
      return { drew: __sum() !== before.sum, records: app.history.index - before.index, fit: app.device.viewIsFit };
    }, before);
    expect(rest).toEqual({ drew: true, records: 1, fit: true });
  });

  test('a late second finger while the stroke is still short becomes a pinch', async ({ page }) => {
    await open(page);
    const s0 = (await view(page)).s;
    const sum0 = await page.evaluate(() => { const s = __sum(); __ptr('pointerdown', 1, 'touch', 300, 300); return s; });
    await page.waitForTimeout(400);
    await page.evaluate(() => __ptr('pointerdown', 2, 'touch', 400, 300));
    await page.waitForTimeout(200);                         // past the spread probe: only "still short" applies
    const r = await page.evaluate((sum0) => {
      for (let k = 1; k <= 5; k++) __ptr('pointermove', 2, 'touch', 400 + k * 10, 300);
      __ptr('pointerup', 2, 'touch', 450, 300);
      __ptr('pointerup', 1, 'touch', 300, 300);
      return __sum() === sum0;
    }, sum0);
    expect(r).toBe(true);
    expect((await view(page)).s).toBeGreaterThan(s0);
  });

  test('a palm rejected during a pinch keeps the automatic fit, which follows a resize', async ({ page }) => {
    await open(page);
    const fit = await page.evaluate(() => {
      __ptr('pointerdown', 1, 'touch', 300, 300);
      __ptr('pointerdown', 2, 'touch', 360, 300);
      for (let k = 1; k <= 5; k++) __ptr('pointermove', 2, 'touch', 360 + k * 10, 300);
      __ptr('pointerdown', 3, 'pen', 600, 300);            // the pen lands: the touches were a palm
      __ptr('pointerup', 3, 'pen', 600, 300);
      return app.device.viewIsFit;
    });
    expect(fit).toBe(true);
    await page.setViewportSize({ width: 1000, height: 700 });
    await page.waitForFunction(() => app.device.cvTransform.s < 1);
    expect((await view(page)).fit).toBe(true);
  });

  test('size fields: a fraction rounds, text falls back to the default, cleared fields follow the window again', async ({ page }) => {
    await open(page, ['100.5', '200']);
    expect(await page.evaluate(() => [app.device.canvasWidth, app.device.canvasHeight, app.device.isCanvasDirty])).toEqual([101, 200, false]);
    const r = await page.evaluate(() => {
      app.gallery.open();
      const g = app.gallery;
      g.newProjWidth.value = 'abc';
      g.newProjHeight.value = '5000';
      g.__newProject();
      const made = [app.device.canvasWidth, app.device.canvasHeight];
      app.gallery.open();
      for (const f of [g.newProjWidth, g.newProjHeight]) { f.value = '300'; f.dispatchEvent(new Event('input')); }
      const typed = g.sizeTyped;
      for (const f of [g.newProjWidth, g.newProjHeight]) { f.value = ''; f.dispatchEvent(new Event('input')); }
      return { made, typed, cleared: g.sizeTyped };
    });
    expect(r).toEqual({ made: [1280, 2048], typed: true, cleared: false });
    await page.setViewportSize({ width: 1000, height: 700 });
    await expect.poll(() => page.evaluate(() => [app.gallery.newProjWidth.value, app.gallery.newProjHeight.value])).toEqual(['1000', '700']);
  });
});

test.describe('view on a landscape phone', () => {
  test.use({ viewport: { width: 844, height: 390 }, deviceScaleFactor: 3, hasTouch: true, isMobile: true });

  test('a pinch and a hand-tool pan beside the canvas move the view; a 2% pinch below the old floor zooms 2%', async ({ page }) => {
    const errors = [];
    page.on('pageerror', (e) => errors.push(e.message));
    await open(page, [946, 2048]);
    const v0 = await view(page);
    expect(v0.s).toBeLessThan(0.25);
    const stageX = v0.left - 60;                           // the dark frame left of the canvas
    expect(stageX).toBeGreaterThan(60);
    const s1 = await page.evaluate(([x]) => {
      const stage = app.device.stage;
      __ptr('pointerdown', 1, 'touch', x, 150, stage);
      __ptr('pointerdown', 2, 'touch', x, 250, stage);
      __ptr('pointermove', 2, 'touch', x, 248, stage);      // 100 px apart → 98: zoom out 2%
      __ptr('pointerup', 2, 'touch', x, 248, stage);
      __ptr('pointerup', 1, 'touch', x, 150, stage);
      return app.device.cvTransform.s;
    }, [stageX]);
    expect(s1 / v0.s).toBeCloseTo(0.98, 3);

    await page.evaluate(() => app.handTool.open());
    const tx1 = (await view(page)).tx;
    const tx2 = await page.evaluate(([x]) => {
      const stage = app.device.stage;
      __ptr('pointerdown', 1, 'touch', x, 200, stage);
      for (let k = 1; k <= 5; k++) __ptr('pointermove', 1, 'touch', x + k * 8, 200, stage);
      __ptr('pointerup', 1, 'touch', x + 40, 200, stage);
      return app.device.cvTransform.tx;
    }, [stageX]);
    expect(tx2 - tx1).toBeCloseTo(40, 6);
    expect(errors).toEqual([]);
  });
});

test.describe('view on a touch screen', () => {
  test.use({ hasTouch: true });

  test('a finger\'s long press picks the colour under its release and leaves no stroke behind', async ({ page }) => {
    const errors = [];
    page.on('pageerror', (e) => errors.push(e.message));
    await open(page);
    await page.evaluate(() => {
      app.device.setPaintTool(0); app.colorPicker.setColor(0xc02020);
      for (let k = 0; k <= 20; k++) __ptr(k ? 'pointermove' : 'pointerdown', 1, 'mouse', 300 + k * 10, 400);
      __ptr('pointerup', 1, 'mouse', 500, 400);                                         // a red stroke to pick from
      app.colorPicker.setColor(0x1e3cc8);
    });
    const before = await page.evaluate(() => { const r = { sum: __sum(), index: app.history.index }; __ptr('pointerdown', 1, 'touch', 300, 300); return r; });
    await page.waitForTimeout(1200);
    const r = await page.evaluate((b) => {
      for (let k = 1; k <= 10; k++) __ptr('pointermove', 1, 'touch', 300 + k * 10, 300 + k * 10);
      __ptr('pointerup', 1, 'touch', 400, 400);
      return { unchanged: __sum() === b.sum, records: app.history.index - b.index, open: app.device.recorder.active, color: app.device.getBrushColor() & 0xffffff };
    }, before);
    expect(r).toEqual({ unchanged: true, records: 0, open: false, color: 0xc02020 });
    expect(errors).toEqual([]);
  });
});
