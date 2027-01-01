// Brush and pencil presets (tools/presets.js) in the size popover: a row of presets at its top, the values
// below edit the one picked (a dot marks it, Reset puts it back), Blending is the brush preset's, the pencil
// draws its graphite grey, all of it remembered across a reload; a recording keeps the choices and its
// player shows them in the popover.
import { test, expect } from '@playwright/test';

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

const chip = (page, name) => page.locator('#toolPopover-kind-chips button', { hasText: new RegExp('^' + name + '$') });
const chips = (page) => page.locator('#toolPopover-kind-chips button');
const values = (page, tool) => page.evaluate((t) => {
  const d = app.device;
  return { size: d.getBrushSize(t), opacity: d.getBrushOpacity(t), pressure: d.getPressureSize(t), loading: d.loading };
}, tool);

// Mouse strokes on the canvas, in canvas px.
const strokeAt = (page, pts) => page.evaluate((pts) => {
  const d = app.device, canvas = d.canvas, r = canvas.getBoundingClientRect(), s = d.cvTransform.s;
  const send = (type, [x, y]) => canvas.dispatchEvent(new PointerEvent(type, {
    pointerId: 3, pointerType: 'mouse', isPrimary: true, clientX: r.left + x * s, clientY: r.top + y * s,
    buttons: type === 'pointerup' ? 0 : 1, bubbles: true, cancelable: true, composed: true }));
  send('pointerdown', pts[0]);
  for (const p of pts.slice(1)) send('pointermove', p);
  send('pointerup', pts[pts.length - 1]);
}, pts);

test.describe('presets', () => {
  let errors;

  test.beforeEach(async ({ page }) => {
    errors = [];
    page.on('pageerror', (e) => errors.push('pageerror: ' + e.message));
    page.on('console', (m) => { if (m.type() === 'error') errors.push('console: ' + m.text()); });
    await openPainting(page);
  });

  test.afterEach(async () => {
    expect(errors).toEqual([]);
  });

  test('brushes and pencils: pick, edit (a dot, Reset), each keeps its own values, and a reload keeps them all', async ({ page }) => {
    await tap(page, 'toolbar-brushTool');
    await expect(page.locator('#toolPopover')).toBeVisible();
    await expect(page.locator('#toolPopover-kinds-legend')).toHaveText('Brushes');
    await expect(chips(page)).toHaveText(['Round', 'Flat', 'Filbert', 'Blender', 'Detail', 'Dry']);
    await expect(chip(page, 'Round')).toHaveAttribute('aria-pressed', 'true');
    await expect(page.locator('#toolPopover-blending-value')).toHaveValue('2.5');
    await expect(page.locator('#toolPopover-pressure-value')).toHaveValue('100');
    await expect(page.locator('#toolPopover-reset')).toBeDisabled();

    // another brush: its values, and a clean brush
    await page.evaluate(() => { app.device.resetBrushColor = false; });
    await chip(page, 'Flat').click();
    await expect(page.locator('#toolPopover-size-value')).toHaveValue('32');
    expect(await values(page, 0)).toEqual({ size: 32, opacity: 100, pressure: 50, loading: 1638 });
    expect(await page.evaluate(() => app.device.resetBrushColor)).toBe(true);
    await expect(page.locator('#toolPopover-pressure-value')).toHaveValue('50');

    // edits: a dot on it, Reset enabled; Blending is the brush's
    await page.locator('#toolPopover-size-value').fill('16');
    await page.locator('#toolPopover-blending-value').fill('25');
    await expect(chip(page, 'Flat')).toHaveAttribute('data-modified', 'true');
    await expect(page.locator('#toolPopover-reset')).toBeEnabled();
    await expect(page.locator('#toolPopover-reset')).toHaveText('Reset Flat');
    expect(await values(page, 0)).toEqual({ size: 16, opacity: 100, pressure: 50, loading: 16384 });

    // Round as it was; back to Flat as it was left
    await chip(page, 'Round').click();
    expect(await values(page, 0)).toEqual({ size: 24, opacity: 100, pressure: 100, loading: 1638 });
    await expect(chip(page, 'Round')).toHaveAttribute('data-modified', 'false');
    await expect(chip(page, 'Flat')).toHaveAttribute('data-modified', 'true');
    await chip(page, 'Flat').click();
    expect(await values(page, 0)).toEqual({ size: 16, opacity: 100, pressure: 50, loading: 16384 });

    // Reset: Flat's defaults, no dot
    await page.locator('#toolPopover-reset').click();
    expect(await values(page, 0)).toEqual({ size: 32, opacity: 100, pressure: 50, loading: 1638 });
    await expect(chip(page, 'Flat')).toHaveAttribute('data-modified', 'false');
    await expect(page.locator('#toolPopover-reset')).toBeDisabled();
    await expect(page.locator('#toolPopover-size-value')).toHaveValue('32');
    await page.locator('#toolPopover-size-value').fill('20');

    // the pencils: graphite, no Blending
    await tap(page, 'toolbar-pencilTool');
    await tap(page, 'toolbar-pencilTool');
    await expect(page.locator('#toolPopover-title')).toHaveText('Pencil');
    await expect(page.locator('#toolPopover-kinds-legend')).toHaveText('Pencils');
    await expect(chips(page)).toHaveText(['2H', 'HB', '2B', '6B', 'Side']);
    await expect(chip(page, 'HB')).toHaveAttribute('aria-pressed', 'true');
    await expect(page.locator('#toolPopover-blending-row')).toBeHidden();
    await chip(page, '6B').click();
    await page.locator('#toolPopover-opacity-value').fill('50');
    await expect(chip(page, '6B')).toHaveAttribute('data-modified', 'true');
    const dab = await page.evaluate(() => getComputedStyle(document.getElementById('toolPopover-dab')).backgroundColor);
    expect(dab).toBe('rgba(30, 30, 34, 0.5)');                                   // the 6B grey, not the brush colour

    // it draws its grey whatever the brush colour
    await page.evaluate(() => { app.toolbar.close(app.toolPopover); app.colorPicker.setColor(0xff0000); });
    await strokeAt(page, [[100, 300], [200, 300], [300, 300]]);
    const px = await page.evaluate(() => { const d = app.device; const c = d.layers[d.activeLayerIndex].colorBuffer[200 + 300 * d.canvasWidth];
                                            return [c & 255, (c >> 8) & 255, (c >> 16) & 255, c >>> 24]; });
    expect(px[3]).toBeGreaterThan(100);
    expect(Math.max(...px.slice(0, 3)) - Math.min(...px.slice(0, 3)), `${px}`).toBeLessThanOrEqual(4);   // a grey, not red

    // remembered: the picks, the edits, the device's values
    await page.waitForTimeout(800);                                               // writes are debounced
    await page.reload();
    await page.waitForFunction(() => window.app && window.app.started);
    expect(await page.evaluate(() => app.presets.toJSON())).toEqual({ 0: { selected: 'flat', edits: { flat: { size: 20 } } },
                                                                      1: { selected: '6b', edits: { '6b': { opacity: 50 } } } });
    expect(await values(page, 0)).toEqual({ size: 20, opacity: 100, pressure: 50, loading: 1638 });
    expect(await values(page, 1)).toMatchObject({ size: 6, opacity: 50, pressure: 100 });
    expect(await page.evaluate(() => app.device.getPencilColor())).toBe(0x1e1e22);
    await page.evaluate(() => { app.gallery.open(); app.gallery.__newProject(); });
    await page.waitForFunction(() => document.getElementById('mainframe').style.display === 'block');
    await page.evaluate(() => { if (!app.toolbar.__visible) app.toolbar.toggle(); });
    await tap(page, 'toolbar-brushTool');
    await expect(chip(page, 'Flat')).toHaveAttribute('aria-pressed', 'true');
    await expect(chip(page, 'Flat')).toHaveAttribute('data-modified', 'true');
  });

  test('blending is the brush preset\'s: Low by default; High applies at once, takes up the blue sooner, and is remembered', async ({ page }) => {
    // a yellow stroke from blank canvas into a blue band; how far into the band it stays more yellow than blue
    const reach = () => page.evaluate(() => {
      const d = app.device, canvas = d.canvas, r = canvas.getBoundingClientRect(), s = d.cvTransform.s;
      const send = (type, x, y) => canvas.dispatchEvent(new PointerEvent(type, {
        pointerId: 3, pointerType: 'mouse', isPrimary: true, clientX: r.left + x * s, clientY: r.top + y * s,
        buttons: type === 'pointerup' ? 0 : 1, bubbles: true, cancelable: true, composed: true }));
      const line = (x0, x1, y) => { send('pointerdown', x0, y); for (let x = x0 + 5; x <= x1; x += 5) send('pointermove', x, y); send('pointerup', x1, y); };
      // a blue band from x = 220, laid straight into the layer
      const band = d.layers[d.activeLayerIndex], BW = d.canvasWidth;
      for (let y = 230; y < 370; y++) for (let x = 220; x < 580; x++) band.colorBuffer[x + y * BW] = 0xffff0000;
      band.tiles.fill(1); d.backBufferValid = false;
      d.setPaintTool(0); d.setBrushSize(0, 40); d.setBrushColor(0xffff00);
      line(150, 520, 300);
      // count until the stroke is nearer blue than yellow
      const px = d.layers[d.activeLayerIndex].colorBuffer, W = d.canvasWidth;
      const dist = (c, [r, g, b]) => Math.hypot((c & 255) - r, ((c >> 8) & 255) - g, ((c >> 16) & 255) - b);
      let x = 200;
      while (x < 520 && dist(px[x + 300 * W], [255, 255, 0]) < dist(px[x + 300 * W], [0, 0, 255])) x++;
      return x - 200;
    });
    await tap(page, 'toolbar-brushTool');
    await expect(page.locator('#toolPopover-blending-value')).toHaveValue('2.5');
    await page.locator('#toolPopover-close').click();
    const low = await reach();
    await tap(page, 'toolbar-brushTool');
    await page.locator('#toolPopover-blending-slider').fill('25');
    await page.locator('#toolPopover-close').click();
    expect(await page.evaluate(() => app.device.loading)).toBe(16384);
    await page.evaluate(() => { app.gallery.open(); app.gallery.__newProject(); });
    const high = await reach();
    expect(high, `low ${low}, high ${high}`).toBeLessThan(low);

    await page.waitForTimeout(800);                          // writes are debounced
    await openPainting(page);
    expect(await page.evaluate(() => [app.device.loading, app.presets.toJSON()[0]]))
      .toEqual([16384, { selected: 'round', edits: { round: { size: 40, blending: 25 } } }]);
    await tap(page, 'toolbar-brushTool');
    await expect(page.locator('#toolPopover-blending-value')).toHaveValue('25');
    await expect(page.locator('#toolPopover-blending-slider')).toHaveValue('25');
  });

  test('auto clean is the brush preset\'s: off by default; on, a stroke through red leaves the brush clean and Clean brush off; Reset, a reload', async ({ page }) => {
    // a yellow stroke through a red band laid straight into the layer; then the brush's state
    const throughRed = () => page.evaluate(() => {
      const d = app.device, canvas = d.canvas, r = canvas.getBoundingClientRect(), s = d.cvTransform.s;
      const send = (type, x, y) => canvas.dispatchEvent(new PointerEvent(type, {
        pointerId: 3, pointerType: 'mouse', isPrimary: true, clientX: r.left + x * s, clientY: r.top + y * s,
        buttons: type === 'pointerup' ? 0 : 1, bubbles: true, cancelable: true, composed: true }));
      const band = d.layers[d.activeLayerIndex], W = d.canvasWidth;
      for (let y = 230; y < 370; y++) for (let x = 220; x < 580; x++) band.colorBuffer[x + y * W] = 0xff0000ff;
      band.tiles.fill(1); d.backBufferValid = false;
      d.setPaintTool(0); d.setBrushColor(0xffff00); d.cleanBrush();
      send('pointerdown', 150, 300); for (let x = 155; x <= 520; x += 5) send('pointermove', x, 300); send('pointerup', 520, 300);
      return { picked: d.strokePicked, clean: d.resetBrushColor, cleanButtonOff: app.cleanBrushTool.widget.disabled };
    });
    const box = page.locator('#toolPopover-autoClean');
    await tap(page, 'toolbar-brushTool');
    await expect(box).toBeVisible();
    await expect(box).not.toBeChecked();
    await page.locator('#toolPopover-close').click();
    expect(await throughRed()).toEqual({ picked: true, clean: false, cleanButtonOff: false });

    await tap(page, 'toolbar-brushTool');
    await box.check();
    await expect(chip(page, 'Round')).toHaveAttribute('data-modified', 'true');
    await expect(page.locator('#toolPopover-reset')).toBeEnabled();
    await page.locator('#toolPopover-close').click();
    expect(await throughRed()).toEqual({ picked: true, clean: true, cleanButtonOff: true });

    // another brush has its own (off); Round keeps it
    await tap(page, 'toolbar-brushTool');
    await chip(page, 'Flat').click();
    await expect(box).not.toBeChecked();
    await chip(page, 'Round').click();
    await expect(box).toBeChecked();

    // the pencil has none
    await tap(page, 'toolbar-pencilTool');
    await tap(page, 'toolbar-pencilTool');
    await expect(box).toBeHidden();

    // remembered across a reload; Reset turns it off
    await page.waitForTimeout(800);                          // writes are debounced
    await openPainting(page);
    expect(await page.evaluate(() => [app.device.autoClean, app.presets.toJSON()[0]]))
      .toEqual([true, { selected: 'round', edits: { round: { autoClean: true } } }]);
    await tap(page, 'toolbar-brushTool');
    await expect(box).toBeChecked();
    await page.locator('#toolPopover-reset').click();
    await expect(box).not.toBeChecked();
    expect(await page.evaluate(() => app.device.autoClean)).toBe(false);
  });

  test('on a phone the presets fit one row of the sheet, and the sheet fits the window', async ({ page }) => {
    for (const [w, h] of [[390, 844], [844, 390], [820, 1180]]) {
      await page.setViewportSize({ width: w, height: h });
      await page.evaluate(() => { if (app.toolPopover.isOpen) app.toolbar.close(app.toolPopover); });
      await tap(page, 'toolbar-brushTool');
      if (!(await page.locator('#toolPopover').isVisible())) await tap(page, 'toolbar-brushTool');
      await expect(page.locator('#toolPopover')).toBeVisible();
      const r = await page.evaluate(() => {
        const box = (el) => el.getBoundingClientRect();
        const pop = box(document.getElementById('toolPopover'));
        const kinds = [...document.querySelectorAll('#toolPopover-kind-chips button')].map(box);
        return { pop: [pop.left, pop.top, pop.right, pop.bottom], tops: [...new Set(kinds.map((k) => Math.round(k.top)))].length,
                 inside: kinds.every((k) => k.left >= pop.left && k.right <= pop.right), minW: Math.min(...kinds.map((k) => k.width)),
                 H: innerHeight, W: innerWidth };
      });
      expect(r.tops, `${w}×${h}`).toBe(1);
      expect(r.inside, `${w}×${h}`).toBe(true);
      expect(r.minW, `${w}×${h}`).toBeGreaterThanOrEqual(40);
      expect(r.pop[1] >= 0 && r.pop[3] <= r.H + 0.5 && r.pop[0] >= 0 && r.pop[2] <= r.W + 0.5, `${w}×${h} ${r.pop}`).toBe(true);
    }
  });

  test('grain and edge (phase 2): each preset\'s own and editable; the Dry brush paints the paper\'s grain; an edit is recorded and the player shows it', async ({ page }) => {
    await tap(page, 'toolbar-record');
    await page.locator('#collab-rec-start').click();
    await expect(page.locator('#collab-canvas-status')).toHaveText('Recording your canvas');
    await tap(page, 'toolbar-brushTool');
    await expect(page.locator('#toolPopover-grain-value')).toHaveValue('0');     // Round
    await expect(page.locator('#toolPopover-edge-value')).toHaveValue('0');
    await chip(page, 'Dry').click();
    await expect(page.locator('#toolPopover-grain-value')).toHaveValue('100');
    await expect(page.locator('#toolPopover-edge-value')).toHaveValue('0');
    await page.waitForTimeout(100);
    await page.locator('#toolPopover-edge-slider').fill('50');
    await expect(chip(page, 'Dry')).toHaveAttribute('data-modified', 'true');
    expect(await page.evaluate(() => [app.device.getGrain(0), app.device.getEdge(0), app.presets.edits[0]])).toEqual([100, 50, { dry: { edge: 50 } }]);
    await page.locator('#toolPopover-close').click();

    // a light (mouse) stroke catches the tooth: bare paper between painted grains along its middle
    await strokeAt(page, [[100, 300], [200, 300], [300, 300]]);
    const cover = await page.evaluate(() => {
      const d = app.device, px = d.layers[d.activeLayerIndex].colorBuffer, W = d.canvasWidth;
      let bare = 0, n = 0;
      for (let y = 297; y < 304; y++) for (let x = 150; x < 250; x++, n++) if ((px[x + y * W] >>> 24) === 0) bare++;
      return bare / n;
    });
    expect(cover, 'bare share').toBeGreaterThan(0.15);
    expect(cover, 'bare share').toBeLessThan(0.7);

    // Reset: Dry's own grain and edge again
    await tap(page, 'toolbar-brushTool');
    await expect(page.locator('#toolPopover')).toBeVisible();
    await page.locator('#toolPopover-reset').click();
    await expect(page.locator('#toolPopover-edge-value')).toHaveValue('0');
    expect(await page.evaluate(() => [app.device.getGrain(0), app.device.getEdge(0), app.presets.isModified(0)])).toEqual([100, 0, false]);
    await page.locator('#toolPopover-close').click();

    await tap(page, 'toolbar-record');
    await expect.poll(() => page.evaluate(() => !!document.querySelector('.toast button')), { timeout: 15000 }).toBe(true);
    const ui = await page.evaluate(async () => {
      const { readRecording } = await import('/js/recording/recordingFile.js');
      const newest = (await app.storage.list()).filter(e => e.kind === 'recording')[0];
      const rec = await readRecording((await app.storage.loadRecording(newest))[0]);
      return { ui: rec.events.filter(e => e[1] === 'u').map(e => [e[0], ...e.slice(2)]),
               strokes: rec.ops.filter(o => o.op.kind === 'stroke').map(o => [o.op.state.grain, o.op.state.edge]) };
    });
    const picked = ui.ui.find(e => e[1] === 'preset' && e[3] === 'dry');
    expect(ui.ui.filter(e => e[0] === picked[0] && (e[1] === 'grain' || e[1] === 'edge')).map(e => e.slice(1)))
      .toEqual([['grain', 0, 100], ['edge', 0, 0]]);
    const edited = ui.ui.find(e => e[1] === 'edge' && e[3] === 50);
    expect(edited[0]).toBeGreaterThan(picked[0]);
    expect(ui.strokes).toEqual([[100, 50]]);                                     // the stroke carries them

    await page.locator('.toast button', { hasText: 'Open' }).click();
    await expect.poll(() => page.evaluate(() => !!(app.gallery.player && app.gallery.player.isOpen)), { timeout: 15000 }).toBe(true);
    await page.evaluate((t) => app.gallery.player.seek(t), picked[0] + 1);
    await expect(page.locator('#toolPopover')).toBeVisible();
    await expect(page.locator('#toolPopover-edge-value')).toHaveValue('0');
    await page.evaluate((t) => app.gallery.player.seek(t), edited[0] + 1);
    await expect(page.locator('#toolPopover-edge-value')).toHaveValue('50');
    await expect(chip(page, 'Dry')).toHaveAttribute('data-modified', 'true');
    await expect(page.locator('#player-caption')).toHaveText('Brush edge 50% soft');
    await page.locator('#player-close').click();
  });

  test('shaped tips (phase 3): the Flat\'s preview is a bar, its stroke has square ends and turns along a curve, and its recording replays to the same pixels', async ({ page }) => {
    await tap(page, 'toolbar-record');
    await page.locator('#collab-rec-start').click();
    await expect(page.locator('#collab-canvas-status')).toHaveText('Recording your canvas');
    await tap(page, 'toolbar-brushTool');
    await chip(page, 'Flat').click();
    const dab = await page.evaluate(() => {
      const el = document.getElementById('toolPopover-dab'), r = el.getBoundingClientRect();
      return { w: r.width, h: r.height, flat: el.classList.contains('is-flat'), tip: app.device.getTip(0) };
    });
    expect(dab.tip).toBe(1);
    expect(dab.flat).toBe(true);
    expect(dab.h).toBeLessThan(dab.w * 0.4);
    await page.locator('#toolPopover-close').click();
    await page.evaluate(() => app.device.setBlending(0));

    // a straight stroke: its first column is as tall as the band (a round brush's is a sliver)
    await strokeAt(page, [[100, 200], [200, 200], [300, 200]]);
    const ends = await page.evaluate(() => {
      const d = app.device, px = d.layers[d.activeLayerIndex].colorBuffer, W = d.canvasWidth;
      const col = (x) => { let n = 0; for (let y = 150; y < 250; y++) if ((px[x + y * W] >>> 24) > 200) n++; return n; };
      let first = -1;
      for (let x = 80; x < 120 && first < 0; x++) if (col(x) > 0) first = x;
      return { first: col(first + 1), middle: col(200) };
    });
    expect(ends.middle).toBeGreaterThan(20);
    expect(ends.first).toBeGreaterThanOrEqual(ends.middle - 3);
    // a half circle: the band stays its width all round
    const arc = [];
    for (let i = 0; i <= 24; i++) { const a = Math.PI * i / 24; arc.push([400 - 120 * Math.cos(a), 450 - 120 * Math.sin(a)]); }
    await strokeAt(page, arc);
    await tap(page, 'toolbar-record');
    await expect.poll(() => page.evaluate(() => !!document.querySelector('.toast button')), { timeout: 15000 }).toBe(true);

    // the recorded operations, replayed on a blank layer by another painter's context, paint the same pixels
    const replay = await page.evaluate(async () => {
      const { readRecording } = await import('/js/recording/recordingFile.js');
      const newest = (await app.storage.list()).filter(e => e.kind === 'recording')[0];
      const rec = await readRecording((await app.storage.loadRecording(newest))[0]);
      const d = app.device, live = d.layers[d.activeLayerIndex], W = d.canvasWidth, H = d.canvasHeight;
      const strokes = rec.ops.map(o => o.op).filter(op => op.kind === 'stroke');
      const layer = { colorBuffer: new Uint32Array(W * H), opacity: 0x10000, visible: true, locked: false, blend: live.blend, tiles: new Uint8Array(live.tiles.length) };
      const ctx = d.createStrokeContext(d.maxBrushSize);
      for (const op of strokes) d.replayStroke(ctx, { state: op.state, layer, events: op.events, endDab: op.endDab });
      let diff = 0, painted = 0;
      for (let i = 0; i < W * H; i++) { if (layer.colorBuffer[i] !== live.colorBuffer[i]) diff++; if (live.colorBuffer[i]) painted++; }
      return { tips: strokes.map(op => op.state.tip), diff, painted };
    });
    expect(replay.tips).toEqual([1, 1]);
    expect(replay.painted).toBeGreaterThan(10000);
    expect(replay.diff).toBe(0);
  });

  test('a recording keeps the preset picked and edited, and its player shows them in the popover, display only', async ({ page }) => {
    await tap(page, 'toolbar-record');
    await page.locator('#collab-rec-start').click();
    await expect(page.locator('#collab-canvas-status')).toHaveText('Recording your canvas');
    await tap(page, 'toolbar-brushTool');
    await expect(page.locator('#toolPopover')).toBeVisible();
    await chip(page, 'Detail').click();
    await page.waitForTimeout(100);
    await page.locator('#toolPopover-blending-value').fill('10');
    await page.waitForTimeout(100);
    await tap(page, 'toolbar-brushTool');
    await expect(page.locator('#toolPopover')).toBeHidden();
    await tap(page, 'toolbar-record');
    await expect.poll(() => page.evaluate(() => !!document.querySelector('.toast button')), { timeout: 15000 }).toBe(true);

    const ui = await page.evaluate(async () => {
      const { readRecording } = await import('/js/recording/recordingFile.js');
      const newest = (await app.storage.list()).filter(e => e.kind === 'recording')[0];
      const rec = await readRecording((await app.storage.loadRecording(newest))[0]);
      return { start: rec.header.start.presets, ui: rec.events.filter(e => e[1] === 'u').map(e => [e[0], ...e.slice(2)]) };
    });
    expect(ui.start).toEqual({ 0: { selected: 'round', edits: {} }, 1: { selected: 'hb', edits: {} } });
    const picked = ui.ui.find(e => e[1] === 'preset');
    expect(picked).toEqual([expect.any(Number), 'preset', 0, 'detail']);
    const atPick = ui.ui.filter(e => e[0] === picked[0] && e[1] !== 'touch').map(e => e.slice(1));
    expect(atPick).toEqual([['preset', 0, 'detail'], ['size', 0, 3], ['opacity', 0, 100], ['pressureSize', 0, 50], ['grain', 0, 0], ['edge', 0, 0],
                            ['blending', 0], ['autoClean', false], ['clean']]);
    const edited = ui.ui.find(e => e[1] === 'blending' && e[2] === 10);
    expect(edited[0]).toBeGreaterThan(picked[0]);
    const opened = ui.ui.find(e => e[1] === 'open' && e[2] === 'toolPopover');
    expect(opened[0]).toBeLessThan(picked[0]);
    // the finger on the chip, on the popover
    const down = [...ui.ui].reverse().find(e => e[1] === 'touch' && e[2] === 'toolPopover' && e[5] === 0 && e[0] <= picked[0]);
    expect(down[0]).toBeGreaterThan(opened[0]);

    // the player
    const own = await page.evaluate(() => JSON.stringify(app.presets.toJSON()));
    await page.locator('.toast button', { hasText: 'Open' }).click();
    await expect.poll(() => page.evaluate(() => !!(app.gallery.player && app.gallery.player.isOpen)), { timeout: 15000 }).toBe(true);
    const seek = (t) => page.evaluate((t) => app.gallery.player.seek(t), t);
    await seek(opened[0] + 1);
    await expect(page.locator('#toolPopover')).toBeVisible();
    await expect(chip(page, 'Round')).toHaveAttribute('aria-pressed', 'true');
    await expect(page.locator('#toolPopover-size-value')).toHaveValue('24');
    await seek(picked[0] + 1);
    await expect(page.locator('.player-touch')).toBeVisible();
    const onChip = await page.evaluate(() => {
      const m = document.querySelector('.player-touch').getBoundingClientRect();
      const c = [...document.querySelectorAll('#toolPopover-kind-chips button')].find((b) => b.textContent === 'Detail').getBoundingClientRect();
      const x = m.left + m.width / 2, y = m.top + m.height / 2;
      return x >= c.left && x <= c.right && y >= c.top && y <= c.bottom;
    });
    expect(onChip).toBe(true);                                                    // the mark is on the chip tapped
    await expect(chip(page, 'Detail')).toHaveAttribute('aria-pressed', 'true');
    await expect(chip(page, 'Detail')).toHaveAttribute('data-modified', 'false');
    await expect(page.locator('#toolPopover-size-value')).toHaveValue('3');
    await expect(page.locator('#player-caption')).toHaveText('Brush: Detail');
    await seek(edited[0] + 1);
    await expect(chip(page, 'Detail')).toHaveAttribute('data-modified', 'true');
    await expect(page.locator('#toolPopover-blending-value')).toHaveValue('10');
    await expect(page.locator('#toolPopover-reset')).toBeEnabled();
    await seek(opened[0] + 1);                                                    // back: as it started
    await expect(chip(page, 'Round')).toHaveAttribute('aria-pressed', 'true');
    await expect(chip(page, 'Detail')).toHaveAttribute('data-modified', 'false');
    expect(await page.evaluate(() => JSON.stringify(app.presets.toJSON()))).toBe(own);     // display only
    await page.locator('#player-close').click();
    await expect(page.locator('#toolPopover')).toBeHidden();
  });
});
