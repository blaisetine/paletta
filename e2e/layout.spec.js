// End-to-end layout checks for small and turned screens (UI item 5): every tool in reach, panels
// inside the window, a painting that turns with the device and stays as large, and a usable
// new-painting form.
import { test, expect } from '@playwright/test';

const phone = (width, height, deviceScaleFactor) => ({ viewport: { width, height }, deviceScaleFactor, hasTouch: true, isMobile: true });

async function open(page, { painting = true } = {}) {
  await page.goto('index.html');
  await page.waitForFunction(() => window.app && window.app.started);
  if (painting) await page.evaluate(() => { app.gallery.open(); app.gallery.__newProject(); });
}

function collectErrors(page) {
  const errors = [];
  page.on('pageerror', (e) => errors.push('pageerror: ' + e.message));
  page.on('console', (m) => { if (m.type() === 'error') errors.push('console: ' + m.text()); });
  return errors;
}

// the toolbar widgets whose whole box is on screen and not cut off by the toolbar
const visibleTools = (page) => page.evaluate(() => {
  const bar = document.getElementById('toolbar').getBoundingClientRect();
  return app.toolbar.pageSlider.items.filter((el) => {
    const r = el.getBoundingClientRect();
    return r.top >= bar.top - 0.5 && r.bottom <= bar.bottom + 0.5 && r.bottom <= innerHeight && r.right <= innerWidth;
  }).map((el) => el.id);
});

for (const [w, h, dpr] of [[667, 375, 2], [844, 390, 3], [640, 360, 3]]) {
  test.describe(`landscape phone ${w}x${h}`, () => {
    test.use(phone(w, h, dpr));

    test('every tool is in view, and a tap in another column hits its own tool', async ({ page }) => {
      const errors = collectErrors(page);
      await open(page);
      expect((await visibleTools(page)).length).toBe(await page.evaluate(() => app.toolbar.pageSlider.items.length));
      await page.locator('#toolbar-layers').tap();
      await expect(page.locator('#layers')).toBeVisible();
      await page.locator('#toolbar-pencilTool').tap();
      expect(await page.evaluate(() => app.toolbar.paintTool)).toBe(1);
      expect(errors).toEqual([]);
    });
  });
}

test.describe('portrait phone 375x667', () => {
  test.use(phone(375, 667, 2));

  test('one column that fades where tools are hidden, and one swipe reaches either end', async ({ page }) => {
    await open(page);
    const bar = page.locator('#toolbar');
    await expect(bar).toHaveClass(/more-below/);
    await expect(bar).not.toHaveClass(/more-above/);
    const swipe = (from, to) => page.evaluate(([from, to]) => {
      const el = document.getElementById('toolbar-gallery');
      const send = (type, y) => el.dispatchEvent(new PointerEvent(type, { pointerId: 3, pointerType: 'touch', isPrimary: true,
        clientX: 24, clientY: y, buttons: type === 'pointerup' ? 0 : 1, bubbles: true }));
      send('pointerdown', from);
      for (let k = 1; k <= 10; k++) send('pointermove', from + (to - from) * k / 10);
      send('pointerup', to);
      const s = app.toolbar.pageSlider;
      return { offset: s.scrollOffset, max: s.pageSize - s.viewportSize };
    }, [from, to]);
    const down = await swipe(600, 100);
    expect(down.offset).toBe(down.max);
    await expect(bar).toHaveClass(/more-above/);
    await expect(bar).not.toHaveClass(/more-below/);
    expect((await swipe(100, 600)).offset).toBe(0);
  });
});

for (const [w, h, dpr] of [[375, 667, 2], [667, 375, 2], [844, 390, 3], [640, 360, 3], [1180, 820, 2]]) {
  test.describe(`panels at ${w}x${h}`, () => {
    test.use(phone(w, h, dpr));

    test('every panel opens inside the window with its close button in view', async ({ page }) => {
      await open(page);
      const out = await page.evaluate(() => {
        const bad = [];
        for (const owner of [app.layerPanel, app.colorPicker, app.settings, app.reference]) {
          app.panels.open(owner);
          const el = [...document.querySelectorAll('.panel')].find((p) => p.style.display !== 'none');
          const r = el.getBoundingClientRect(), c = el.querySelector('.panel-close').getBoundingClientRect();
          if (r.left < -0.5 || r.top < -0.5 || r.right > innerWidth + 0.5 || r.bottom > innerHeight + 0.5) bad.push(el.id + ' ' + JSON.stringify(r));
          if (c.top < 0 || c.bottom > innerHeight) bad.push(el.id + ' close');
          // the layer list and the settings fill what is left below the header (the layers' down to the Paper row,
          // the panel's foot), and scroll inside
          const body = el.querySelector('#layers-container, .panel-body'), foot = el.querySelector('#layers-paper');
          const end = foot ? foot.getBoundingClientRect().top : r.bottom;
          if (body && Math.abs(body.getBoundingClientRect().bottom - end) > 1) bad.push(el.id + ' body ' + JSON.stringify(body.getBoundingClientRect()));
          if (foot && Math.abs(foot.getBoundingClientRect().bottom - r.bottom) > 1) bad.push(el.id + ' paper ' + JSON.stringify(foot.getBoundingClientRect()));
          app.panels.close(owner);
        }
        return bad;
      });
      expect(out).toEqual([]);
    });
  });
}

test.describe('turning a phone', () => {
  test.use(phone(390, 844, 3));

  const turn = async (page, landscape) => {
    const cdp = await page.context().newCDPSession(page);
    await cdp.send('Emulation.setDeviceMetricsOverride', landscape
      ? { width: 844, height: 390, deviceScaleFactor: 3, mobile: true, screenOrientation: { type: 'landscapePrimary', angle: 90 } }
      : { width: 390, height: 844, deviceScaleFactor: 3, mobile: true, screenOrientation: { type: 'portraitPrimary', angle: 0 } });
    await page.waitForFunction((w) => innerWidth === w && (!app.device.canvasWidth || app.device.windowSize.w === w),
                               landscape ? 844 : 390);
  };
  // Playwright starts with the desktop screen's orientation: begin from a true portrait one
  const openPortrait = async (page) => {
    await open(page, { painting: false });
    await turn(page, false);
    await page.evaluate(() => { app.gallery.open(); app.gallery.__newProject(); });
  };
  const state = (page) => page.evaluate(() => {
    const d = app.device, t = d.cvTransform, b = d.canvas.getBoundingClientRect();
    // the canvas's top-left pixel, seen at the corner of its box that it turned to
    const corner = d.toCanvasCoords(b.left + 1, b.bottom - 1);
    return { s: t.s, r: t.r, fit: d.viewIsFit, box: [b.left, b.top, b.right, b.bottom], corner: [corner.x, corner.y] };
  });

  test('the painting turns with the device and stays as large; back again; off keeps it upright', async ({ page }) => {
    const errors = collectErrors(page);
    await openPortrait(page);
    const portrait = await state(page);
    expect(portrait.r).toBe(0);
    await turn(page, true);
    const landscape = await state(page);
    expect(landscape.r).toBeCloseTo(-Math.PI / 2, 9);
    expect(landscape.fit).toBe(true);
    expect(landscape.s / portrait.s).toBeGreaterThan(0.99);
    expect(landscape.box[0]).toBeGreaterThanOrEqual(-0.5);
    expect(landscape.box[3]).toBeLessThanOrEqual(390.5);
    // the top-left pixel stays at the device's top-left corner, now bottom-left
    expect(landscape.corner[0]).toBeLessThan(3);
    expect(landscape.corner[1]).toBeLessThan(3);
    await turn(page, false);
    expect(await state(page)).toEqual(portrait);

    await page.evaluate(() => app.settings.set('view.rotate', false));
    await turn(page, true);
    const upright = await state(page);
    expect(upright.r).toBe(0);
    expect(upright.s).toBeLessThan(portrait.s * 0.5);
    expect(errors).toEqual([]);
  });

  test("a user's view turns about the window centre and stays on screen", async ({ page }) => {
    await openPortrait(page);
    await page.evaluate(() => { const d = app.device, t = d.cvTransform; d.setView({ tx: t.tx + 40, ty: t.ty - 60, s: t.s * 1.5, r: 0 }); });
    const before = await state(page);
    expect(before.fit).toBe(false);
    await turn(page, true);
    const after = await state(page);
    expect(after.r).toBeCloseTo(-Math.PI / 2, 9);
    expect(after.s).toBe(before.s);
    const cx = (after.box[0] + after.box[2]) / 2, cy = (after.box[1] + after.box[3]) / 2;
    expect([Math.round(cx), Math.round(cy)]).toEqual([844 / 2 - 60, 390 / 2 - 40]);   // (dx, dy) → (dy, -dx)
  });

  test('the setting shows on a touch screen and is remembered', async ({ page }) => {
    await open(page);
    await page.evaluate(() => app.settings.open());
    await expect(page.locator('#settings-view')).toBeVisible();
    await expect(page.locator('#settings-view-rotate')).toBeChecked();
  });
});

test.describe('new-painting form on a phone', () => {
  test.use(phone(375, 667, 2));

  test('a tap on "+" opens a labelled form with size shapes and 44 px buttons; Create makes the painting', async ({ page }) => {
    const errors = collectErrors(page);
    await open(page, { painting: false });
    await page.evaluate(() => app.gallery.open());
    await page.locator('#gallery-files-newProject .img').tap();
    const form = page.locator('#gallery-new');
    await expect(form).toBeVisible();
    for (const name of ['Width', 'Height', 'Background']) await expect(form.getByLabel(name)).toBeVisible();
    for (const id of ['gallery-create-btn', 'gallery-import-btn', 'gallery-size-portrait']) {
      expect((await page.locator('#' + id).boundingBox()).height).toBeGreaterThanOrEqual(44);
    }
    await page.locator('#gallery-size-landscape').tap();
    const [w, h] = [+(await form.getByLabel('Width').inputValue()), +(await form.getByLabel('Height').inputValue())];
    expect(w).toBeGreaterThan(h);
    await page.locator('#gallery-files-newProject .img').tap();            // "+" again closes it
    await expect(form).toBeHidden();
    await page.locator('#gallery-files-newProject .img').tap();
    await page.locator('#gallery-create-btn').tap();
    await expect(page.locator('#mainframe')).toBeVisible();
    expect(await page.evaluate(() => [app.device.canvasWidth, app.device.canvasHeight])).toEqual([w, h]);
    expect(errors).toEqual([]);
  });

  test('the save dialog has a 44 px name field and buttons', async ({ page }) => {
    await open(page);
    await page.evaluate(() => { app.device.isCanvasDirty = true; app.gallery.__save(null); });
    for (const id of ['save-name', 'save-yes-btn', 'save-no-btn', 'save-close']) {
      expect((await page.locator('#' + id).boundingBox()).height).toBeGreaterThanOrEqual(44);
    }
  });
});
