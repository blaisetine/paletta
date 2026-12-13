/* global __touch, __stroke */
// End-to-end checks for presses that overlap (UI item 7): a thumb on the toolbar or a panel does not
// block painting, a slow tap is a tap, a deliberate reorder is remembered, the start-button flash
// always ends, and a stroke still swallows taps from other fingers.
import { test, expect } from '@playwright/test';

async function open(page) {
  await page.goto('index.html');
  await page.waitForFunction(() => window.app && window.app.started);
  await page.evaluate(() => {
    app.gallery.open();
    app.gallery.__newProject();
    // a touch PointerEvent at the centre of an element (or at x, y), dispatched on it
    window.__touch = (type, id, el, x, y) => {
      const r = el.getBoundingClientRect();
      el.dispatchEvent(new PointerEvent(type, {
        pointerId: id, pointerType: 'touch', isPrimary: true,
        clientX: x ?? (r.left + r.width / 2), clientY: y ?? (r.top + r.height / 2),
        pressure: type === 'pointerup' ? 0 : 0.5, buttons: type === 'pointerup' ? 0 : 1,
        bubbles: true, cancelable: true, composed: true,
      }));
    };
    window.__stroke = (id) => {
      const c = app.device.canvas;
      __touch('pointerdown', id, c, 300, 300);
      for (let k = 1; k <= 10; k++) __touch('pointermove', id, c, 300 + k * 10, 300 + k * 4);
      __touch('pointerup', id, c, 400, 340);
    };
    window.__sum = () => { let s = 0; for (const l of app.device.layers) for (const v of l.colorBuffer) s = (s + v) % 1e9; return s; };
  });
}

test.describe('several presses', () => {
  let errors;

  test.beforeEach(async ({ page }) => {
    errors = [];
    page.on('pageerror', (e) => errors.push('pageerror: ' + e.message));
    page.on('console', (m) => { if (m.type() === 'error') errors.push('console: ' + m.text()); });
    await open(page);
  });

  test.afterEach(async () => {
    expect(errors).toEqual([]);
  });

  test('a thumb resting on a toolbar icon does not block painting, and lifting it is no click', async ({ page }) => {
    const r = await page.evaluate(() => {
      const s0 = __sum(), pencil = document.getElementById('toolbar-pencilTool');
      __touch('pointerdown', 1, pencil);
      __stroke(2);
      __touch('pointerup', 1, pencil);
      return { drew: __sum() !== s0, records: app.history.index, tool: app.toolbar.paintTool };
    });
    expect(r).toEqual({ drew: true, records: 1, tool: 0 });   // still the brush
  });

  test('a finger on a panel header does not block painting, and the panel stays put', async ({ page }) => {
    await page.evaluate(() => app.layerPanel.open());
    const before = await page.evaluate(() => { const r = document.getElementById('layers').getBoundingClientRect(); return [r.left, r.top]; });
    const r = await page.evaluate(() => {
      const s0 = __sum(), title = document.getElementById('layers-title');
      __touch('pointerdown', 1, title);
      __stroke(2);
      __touch('pointermove', 1, title, 400, 400);          // the resting finger slides: no drag any more
      __touch('pointerup', 1, title, 400, 400);
      const p = document.getElementById('layers').getBoundingClientRect();
      return { drew: __sum() !== s0, at: [p.left, p.top] };
    });
    expect(r).toEqual({ drew: true, at: before });
  });

  test('a stroke still swallows a tap on the toolbar from another finger', async ({ page }) => {
    await page.evaluate(() => {
      const c = app.device.canvas;
      __touch('pointerdown', 1, c, 300, 300);
      for (let k = 1; k <= 5; k++) __touch('pointermove', 1, c, 300 + k * 10, 300);
    });
    await page.waitForTimeout(400);                         // past the pinch hand-off
    const r = await page.evaluate(() => {
      const c = app.device.canvas, layers = document.getElementById('toolbar-layers');
      __touch('pointerdown', 2, layers);
      __touch('pointerup', 2, layers);
      for (let k = 6; k <= 10; k++) __touch('pointermove', 1, c, 300 + k * 10, 300);
      __touch('pointerup', 1, c, 400, 300);
      return { layersOpen: app.layerPanel.layerPanel.style.display !== 'none', records: app.history.index };
    });
    expect(r).toEqual({ layersOpen: false, records: 1 });

    // a touch during a pen stroke is rejected as a palm, and its tap is swallowed too
    const pen = await page.evaluate(() => {
      const c = app.device.canvas, layers = document.getElementById('toolbar-layers');
      const pen = (type, x) => c.dispatchEvent(new PointerEvent(type, { pointerId: 9, pointerType: 'pen', isPrimary: true,
        clientX: x, clientY: 200, pressure: type === 'pointerup' ? 0 : 0.5, buttons: type === 'pointerup' ? 0 : 1, bubbles: true }));
      pen('pointerdown', 300);
      for (let k = 1; k <= 5; k++) pen('pointermove', 300 + k * 10);
      __touch('pointerdown', 3, layers);
      __touch('pointerup', 3, layers);
      pen('pointerup', 350);
      return { layersOpen: app.layerPanel.layerPanel.style.display !== 'none', records: app.history.index };
    });
    expect(pen).toEqual({ layersOpen: false, records: 2 });
  });

  test('a slow tap (1.2 s, with a little jitter) opens Layers and undoes', async ({ page }) => {
    await page.evaluate(() => __stroke(1));
    for (const [id, check] of [['layers', () => app.layerPanel.layerPanel.style.display !== 'none'],
                               ['historyPrev', () => app.history.index === 0]]) {
      await page.evaluate((id) => {
        const el = document.getElementById('toolbar-' + id), r = el.getBoundingClientRect();
        __touch('pointerdown', 5, el);
        __touch('pointermove', 5, el, r.left + r.width / 2 + 3, r.top + r.height / 2 - 2);
      }, id);
      await page.waitForTimeout(1200);
      await page.evaluate((id) => __touch('pointerup', 5, document.getElementById('toolbar-' + id)), id);
      expect(await page.evaluate(check)).toBe(true);
    }
  });

  test('a hold then a slide reorders the toolbar, and the order survives a reload', async ({ page }) => {
    const before = await page.evaluate(() => app.toolbar.__order());
    await page.evaluate(() => __touch('pointerdown', 7, document.getElementById('toolbar-brushTool')));
    await page.waitForTimeout(1100);
    for (let k = 1; k <= 10; k++) {
      await page.evaluate((k) => {
        const el = document.getElementById('toolbar-brushTool'), r = el.getBoundingClientRect();
        __touch('pointermove', 7, el, r.left + r.width / 2, app.toolbar.pageSlider.touchStartY + k * 10);
      }, k);
      await page.waitForTimeout(60);
    }
    await page.evaluate(() => __touch('pointerup', 7, document.getElementById('toolbar-brushTool')));
    const after = await page.evaluate(() => app.toolbar.__order());
    expect(after).not.toEqual(before);
    expect([...after].sort()).toEqual([...before].sort());
    expect(await page.evaluate(() => app.toolbar.paintTool)).toBe(0);   // a reorder is no click
    await page.waitForTimeout(700);                                     // the preference is written after 500 ms
    await page.reload();
    await page.waitForFunction(() => window.app && window.app.started);
    await expect.poll(() => page.evaluate(() => app.toolbar.__order())).toEqual(after);
    const tops = await page.evaluate(() => app.toolbar.pageSlider.items.map((el) => el.style.top));
    expect(tops).toEqual(after.map((_, i) => i * 48 + 'px'));
  });

  test('two quick tool taps leave the start button showing the brush colour', async ({ page }) => {
    const rest = await page.evaluate(() => { app.colorPicker.setColor(0x336699); return document.getElementById('startButton').style.backgroundColor; });
    expect(rest).not.toBe('');
    await page.locator('#toolbar-brushTool').click();
    await page.waitForTimeout(100);
    await page.locator('#toolbar-pencilTool').click();
    await page.waitForTimeout(1000);
    expect(await page.evaluate(() => { const b = document.getElementById('startButton'); return [b.style.backgroundColor, b.innerHTML]; }))
      .toEqual([rest, '']);
  });

  test('the selected tool and open panels look different: one tool selected, panels marked open', async ({ page }) => {
    for (const id of ['handTool', 'layers', 'reference']) await page.locator('#toolbar-' + id).click();
    const r = await page.evaluate(() => ({
      selected: [...document.querySelectorAll('#toolbar .is-selected')].map((e) => e.id),
      open: [...document.querySelectorAll('#toolbar .is-open')].map((e) => e.id).sort(),
    }));
    expect(r).toEqual({ selected: ['toolbar-handTool'], open: ['toolbar-layers', 'toolbar-reference'] });
    const looks = await page.evaluate(() => ['handTool', 'layers'].map((id) => {
      const s = getComputedStyle(document.getElementById('toolbar-' + id));
      return s.backgroundColor + '|' + s.outlineStyle;
    }));
    expect(looks[0]).not.toEqual(looks[1]);
  });
});
