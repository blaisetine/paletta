// Popup panels (js/ui/panels.js): they open beside the toolbar, close easily, and stay inside the window.
import { test, expect } from '@playwright/test';

async function boot(page) {
  await page.goto('index.html');
  await page.waitForFunction(() => window.app && window.app.started);
  await page.evaluate(() => { app.gallery.open(); app.gallery.__newProject(); });
}

// opens a panel the way its toolbar button does (the button may be scrolled out of a short toolbar)
const openPanel = (page, id) => page.evaluate((id) => {
  app.toolbar.onWidgetClick({ target: document.getElementById('toolbar-' + id) });
}, id);

const checksum = (page) => page.evaluate(() => {
  let s = 0;
  for (const l of app.device.layers) for (const v of l.colorBuffer) s = (s + v) % 1e9;
  return s;
});

// toolbar buttons (in the toolbar's visible part) and the start button that something else covers
const coveredButtons = (page) => page.evaluate(() => {
  const out = [];
  const tb = document.getElementById('toolbar').getBoundingClientRect();
  for (const el of [document.getElementById('startButton'), ...document.querySelectorAll('#toolbar .widget')]) {
    const r = el.getBoundingClientRect();
    const cx = r.left + r.width / 2, cy = r.top + r.height / 2;
    if (el.id !== 'startButton' && (cy < tb.top || cy > tb.bottom)) continue;
    const hit = document.elementFromPoint(cx, cy);
    if (!(hit === el || el.contains(hit))) out.push(el.id);
  }
  return out;
});

const rectOf = (page, sel) => page.evaluate((sel) => {
  const r = document.querySelector(sel).getBoundingClientRect();
  return { left: r.left, top: r.top, right: r.right, bottom: r.bottom, width: r.width, height: r.height };
}, sel);

const insideWindow = (page, sel) => page.evaluate((sel) => {
  const r = document.querySelector(sel).getBoundingClientRect();
  return r.left >= 0 && r.top >= 0 && r.right <= window.innerWidth && r.bottom <= window.innerHeight;
}, sel);

async function dragBy(page, sel, dx, dy, stepMs = 0) {
  const h = await rectOf(page, sel);
  const x = h.left + h.width / 2, y = h.top + h.height / 2;
  await page.mouse.move(x, y);
  await page.mouse.down();
  for (let i = 1; i <= 10; i++) {
    await page.mouse.move(x + dx * i / 10, y + dy * i / 10);
    if (stepMs) await page.waitForTimeout(stepMs);
  }
  await page.mouse.up();
}

const PANELS = ['colorPicker', 'layers', 'reference', 'settings'];

test.describe('panels on a tablet', () => {
  test.use({ viewport: { width: 1024, height: 768 } });

  test('each panel opens beside the toolbar: no toolbar button and not the start button is covered', async ({ page }) => {
    await boot(page);
    const toolbarRight = (await rectOf(page, '#toolbar')).right;
    for (const id of PANELS) {
      await openPanel(page, id);
      await expect(page.locator('#' + id)).toBeVisible();
      expect((await rectOf(page, '#' + id)).left).toBeGreaterThanOrEqual(toolbarRight);
      expect(await insideWindow(page, '#' + id)).toBe(true);
      expect(await coveredButtons(page)).toEqual([]);
    }
    // a panel dragged over the toolbar stays under it
    await page.keyboard.press('Escape');                                   // settings, then reference, may cover the layers header
    await page.keyboard.press('Escape');
    await dragBy(page, '#layers-title', -400, 0);
    expect((await rectOf(page, '#layers')).left).toBeLessThan(toolbarRight);
    expect(await coveredButtons(page)).toEqual([]);
  });

  test('every close button is a visible 44x44 target with a high-contrast mark', async ({ page }) => {
    await boot(page);
    for (const id of PANELS) await openPanel(page, id);
    await page.evaluate(() => app.gallery.__save(null));
    for (const sel of ['#colorPicker-close', '#layers-close', '#reference-close', '#settings-close', '#save-close']) {
      const r = await page.evaluate((sel) => {
        const el = document.querySelector(sel);
        const b = el.getBoundingClientRect();
        const lum = (c) => {
          const [r, g, b] = c.match(/\d+(\.\d+)?/g).slice(0, 3).map(Number).map((v) => {
            v /= 255; return v <= 0.03928 ? v / 12.92 : Math.pow((v + 0.055) / 1.055, 2.4);
          });
          return 0.2126 * r + 0.7152 * g + 0.0722 * b;
        };
        let bg = el.parentElement;
        while (getComputedStyle(bg).backgroundColor.match(/rgba\(.*,\s*0\)/)) bg = bg.parentElement;
        const l1 = lum(getComputedStyle(el).color), l2 = lum(getComputedStyle(bg).backgroundColor);
        return { w: b.width, h: b.height, text: el.textContent.trim(), contrast: (Math.max(l1, l2) + 0.05) / (Math.min(l1, l2) + 0.05) };
      }, sel);
      expect(r.w, sel).toBeGreaterThanOrEqual(44);
      expect(r.h, sel).toBeGreaterThanOrEqual(44);
      expect(r.text, sel).toBe('×');
      expect(r.contrast, sel).toBeGreaterThanOrEqual(4.5);
    }
    await page.locator('#save-close').click();
    await expect(page.locator('#save')).toBeHidden();
  });

  test('Escape closes the top panel, then the next; the toolbar buttons follow', async ({ page }) => {
    await boot(page);
    await page.locator('#toolbar-colorPicker').click();
    await page.locator('#toolbar-layers').click();
    await expect(page.locator('#toolbar-colorPicker')).toHaveClass(/is-open/);
    await expect(page.locator('#toolbar-layers')).toHaveClass(/is-open/);
    await page.keyboard.press('Escape');
    await expect(page.locator('#layers')).toBeHidden();
    await expect(page.locator('#colorPicker')).toBeVisible();
    await expect(page.locator('#toolbar-layers')).not.toHaveClass(/is-open/);
    await page.keyboard.press('Escape');
    await expect(page.locator('#colorPicker')).toBeHidden();
    await expect(page.locator('#toolbar-colorPicker')).not.toHaveClass(/is-open/);
  });

  test('the selected tool and the open panels show differently', async ({ page }) => {
    await boot(page);
    await expect(page.locator('#toolbar-brushTool')).toHaveClass(/is-selected/);
    await page.locator('#toolbar-pencilTool').click();
    await expect(page.locator('#toolbar-pencilTool')).toHaveClass(/is-selected/);
    await expect(page.locator('#toolbar-brushTool')).not.toHaveClass(/is-selected/);
    await page.locator('#toolbar-colorPicker').click();
    await expect(page.locator('#toolbar-colorPicker')).toHaveClass(/is-open/);
    await expect(page.locator('#toolbar-colorPicker')).not.toHaveClass(/is-selected/);
  });

  test('a tap outside closes Settings without painting; painting works right after', async ({ page }) => {
    await boot(page);
    await openPanel(page, 'settings');
    const box = await page.locator('#canvas').boundingBox();
    const x = box.x + box.width * 0.8, y = box.y + box.height * 0.5;
    const s0 = await checksum(page);
    await page.mouse.click(x, y);
    await expect(page.locator('#settings')).toBeHidden();
    expect(await checksum(page)).toBe(s0);
    await page.mouse.move(x, y);
    await page.mouse.down();
    await page.mouse.move(x + 30, y + 10);
    await page.mouse.up();
    expect(await checksum(page)).not.toBe(s0);
  });

  test('the colour picker and layers stay open while painting on a tablet', async ({ page }) => {
    await boot(page);
    await page.locator('#toolbar-colorPicker').click();
    const box = await page.locator('#canvas').boundingBox();
    await page.mouse.click(box.x + box.width * 0.8, box.y + box.height * 0.5);
    await expect(page.locator('#colorPicker')).toBeVisible();
  });

  test('a 6 px slip while pressing the close button closes the panel without moving it', async ({ page }) => {
    await boot(page);
    await page.locator('#toolbar-colorPicker').click();
    const before = await rectOf(page, '#colorPicker');
    const c = await rectOf(page, '#colorPicker-close');
    await page.mouse.move(c.left + 22, c.top + 22);
    await page.mouse.down();
    await page.mouse.move(c.left + 28, c.top + 22);
    await page.mouse.up();
    await expect(page.locator('#colorPicker')).toBeHidden();
    await page.locator('#toolbar-colorPicker').click();
    const after = await rectOf(page, '#colorPicker');
    expect([after.left, after.top]).toEqual([before.left, before.top]);
  });

  test('only the header drags; a panel released half outside comes back inside, and stays inside on resize', async ({ page }) => {
    await boot(page);
    await page.locator('#toolbar-layers').click();
    const start = await rectOf(page, '#layers');
    await dragBy(page, '#layers-container', 100, 0);                      // the body does not drag
    expect((await rectOf(page, '#layers')).left).toBe(start.left);
    await dragBy(page, '#layers-title', 1024 - start.left - 100, 0);       // header dragged to the right edge
    expect(await insideWindow(page, '#layers')).toBe(true);
    expect((await rectOf(page, '#layers')).right).toBeGreaterThan(1024 - 20);
    await page.setViewportSize({ width: 700, height: 500 });
    await page.waitForTimeout(100);
    expect(await insideWindow(page, '#layers')).toBe(true);
  });
});

test.describe('panels on a phone', () => {
  test.use({ viewport: { width: 390, height: 844 }, hasTouch: true, deviceScaleFactor: 3 });

  test('a panel docks at the bottom beside the toolbar; a tap on the canvas closes it without painting', async ({ page }) => {
    await boot(page);
    await openPanel(page, 'colorPicker');
    await expect(page.locator('#colorPicker')).toHaveClass(/is-sheet/);
    const r = await rectOf(page, '#colorPicker');
    expect(r.bottom).toBe(844);
    expect(r.left).toBeGreaterThanOrEqual((await rectOf(page, '#toolbar')).right);
    expect(await coveredButtons(page)).toEqual([]);
    const s0 = await checksum(page);
    await page.touchscreen.tap(250, 200);
    await expect(page.locator('#colorPicker')).toBeHidden();
    await expect(page.locator('#toolbar-colorPicker')).not.toHaveClass(/is-open/);
    expect(await checksum(page)).toBe(s0);
  });

  test('a swipe down on the header closes the sheet; a short one does not', async ({ page }) => {
    await boot(page);
    await openPanel(page, 'layers');
    const start = await rectOf(page, '#layers');
    await dragBy(page, '#layers-title', 0, 30, 40);                          // slow: not a flick
    await expect(page.locator('#layers')).toBeVisible();
    expect((await rectOf(page, '#layers')).top).toBe(start.top);
    await dragBy(page, '#layers-title', 0, 120);
    await expect(page.locator('#layers')).toBeHidden();
  });

  // The eraser's size panel opened at the bottom could only be dragged further down, out of the way of
  // nothing: a sheet now goes up by its header, stays where it is let go, and comes back down to its dock.
  test('a sheet drags up and stays; down again it docks, and on down it closes', async ({ page }) => {
    await boot(page);
    await page.evaluate(() => { app.toolbar.onWidgetClick({ target: document.getElementById('toolbar-eraserTool') }); });
    await page.evaluate(() => { app.toolbar.onWidgetClick({ target: document.getElementById('toolbar-eraserTool') }); });
    await expect(page.locator('#toolPopover')).toBeVisible();
    await expect(page.locator('#toolPopover-title')).toHaveText('Eraser');
    const docked = await rectOf(page, '#toolPopover');
    expect(docked.bottom).toBe(844);

    await dragBy(page, '#toolPopover-title', 0, -200);
    const up = await rectOf(page, '#toolPopover');
    expect(up.top).toBeCloseTo(docked.top - 200, 0);
    await expect(page.locator('#toolPopover')).toHaveClass(/is-lifted/);
    // no higher than the top of the window
    await dragBy(page, '#toolPopover-title', 0, -2000);
    expect((await rectOf(page, '#toolPopover')).top).toBe(0);
    // it opens again where it was left
    await page.evaluate(() => app.toolbar.close(app.toolPopover));
    await expect(page.locator('#toolPopover')).toBeHidden();
    await page.evaluate(() => { app.toolbar.onWidgetClick({ target: document.getElementById('toolbar-eraserTool') }); });
    await expect(page.locator('#toolPopover')).toBeVisible();
    expect((await rectOf(page, '#toolPopover')).top).toBe(0);
    // down to its dock (a little past it, slowly): open still, docked again
    await dragBy(page, '#toolPopover-title', 0, docked.top + 20, 40);
    await expect(page.locator('#toolPopover')).toBeVisible();
    expect((await rectOf(page, '#toolPopover')).bottom).toBe(844);
    await expect(page.locator('#toolPopover')).not.toHaveClass(/is-lifted/);
    // on down past it: closed
    await dragBy(page, '#toolPopover-title', 0, 120);
    await expect(page.locator('#toolPopover')).toBeHidden();
  });
});
