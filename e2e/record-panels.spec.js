// A recording keeps the panels the painter used: when each opened and closed, the colour picked on the wheel,
// the layer panel's popups, and where the painter touched them. The player opens the same panels at the same
// times, showing what the painter saw (display only: the brush is not changed by them), with a mark where
// the finger was, and closes them as the painter did. Trusted mouse input on the panels.
import { test, expect } from '@playwright/test';

test.setTimeout(90000);
test.use({ viewport: { width: 1100, height: 760 } });

async function openPainting(page) {
  await page.goto('index.html');
  await page.waitForFunction(() => window.app && window.app.started);
  await page.evaluate(() => { app.gallery.open(); app.gallery.__newProject(); });
  await page.waitForFunction(() => document.getElementById('mainframe').style.display === 'block');
  await page.evaluate(() => { if (!app.toolbar.__visible) app.toolbar.toggle(); });
}

const tap = async (page, id) => {
  await page.evaluate((id) => { const s = app.toolbar.pageSlider; s.scrollIntoView(s.items.indexOf(document.getElementById(id))); }, id);
  await page.locator('#' + id).click();
};

// A drag across an element, from and to fractions of its box.
async function drag(page, selector, from, to, steps = 12) {
  const r = await page.locator(selector).boundingBox();
  const at = ([fx, fy]) => [r.x + fx * r.width, r.y + fy * r.height];
  await page.mouse.move(...at(from));
  await page.mouse.down();
  for (let i = 1; i <= steps; i++) {
    const u = i / steps;
    await page.mouse.move(...at([from[0] + (to[0] - from[0]) * u, from[1] + (to[1] - from[1]) * u]));
    await page.waitForTimeout(20);
  }
  await page.mouse.up();
}

const shown = (page) => page.evaluate(() => {
  const vis = (id) => { const el = document.getElementById(id); return !!el && el.style.display !== 'none' && !el.hidden && getComputedStyle(el).display !== 'none'; };
  return { colours: vis('colorPicker'), layers: vis('layers'), blend: vis('layers-blend'), size: vis('toolPopover') };
});

test('the player opens the panels the painter used, shows their choices and touches, and closes them', async ({ page }) => {
  const errors = [];
  page.on('pageerror', (e) => errors.push(e.message));
  await openPainting(page);
  await tap(page, 'toolbar-record');
  await page.locator('#collab-rec-start').click();
  await expect(page.locator('#collab-canvas-status')).toHaveText('Recording your canvas');

  // a colour picked on the wheel, then the panel closed
  await tap(page, 'toolbar-colorPicker');
  await expect(page.locator('#colorPicker')).toBeVisible();
  await drag(page, '#colorPicker-valuePanel', [0.2, 0.2], [0.85, 0.6]);
  const picked = await page.evaluate(() => app.device.getBrushColor() & 0xffffff);
  await tap(page, 'toolbar-colorPicker');
  // the brush's size from its panel (a tap on the selected tool opens it), then closed the same way
  await tap(page, 'toolbar-brushTool');
  await expect(page.locator('#toolPopover')).toBeVisible();
  await page.locator('#toolPopover-size-presets button[data-value="32"]').click();
  await tap(page, 'toolbar-brushTool');
  await expect(page.locator('#toolPopover')).toBeHidden();
  // a layer added, made Multiply from its blend menu, the panel closed
  await tap(page, 'toolbar-layers');
  await page.locator('#layers-add').click();
  await page.locator('#layers .layer.is-active .layer-blendMode').click();
  await expect(page.locator('#layers-blend')).toBeVisible();
  await page.locator('#layers-blend .layers-blend-item[data-mode="1"]').click();
  await expect(page.locator('#layers-blend')).toBeHidden();
  await tap(page, 'toolbar-layers');
  await tap(page, 'toolbar-record');
  await expect.poll(() => page.evaluate(() => !!document.querySelector('.toast button')), { timeout: 15000 }).toBe(true);

  // the recorded panel events
  const ui = await page.evaluate(async () => {
    const { readRecording } = await import('/js/recording/recordingFile.js');
    const { hsv2rgb } = await import('/js/utils.js');
    const newest = (await app.storage.list()).filter(e => e.kind === 'recording')[0];
    const rec = await readRecording((await app.storage.loadRecording(newest))[0]);
    return rec.events.filter(e => e[1] === 'u').map(e => [e[0], ...e.slice(2)])
      .map(e => (e[1] === 'pick' ? [...e, hsv2rgb({ h: e[2], s: e[3], v: e[4] })] : e));     // its colour, last
  });
  const first = (pred) => ui.find(pred);
  const touches = ui.filter(e => e[1] === 'touch' && e[2] === 'colorPicker');
  expect(touches[0][5]).toBe(0);
  expect(touches[touches.length - 1][5]).toBe(2);
  expect(touches.filter(e => e[5] === 1).length).toBeGreaterThanOrEqual(3);      // the drag, about 30 a second
  const midDrag = touches[Math.floor(touches.length / 2)];
  const colourThen = [...ui].reverse().find(e => e[1] === 'pick' && e[0] <= midDrag[0] + 1);      // the wheel's preview
  const closeColours = first(e => e[1] === 'close' && e[2] === 'colorPicker');
  const sized = first(e => e[1] === 'size' && e[2] === 0 && e[3] === 32);
  const closeSize = first(e => e[1] === 'close' && e[2] === 'toolPopover');
  expect(first(e => e[1] === 'open' && e[2] === 'toolPopover')).toEqual([expect.any(Number), 'open', 'toolPopover', 0]);
  const blendOpen = first(e => e[1] === 'popup' && e[2] === 'blend');
  const blendPick = first(e => e[1] === 'touch' && e[2] === 'layers' && e[0] > blendOpen[0]);
  const closeLayers = first(e => e[1] === 'close' && e[2] === 'layers');
  expect([!!colourThen, !!closeColours, !!sized, !!closeSize, !!blendOpen, !!blendPick, !!closeLayers]).toEqual(Array(7).fill(true));
  expect(ui.filter(e => e[1] === 'pick').length).toBeLessThan(touches.length + 3);    // merged with the drag
  expect(ui.filter(e => e[1] === 'pick' && e[0] > touches[0][0] && e[0] < touches[touches.length - 1][0]).length).toBeGreaterThanOrEqual(3);
  expect(ui.find(e => e[1] === 'color' && e[0] >= touches[touches.length - 1][0])[2]).toBe(picked);   // set when it lifts

  // the player
  await page.locator('.toast button', { hasText: 'Open' }).click();
  await expect.poll(() => page.evaluate(() => !!(app.gallery.player && app.gallery.player.isOpen)), { timeout: 15000 }).toBe(true);
  await page.evaluate(() => {
    window.__brushCalls = 0;
    const d = app.device, set = d.setBrushColor;
    d.setBrushColor = function () { window.__brushCalls++; return set.apply(this, arguments); };
  });
  const seek = (t) => page.evaluate((t) => app.gallery.player.seek(t), t);

  // mid-drag: the colour panel shows the colour of that moment, the finger on the wheel
  await seek(midDrag[0] + 1);
  await expect.poll(() => shown(page)).toMatchObject({ colours: true, layers: false });
  const c = colourThen[5];
  await expect(page.locator('#colorPicker-colorR')).toHaveValue(String((c >> 16) & 0xff));
  await expect(page.locator('#colorPicker-colorB')).toHaveValue(String(c & 0xff));
  await expect(page.locator('.player-touch')).toBeVisible();
  await expect(page.locator('.player-touch')).toHaveClass(/is-down/);
  const mark = await page.evaluate(([x, y]) => {
    const m = document.querySelector('.player-touch').getBoundingClientRect(), p = document.getElementById('colorPicker').getBoundingClientRect();
    return [Math.round(m.left + m.width / 2 - p.left - x), Math.round(m.top + m.height / 2 - p.top - y)];
  }, [midDrag[3], midDrag[4]]);
  expect(Math.abs(mark[0]) <= 2 && Math.abs(mark[1]) <= 2).toBe(true);          // where it was on the panel
  expect(await page.evaluate(() => document.getElementById('colorPicker').hasAttribute('inert'))).toBe(true);
  // a tap outside or Escape does not close what the player shows
  await page.keyboard.press('Escape');
  expect((await shown(page)).colours).toBe(true);

  // closed when the painter closed it; the layer panel with its blend menu later
  await seek(closeColours[0] + 1);
  await expect.poll(() => shown(page)).toMatchObject({ colours: false });
  await seek(sized[0] + 1);
  await expect.poll(() => shown(page)).toMatchObject({ colours: false, size: true });
  await expect(page.locator('#toolPopover-size-value')).toHaveValue('32');
  await expect(page.locator('#toolPopover-title')).toHaveText('Brush');
  await expect(page.locator('#toolbar-brushTool')).toHaveClass(/is-open/);
  await seek(closeSize[0] + 1);
  await expect.poll(() => shown(page)).toMatchObject({ size: false });
  await seek(blendPick[0] - 1);
  await expect.poll(() => shown(page)).toMatchObject({ colours: false, layers: true, blend: true });
  await expect(page.locator('#layers-blend .layers-blend-item[data-mode="0"]')).toHaveAttribute('aria-checked', 'true');
  await seek(closeLayers[0] + 1);
  await expect.poll(() => shown(page)).toMatchObject({ layers: false, blend: false });
  // back in time: open again
  await seek(midDrag[0] + 1);
  await expect.poll(() => shown(page)).toMatchObject({ colours: true });
  expect(await page.evaluate(() => window.__brushCalls)).toBe(0);                 // display only

  // closing the player closes them and gives the panels back
  await page.locator('#player-close').click();
  await expect.poll(() => shown(page)).toEqual({ colours: false, layers: false, blend: false, size: false });
  expect(await page.evaluate(() => [app.panels.held, app.panels.panels.some(p => p.el.hasAttribute('inert'))])).toEqual([false, false]);
  await expect(page.locator('.player-touch')).toHaveCount(0);
  const sample = await page.evaluate(() => getComputedStyle(document.getElementById('startButton')).backgroundColor);
  const own = await page.evaluate(() => app.device.getBrushColor() & 0xffffff);
  expect(sample).toBe(`rgb(${(own >> 16) & 0xff}, ${(own >> 8) & 0xff}, ${own & 0xff})`);
  expect(picked).not.toBe(0);
  expect(errors).toEqual([]);
});
