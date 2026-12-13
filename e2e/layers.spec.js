/* global __touch, __rows */
// End-to-end checks for the layer panel (UI item 8): a tap anywhere on a row selects it, the active
// row stays in view, the handle drags at once, opacity and blend mode have direct controls, and
// actions that cannot apply are off.
import { test, expect } from '@playwright/test';

async function open(page, layers = 5) {
  await page.goto('index.html');
  await page.waitForFunction(() => window.app && window.app.started);
  await page.evaluate((n) => {
    app.gallery.open();
    app.gallery.__newProject();
    for (let i = 1; i < n; i++) app.layerPanel.addLayer(true);
    app.layerPanel.layers.forEach((l, i) => { l.__div.dataset.created = i; });
    app.layerPanel.open();
    window.__touch = (type, id, el, x, y) => {
      const r = el.getBoundingClientRect();
      el.dispatchEvent(new PointerEvent(type, {
        pointerId: id, pointerType: 'touch', isPrimary: true,
        clientX: x ?? (r.left + r.width / 2), clientY: y ?? (r.top + r.height / 2),
        buttons: type === 'pointerup' ? 0 : 1, bubbles: true, cancelable: true,
      }));
    };
    // the rows from top to bottom: the layer index each shows, and whether it is inside the list's view
    window.__rows = () => {
      const c = document.getElementById('layers-container').getBoundingClientRect();
      return app.layerPanel.pageSlider.items.map((el) => {
        const r = el.getBoundingClientRect();
        const layer = app.layerPanel.layers.findIndex((l) => l.__div === el);
        return { layer, inView: r.top >= c.top - 0.5 && r.bottom <= c.bottom + 0.5, bottom: r.bottom, viewBottom: c.bottom };
      });
    };
  }, layers);
}

const row = (page, layer) => page.locator(`[data-created="${layer}"]`);   // layer IDs are random: rows are tagged by creation order in open()

test.describe('layer panel', () => {
  test.use({ viewport: { width: 820, height: 1180 }, deviceScaleFactor: 2, hasTouch: true, isMobile: true });
  let errors;

  test.beforeEach(async ({ page }) => {
    errors = [];
    page.on('pageerror', (e) => errors.push('pageerror: ' + e.message));
    page.on('console', (m) => { if (m.type() === 'error') errors.push('console: ' + m.text()); });
  });

  test.afterEach(async () => {
    expect(errors).toEqual([]);
  });

  test('a tap on the number, the thumbnail or the row background selects the layer', async ({ page }) => {
    await open(page);
    for (const [layer, part] of [[1, '.layer-number'], [2, '.layer-preview'], [3, null]]) {
      if (part) await row(page, layer).locator(part).tap();
      else await row(page, layer).tap({ position: { x: 190, y: 96 } });          // between the controls
      expect(await page.evaluate(() => app.layerPanel.activeLayerIndex)).toBe(layer);
      await expect(row(page, layer)).toHaveClass(/is-active/);
    }
    expect(await page.locator('.layer.is-active').count()).toBe(1);
  });

  test('the active layer is scrolled into view; deleting at the end of the list leaves no gap', async ({ page }) => {
    await open(page, 10);
    await page.evaluate(() => app.layerPanel.setActiveLayer(0));       // the bottom row, out of view
    let rows = await page.evaluate(() => __rows());
    expect(rows.find((r) => r.layer === 0).inView).toBe(true);
    const s = await page.evaluate(() => { const p = app.layerPanel.pageSlider; return { offset: p.scrollOffset, max: p.pageSize - p.viewportSize }; });
    expect(s.offset).toBe(s.max);
    await page.evaluate(() => app.layerPanel.deleteLayer(0));
    rows = await page.evaluate(() => __rows());
    const active = await page.evaluate(() => app.layerPanel.activeLayerIndex);
    expect(rows.find((r) => r.layer === active).inView).toBe(true);
    expect(rows[rows.length - 1].bottom).toBeCloseTo(rows[0].viewBottom, 0);   // the last row ends at the list's bottom
  });

  test('the handle drags at once and keeps the document in step; elsewhere a 500 ms hold lifts the row', async ({ page }) => {
    await open(page);
    const top = await page.evaluate(() => app.layerPanel.layers.length - 1);
    const id = await page.evaluate((top) => app.layerPanel.layers[top].ID, top);
    await page.evaluate((top) => __touch('pointerdown', 4, app.layerPanel.layers[top].__div.querySelector('.layer-handle')), top);
    for (let k = 1; k <= 12; k++) {
      await page.evaluate(([id, k]) => {
        const h = app.layerPanel.layers.find((l) => l.ID === id).__div.querySelector('.layer-handle');
        const r = h.getBoundingClientRect();
        __touch('pointermove', 4, h, r.left + 22, app.layerPanel.pageSlider.touchStart().pageY + k * 20);
      }, [id, k]);
      await page.waitForTimeout(80);
    }
    await page.evaluate((id) => __touch('pointerup', 4, app.layerPanel.layers.find((l) => l.ID === id).__div.querySelector('.layer-handle')), id);
    const r = await page.evaluate((id) => ({
      moved: app.layerPanel.layers.findIndex((l) => l.ID === id),
      inStep: app.layerPanel.pageSlider.items.every((el, i) => el === app.layerPanel.layers[app.layerPanel.layers.length - 1 - i].__div),
    }), id);
    expect(r.moved).toBeLessThan(top);
    expect(r.inStep).toBe(true);

    await page.evaluate(() => __touch('pointerdown', 5, app.layerPanel.layers[2].__div.querySelector('.layer-number')));
    await page.waitForTimeout(250);
    expect(await page.evaluate(() => app.layerPanel.pageSlider.dragEnabled)).toBe(false);
    await page.waitForTimeout(400);
    expect(await page.evaluate(() => app.layerPanel.pageSlider.dragEnabled)).toBe(true);
    await page.evaluate(() => __touch('pointerup', 5, app.layerPanel.layers[2].__div.querySelector('.layer-number')));
    expect(await page.evaluate(() => app.layerPanel.activeLayerIndex)).toBe(2);           // lifted, not moved: a tap
  });

  test('a drag on the opacity dial moves from the current value, as much for a flick as for a slow drag', async ({ page }) => {
    await open(page);
    const drag = (layer, steps) => page.evaluate(([layer, steps]) => {
      const dial = app.layerPanel.layers[layer].__div.querySelector('.layer-opacity');
      const r = dial.getBoundingClientRect(), x0 = r.left + 20, y = r.top + 22;
      __touch('pointerdown', 6, dial, x0, y);
      for (let k = 1; k <= steps; k++) __touch('pointermove', 6, dial, x0 - 50 * k / steps, y);
      __touch('pointerup', 6, dial, x0 - 50, y);
      return Math.round(app.layerPanel.layers[layer].opacity * 100 / 0x10000);
    }, [layer, steps]);
    expect(await drag(1, 2)).toBe(80);            // 50 px left at 0.4 % a px, from 100 %
    expect(await drag(2, 25)).toBe(80);
  });

  test('a tap on the dial opens a slider; a press at 40 % sets 40 % in one undo step', async ({ page }) => {
    await open(page);
    await row(page, 1).locator('.layer-opacity').tap();
    const slider = page.locator('#layers-opacity');
    await expect(slider).toBeVisible();
    const before = await page.evaluate(() => app.history.index);
    const box = await page.locator('#layers-opacity-track').boundingBox();
    await page.touchscreen.tap(box.x + box.width * 0.4, box.y + box.height / 2);
    const r = await page.evaluate(() => ({ opacity: app.layerPanel.layers[1].opacity * 100 / 0x10000, steps: app.history.index }));
    expect(Math.abs(r.opacity - 40)).toBeLessThanOrEqual(1);
    expect(r.steps).toBe(before + 1);
    await expect(row(page, 1).locator('.layer-opacity-value')).toHaveText(/^(39|40|41)%$/);
    await row(page, 3).locator('.layer-number').tap();                      // a press elsewhere closes it
    await expect(slider).toBeHidden();
  });

  test('a tap on the blend mode lists the modes by name; choosing Multiply sets it and shows its name', async ({ page }) => {
    await open(page);
    await row(page, 2).locator('.layer-blendMode').tap();
    const list = page.locator('#layers-blend');
    await expect(list).toBeVisible();
    await expect(list.getByRole('menuitemradio', { name: 'Normal' })).toHaveAttribute('aria-checked', 'true');
    await list.getByRole('menuitemradio', { name: 'Multiply' }).tap();
    await expect(list).toBeHidden();
    expect(await page.evaluate(() => app.layerPanel.layers[2].blendMode)).toBe(1);
    await expect(row(page, 2).locator('.layer-blendMode')).toHaveText('Multiply');
  });

  test('Merge is off on the bottom layer and Delete with one layer left; hidden and locked layers show it', async ({ page }) => {
    await open(page, 2);
    await page.evaluate(() => app.layerPanel.setActiveLayer(0));
    await expect(page.locator('#layers-merge')).toBeDisabled();
    await page.evaluate(() => app.layerPanel.setActiveLayer(1));
    await expect(page.locator('#layers-merge')).toBeEnabled();
    await page.evaluate(() => app.layerPanel.deleteLayer(1));
    await expect(page.locator('#layers-delete')).toBeDisabled();
    await expect(page.locator('#layers-merge')).toBeDisabled();

    await row(page, 0).locator('.layer-visible').tap();
    await expect(row(page, 0)).toHaveClass(/is-hidden/);
    expect(Number(await row(page, 0).locator('.layer-preview').evaluate((el) => getComputedStyle(el).opacity))).toBeLessThan(1);
    await row(page, 0).locator('.layer-locked').tap();
    await expect(row(page, 0).locator('.layer-badge')).toBeVisible();
    for (const sel of ['.layer-visible', '.layer-locked', '.layer-opacity', '.layer-blendMode', '.layer-handle']) {
      const b = await row(page, 0).locator(sel).boundingBox();
      expect(Math.min(b.width, b.height)).toBeGreaterThanOrEqual(44);
    }
  });

  test('a long list shows a scroll bar', async ({ page }) => {
    await open(page, 10);
    await expect(page.locator('#layers-scrollbar')).toBeVisible();
  });
});

test.describe('layer panel with a mouse', () => {
  test('the wheel scrolls the list', async ({ page }) => {
    await open(page, 10);
    await page.evaluate(() => app.layerPanel.pageSlider.scrollBy(-1e6));
    const box = await page.locator('#layers-container').boundingBox();
    await page.mouse.move(box.x + box.width / 2, box.y + 100);
    await page.mouse.wheel(0, 150);
    expect(await page.evaluate(() => app.layerPanel.pageSlider.scrollOffset)).toBe(150);
  });
});
