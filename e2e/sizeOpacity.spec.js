/* global __touch, __drag */
// End-to-end checks for setting the size and opacity (UI item 1): the sideways drag on a tool button
// moves the value from where it was, a flick gives what a slow drag gives, a live preview shows the
// real dab, the popover takes exact values, the shortcuts work, and each tool keeps its own opacity.
import { test, expect } from '@playwright/test';

async function open(page) {
  await page.goto('index.html');
  await page.waitForFunction(() => window.app && window.app.started);
  await page.evaluate(() => {
    app.gallery.open();
    app.gallery.__newProject();
    window.__touch = (type, id, el, x, y) => {
      const r = el.getBoundingClientRect();
      el.dispatchEvent(new PointerEvent(type, {
        pointerId: id, pointerType: 'touch', isPrimary: true,
        clientX: x ?? (r.left + r.width / 2), clientY: y ?? (r.top + r.height / 2),
        pressure: type === 'pointerup' ? 0 : 0.5, buttons: type === 'pointerup' ? 0 : 1,
        bubbles: true, cancelable: true, composed: true,
      }));
    };
    // a sideways drag on a toolbar button through the given x offsets, lifted at the last one
    // (or left down when `lift` is false)
    window.__drag = (id, offsets, lift = true) => {
      const el = document.getElementById('toolbar-' + id), r = el.getBoundingClientRect();
      const x0 = r.left + r.width / 2, y0 = r.top + r.height / 2;
      __touch('pointerdown', 9, el, x0, y0);
      for (const dx of offsets) __touch('pointermove', 9, el, x0 + dx, y0);
      if (lift) __touch('pointerup', 9, el, x0 + offsets[offsets.length - 1], y0);
    };
  });
}

test.describe('size and opacity', () => {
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

  test('a drag right grows the size from where it was; back at the start it is unchanged', async ({ page }) => {
    const r = await page.evaluate(() => {
      const size0 = app.device.getBrushSize(0);
      __drag('brushTool', [10, 20, 30, 40]);
      const grown = app.device.getBrushSize(0);
      __drag('brushTool', [-10, -20, -40, -20, 0]);
      const back = app.device.getBrushSize(0);
      __drag('brushTool', [-10, -20, -30, -40]);
      return { size0, grown, back, shrunk: app.device.getBrushSize(0) };
    });
    expect(r.size0).toBe(24);
    expect(r.grown).toBe(30);           // 24 x 1.25
    expect(r.back).toBe(30);
    expect(r.shrunk).toBe(24);          // 30 / 1.25
  });

  test('a one-step flick gives what a slow drag of the same length gives; the range is 1 to 64', async ({ page }) => {
    const r = await page.evaluate(() => {
      __drag('pencilTool', [100]);
      const flick = app.device.getBrushSize(1);
      app.device.setBrushSize(1, 4);
      __drag('pencilTool', [10, 20, 30, 40, 50, 60, 70, 80, 90, 100]);
      const slow = app.device.getBrushSize(1);
      __drag('pencilTool', [1000]);
      const top = app.device.getBrushSize(1);
      __drag('pencilTool', [-1000]);
      return { flick, slow, top, bottom: app.device.getBrushSize(1), tool: app.toolbar.paintTool };
    });
    expect(r).toEqual({ flick: softRound(4 * 1.25 ** 2.5), slow: softRound(4 * 1.25 ** 2.5), top: 64, bottom: 1, tool: 1 });
  });

  test('while dragging, a preview at the centre shows the dab at its real on-screen size', async ({ page }) => {
    const during = await page.evaluate(() => {
      app.colorPicker.setColor(0xff0000);
      __drag('brushTool', [20, 40], false);
      const el = document.getElementById('valuePreview'), dab = el.querySelector('.value-dab');
      const r = dab.getBoundingClientRect(), dpr = window.devicePixelRatio, s = app.device.cvTransform.s;
      return { shown: !el.hidden, d: r.width, h: r.height, want: 30 * dpr * s, cx: r.left + r.width / 2, cy: r.top + r.height / 2,
               W: innerWidth, H: innerHeight, label: el.querySelector('.value-label').textContent,
               color: getComputedStyle(dab).backgroundColor, size: app.device.getBrushSize(0) };
    });
    expect(during.shown).toBe(true);
    expect(Math.abs(during.d - during.want)).toBeLessThanOrEqual(1);
    expect(during.h).toBeCloseTo(during.d, 3);
    expect(Math.abs(during.cx - during.W / 2)).toBeLessThanOrEqual(1);
    expect(Math.abs(during.cy - during.H / 2)).toBeLessThanOrEqual(40);     // the label sits under it
    expect(during.label).toBe('Brush size 30 px');
    expect(during.color).toBe('rgb(255, 0, 0)');
    expect(during.size).toBe(24);                                         // set on release
    const after = await page.evaluate(() => {
      const el = document.getElementById('toolbar-brushTool'), r = el.getBoundingClientRect();
      __touch('pointerup', 9, el, r.left + r.width / 2 + 40, r.top + r.height / 2);
      return { hidden: document.getElementById('valuePreview').hidden, size: app.device.getBrushSize(0) };
    });
    expect(after).toEqual({ hidden: true, size: 30 });

    // zoomed in twice as far, the same size previews twice as large
    const zoomed = await page.evaluate(() => {
      const t = app.device.cvTransform;
      app.device.setView({ tx: t.tx, ty: t.ty, s: t.s * 2, r: t.r });
      __drag('brushTool', [1], false);
      const d = document.querySelector('#valuePreview .value-dab').getBoundingClientRect().width;
      return { d, want: 30 * window.devicePixelRatio * app.device.cvTransform.s };
    });
    expect(Math.abs(zoomed.d - zoomed.want)).toBeLessThanOrEqual(1);
  });

  test('a tap on the selected tool opens the popover: typing, presets, steps and the slider set exact values', async ({ page }) => {
    await page.locator('#toolbar-brushTool').click();
    const popover = page.locator('#toolPopover');
    await expect(popover).toBeVisible();
    await expect(page.locator('#toolPopover-title')).toHaveText('Brush');
    await expect(page.locator('#toolbar-brushTool')).toHaveClass(/is-open/);
    await expect(page.locator('#toolPopover-size-value')).toHaveValue('24');

    await page.locator('#toolPopover-size-value').fill('12');
    expect(await page.evaluate(() => app.device.getBrushSize(0))).toBe(12);
    await page.locator('#toolPopover-size-presets button[data-value="32"]').click();
    expect(await page.evaluate(() => app.device.getBrushSize(0))).toBe(32);
    await expect(page.locator('#toolPopover-size-value')).toHaveValue('32');
    await expect(page.locator('#toolPopover-size-presets button[data-value="32"]')).toHaveAttribute('aria-pressed', 'true');
    await page.locator('[data-value="size"][data-step="1"]').click();
    expect(await page.evaluate(() => app.device.getBrushSize(0))).toBe(40);
    await page.locator('#toolPopover-size-value').fill('500');             // out of range: kept until it is left
    await page.locator('#toolPopover-size-value').press('Enter');
    expect(await page.evaluate(() => app.device.getBrushSize(0))).toBe(64);
    await expect(page.locator('#toolPopover-size-value')).toHaveValue('64');

    await page.locator('#toolPopover-opacity-presets button[data-value="25"]').click();
    await page.locator('[data-value="opacity"][data-step="1"]').click();
    expect(await page.evaluate(() => app.device.getBrushOpacity(0))).toBe(30);
    await page.locator('#toolPopover-opacity-slider').fill('70');
    expect(await page.evaluate(() => app.device.getBrushOpacity(0))).toBe(70);

    // the size slider is logarithmic: its middle is 8 px (the geometric middle of 1 and 64)
    await page.locator('#toolPopover-size-slider').fill('500');
    expect(await page.evaluate(() => app.device.getBrushSize(0))).toBe(8);

    // the inline preview follows
    const dab = await page.evaluate(() => ({ d: document.getElementById('toolPopover-dab').getBoundingClientRect().width,
                                             want: 8 * devicePixelRatio * app.device.cvTransform.s }));
    expect(Math.abs(dab.d - dab.want)).toBeLessThanOrEqual(1);

    // a second tap on the tool closes it; Escape and the close button do too
    await page.locator('#toolbar-brushTool').click();
    await expect(popover).toBeHidden();
    await expect(page.locator('#toolbar-brushTool')).not.toHaveClass(/is-open/);
    await page.locator('#toolbar-brushTool').click();
    await page.keyboard.press('Escape');
    await expect(popover).toBeHidden();
  });

  test('the first tap on another tool only selects it; picking another tool closes the popover', async ({ page }) => {
    await page.locator('#toolbar-pencilTool').click();
    await expect(page.locator('#toolPopover')).toBeHidden();
    expect(await page.evaluate(() => app.toolbar.paintTool)).toBe(1);
    await page.locator('#toolbar-pencilTool').click();
    await expect(page.locator('#toolPopover')).toBeVisible();
    await expect(page.locator('#toolPopover-title')).toHaveText('Pencil');
    await page.locator('#toolbar-eraserTool').click();
    await expect(page.locator('#toolPopover')).toBeHidden();
    // the opacity button opens it for the current tool
    await page.locator('#toolbar-opacityTool').click();
    await expect(page.locator('#toolPopover')).toBeVisible();
    await expect(page.locator('#toolPopover-title')).toHaveText('Eraser');
    await expect(page.locator('#toolbar-opacityTool')).toHaveClass(/is-open/);
  });

  test('shortcuts: [ ] size, Shift+[ ] opacity, digits opacity; none while typing in a field', async ({ page }) => {
    await page.keyboard.press(']');
    expect(await page.evaluate(() => app.device.getBrushSize(0))).toBe(30);
    await expect(page.locator('#valuePreview')).toBeVisible();
    await expect(page.locator('#valuePreview .value-label')).toHaveText('Brush size 30 px');
    await expect(page.locator('#valuePreview')).toBeHidden({ timeout: 2000 });
    await page.keyboard.press('[');
    await page.keyboard.press('[');
    expect(await page.evaluate(() => app.device.getBrushSize(0))).toBe(19);
    await page.keyboard.press('5');
    expect(await page.evaluate(() => app.device.getBrushOpacity(0))).toBe(50);
    await page.keyboard.press('Shift+BracketLeft');
    expect(await page.evaluate(() => app.device.getBrushOpacity(0))).toBe(40);
    await page.keyboard.press('Shift+BracketRight');
    await page.keyboard.press('Shift+BracketRight');
    expect(await page.evaluate(() => app.device.getBrushOpacity(0))).toBe(60);
    await page.keyboard.press('0');
    expect(await page.evaluate(() => app.device.getBrushOpacity(0))).toBe(100);
    await expect(page.locator('#valuePreview .value-label')).toHaveText('Opacity 100 %');

    // with the hand tool selected, they change the brush
    await page.evaluate(() => app.toolbar.selectPaintTool(4));
    await page.keyboard.press('3');
    expect(await page.evaluate(() => [app.device.getBrushOpacity(0), app.device.getBrushOpacity(4)])).toEqual([30, 100]);

    // a digit typed into a field is not a shortcut
    await page.evaluate(() => app.toolbar.selectPaintTool(0));
    await page.locator('#toolbar-brushTool').click();
    await page.locator('#toolPopover-size-value').focus();
    await page.keyboard.press('7');
    expect(await page.evaluate(() => app.device.getBrushOpacity(0))).toBe(30);
  });

  test('each tool keeps its own opacity, and it survives a reload', async ({ page }) => {
    await page.evaluate(() => app.toolbar.selectPaintTool(2));
    await page.evaluate(() => __drag('opacityTool', [-50, -100, -175]));          // 0.4 % a px
    expect(await page.evaluate(() => [0, 1, 2, 5].map((t) => app.device.getBrushOpacity(t)))).toEqual([100, 100, 30, 60]);
    expect(await page.evaluate(() => app.device.opacity)).toBe(30);                 // what the eraser paints with
    await page.evaluate(() => app.toolbar.selectPaintTool(0));
    expect(await page.evaluate(() => app.device.opacity)).toBe(100);
    await page.waitForTimeout(700);                                                 // preferences are written after 500 ms
    await page.reload();
    await page.waitForFunction(() => window.app && window.app.started);
    expect(await page.evaluate(() => [0, 1, 2, 5].map((t) => app.device.getBrushOpacity(t)))).toEqual([100, 100, 30, 60]);
  });

  test('an opacity saved by an older version (one number) becomes the brush, pencil and eraser\'s', async ({ page }) => {
    await page.evaluate(() => app.storage.setSetting('tool.opacity', 40));
    await page.reload();
    await page.waitForFunction(() => window.app && window.app.started);
    expect(await page.evaluate(() => [0, 1, 2, 5].map((t) => app.device.getBrushOpacity(t)))).toEqual([40, 40, 40, 60]);
  });

  test('a knife strength saved for the old hard knife gives way to the soft knife\'s default, once', async ({ page }) => {
    await page.evaluate(() => app.storage.setSetting('tool.opacity', [80, 70, 50, null, null, 100]));
    await page.reload();
    await page.waitForFunction(() => window.app && window.app.started);
    expect(await page.evaluate(() => [0, 1, 2, 5].map((t) => app.device.getBrushOpacity(t)))).toEqual([80, 70, 50, 60]);
    // from now on the knife's own choice is kept
    await page.evaluate(() => app.device.setBrushOpacity(100, 5));
    await page.waitForTimeout(700);                                                 // preferences are written after 500 ms
    await page.reload();
    await page.waitForFunction(() => window.app && window.app.started);
    expect(await page.evaluate(() => app.device.getBrushOpacity(5))).toBe(100);
  });
});

function softRound(v) {
  return Math.round(v);
}
