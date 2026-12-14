// A recording keeps what the painter did beside what they made: the view (zoom, rotation, panning), the
// toolbar (taps, panels, the tool, the brush values) and the raw input (each pen sample, with its
// pressure). Trusted input here: pen strokes through the DevTools protocol, clicks and a Ctrl+wheel zoom.
//
// The player teaches from it: the view follows the painter's, the toolbar shows their tool, a caption
// names what changed. And the input alone, played back through the app on a fresh page, paints the
// recorded picture again (the recording's final hash): recordings are tests.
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

const box = (page) => page.evaluate(() => {
  const r = app.device.canvas.getBoundingClientRect();
  return { x: r.left, y: r.top, w: r.width, h: r.height };
});

// A trusted pen stroke through fractions of the canvas box, the pressure rising then falling.
async function penStroke(cdp, b, pts) {
  const at = ([fx, fy]) => [b.x + fx * b.w, b.y + fy * b.h];
  const n = 24, path = [];
  for (let i = 0; i < pts.length - 1; i++) {
    for (let k = 0; k < n; k++) {
      const u = k / n, [x0, y0] = at(pts[i]), [x1, y1] = at(pts[i + 1]);
      path.push([x0 + (x1 - x0) * u, y0 + (y1 - y0) * u]);
    }
  }
  path.push(at(pts[pts.length - 1]));
  const force = (i) => 0.15 + 0.4 * Math.sin(Math.PI * i / (path.length - 1));
  const ev = (type, [x, y], i, buttons) => cdp.send('Input.dispatchMouseEvent',
    { type, x, y, button: 'left', buttons, clickCount: 1, pointerType: 'pen', force: force(i) });
  await ev('mousePressed', path[0], 0, 1);
  for (let i = 1; i < path.length; i++) await ev('mouseMoved', path[i], i, 1);
  await ev('mouseReleased', path[path.length - 1], path.length - 1, 0);
}

const hash = (page) => page.evaluate(async () => {
  const { deviceHash } = await import('/js/collab/canvas.js');
  return deviceHash(app.device);
});
const picture = (page) => page.evaluate(async () => {
  const { pictureHash } = await import('/js/collab/canvas.js');
  return pictureHash(app.device);
});

const view = (page) => page.evaluate(() => { const t = app.device.cvTransform; return { tx: t.tx, ty: t.ty, s: t.s, r: t.r }; });

// Records a short painting with trusted input. @returns the file (base64), what was painted and the last view
async function recordSession(page) {
  const cdp = await page.context().newCDPSession(page);
  await openPainting(page);
  await tap(page, 'toolbar-record');
  await page.locator('#collab-rec-start').click();
  await expect(page.locator('#collab-canvas-status')).toHaveText('Recording your canvas');
  // the toolbar is scrolled (to Record): a first tap with no scroll of its own must find its button there
  // in a replay too
  await page.locator('#toolbar-layers').click();
  await page.locator('#toolbar-layers').click();

  await page.evaluate(() => app.device.setBrushColor(0x2050c0));
  await penStroke(cdp, await box(page), [[0.15, 0.2], [0.5, 0.35], [0.8, 0.25]]);
  await tap(page, 'toolbar-pencilTool');
  await penStroke(cdp, await box(page), [[0.2, 0.7], [0.6, 0.6]]);
  await tap(page, 'toolbar-brushTool');
  await page.evaluate(() => { if (app.toolPopover.isOpen) app.toolbar.close(app.toolPopover); });
  await tap(page, 'toolbar-layers');
  await page.locator('#layers-add').click();
  await tap(page, 'toolbar-layers');
  await page.evaluate(() => app.device.setBrushColor(0xc04020));
  await page.mouse.move(550, 380);
  await page.keyboard.down('Control');
  await page.mouse.wheel(0, -100);
  await page.mouse.wheel(0, -100);
  await page.keyboard.up('Control');
  await page.waitForTimeout(100);                                       // the last view is written
  await penStroke(cdp, await box(page), [[0.3, 0.4], [0.55, 0.65], [0.7, 0.5]]);

  const painted = await hash(page);
  const paintedPicture = await picture(page);
  const lastView = await view(page);
  await tap(page, 'toolbar-record');
  await expect.poll(() => page.evaluate(() => !!document.querySelector('.toast button')), { timeout: 15000 }).toBe(true);
  const file = await page.evaluate(async () => {
    const newest = (await app.storage.list()).filter(e => e.kind === 'recording')[0];
    const blob = await app.storage.load(newest.id);
    const bytes = new Uint8Array(await blob.arrayBuffer());
    let s = '';
    for (let i = 0; i < bytes.length; i += 0x8000) s += String.fromCharCode(...bytes.subarray(i, i + 0x8000));
    return btoa(s);
  });
  return { file, painted, paintedPicture, lastView };
}

// Replays the input of the recording (base64) on `page`. @returns the hash it paints and the counts
const replay = (page, file, options = {}) => page.evaluate(async ([file, options]) => {
  const { readRecording } = await import('/js/recording/recordingFile.js');
  const { replayInput } = await import('/js/recording/inputReplay.js');
  const { pictureHash } = await import('/js/collab/canvas.js');
  const bytes = Uint8Array.from(atob(file), c => c.charCodeAt(0));
  const rec = await readRecording(new Blob([bytes]));
  if (options.halvePressure) for (const e of rec.events) if (e[1] === 'p') e[7] /= 2;
  const counts = await replayInput(app, rec);
  return { hash: pictureHash(app.device), finalHash: rec.header.finalHash, counts, layers: app.device.layers.length };
}, [file, options]);

test('a recording keeps the view, the toolbar and the pen; the player follows them; its input alone paints the picture again', async ({ page, browser }) => {
  const errors = [];
  page.on('pageerror', (e) => errors.push(e.message));
  const { file, painted, paintedPicture, lastView } = await recordSession(page);

  // the file: the events beside the operations, the start state, the window and the final hash
  const info = await page.evaluate(async (file) => {
    const { readRecording } = await import('/js/recording/recordingFile.js');
    const bytes = Uint8Array.from(atob(file), c => c.charCodeAt(0));
    const rec = await readRecording(new Blob([bytes]));
    const pen = rec.events.filter(e => e[1] === 'p' && e[4] === 1);
    return {
      header: rec.header, kinds: [...new Set(rec.events.map(e => e[1]))].sort(),
      ui: rec.events.filter(e => e[1] === 'u').map(e => e.slice(2)),
      views: rec.events.filter(e => e[1] === 'v').length,
      pen: pen.length, downs: pen.filter(e => e[2] === 0).length, ups: pen.filter(e => e[2] === 2).length,
      pressures: [...new Set(pen.filter(e => e[2] === 1).map(e => e[7]))].length,
      ordered: rec.events.every((e, i) => i === 0 || e[0] >= rec.events[i - 1][0]),
      ops: rec.ops.map(e => e.op.kind),
    };
  }, file);
  expect(info.header.version).toBe(2);
  expect(info.header.viewport).toEqual({ w: 1100, h: 760, dpr: await page.evaluate(() => devicePixelRatio) });
  expect(info.header.finalHash).toBe(paintedPicture);
  expect(info.header.solo).toBe(true);
  expect(info.header.start).toMatchObject({ tool: 0, toolbar: true, mixing: 'paint' });
  expect(info.header.start.scroll).toBeGreaterThan(0);
  expect(info.kinds).toEqual(expect.arrayContaining(['p', 'u', 'v']));
  expect(info.ordered).toBe(true);
  expect([info.downs, info.ups]).toEqual([3, 3]);
  expect(info.pen).toBeGreaterThan(100);
  expect(info.pressures).toBeGreaterThan(10);                              // the raw pressure of each sample
  expect(info.views).toBeGreaterThanOrEqual(2);                            // the start and the zoom
  expect(info.ui).toEqual(expect.arrayContaining([
    ['color', 0x2050c0], ['tap', 'pencilTool'], ['tool', 1], ['tap', 'brushTool'], ['tool', 0],
    ['tap', 'layers'], ['open', 'layers'], ['close', 'layers'], ['color', 0xc04020],
  ]));
  expect(info.ops).toEqual(['mark', 'stroke', 'stroke', 'layer', 'stroke']);

  // the player: at the end, the picture, the painter's view, their toolbar; the whole canvas on request
  await page.locator('.toast button', { hasText: 'Open' }).click();
  await expect.poll(() => page.evaluate(() => !!(app.gallery.player && app.gallery.player.isOpen)), { timeout: 15000 }).toBe(true);
  const classesBefore = await page.evaluate(() => app.toolbar.widgets.map(w => w.button.className));
  await page.evaluate(() => app.gallery.player.seek(app.gallery.player.duration));
  await expect.poll(() => hash(page), { timeout: 10000 }).toBe(painted);
  await expect(page.locator('#mainframe')).toHaveClass(/player-teach/);
  await expect(page.locator('#toolbar')).toBeVisible();
  await expect(page.locator('#toolbar-brushTool')).toHaveClass(/is-selected/);
  await expect(page.locator('#toolbar-pencilTool')).not.toHaveClass(/is-selected/);
  const shown = await view(page);                                          // the same window: the same view
  for (const k of ['tx', 'ty', 's', 'r']) expect(shown[k]).toBeCloseTo(lastView[k], 1);
  await page.evaluate(() => app.gallery.player.seek(0));
  await expect.poll(() => view(page).then(v => v.s)).not.toBeCloseTo(lastView.s, 2);
  await page.evaluate(() => app.gallery.player.seek(app.gallery.player.duration));
  await page.locator('#player-view').click();                              // the whole canvas
  await expect.poll(() => page.evaluate(() => app.device.viewIsFit)).toBe(true);
  await expect(page.locator('#player-view')).toHaveText("Painter's view");
  // a caption names a change while it is recent
  const capAt = await page.evaluate(async (file) => {
    const { readRecording } = await import('/js/recording/recordingFile.js');
    const rec = await readRecording(new Blob([Uint8Array.from(atob(file), c => c.charCodeAt(0))]));
    return rec.events.find(e => e[1] === 'u' && e[2] === 'tool' && e[3] === 1)[0];
  }, file);
  await page.evaluate((t) => app.gallery.player.seek(t + 100), capAt);
  await expect(page.locator('#player-caption')).toBeVisible();
  await expect(page.locator('#player-caption')).toHaveText('Pencil');
  await expect(page.locator('#toolbar-pencilTool')).toHaveClass(/is-selected/);
  await page.locator('#player-close').click();
  await expect(page.locator('#player-caption')).toHaveCount(0);
  expect(await page.evaluate(() => app.toolbar.widgets.map(w => w.button.className))).toEqual(classesBefore);
  expect(await page.evaluate(() => app.device.viewIsFit)).toBe(true);
  expect(errors).toEqual([]);

  // the input, on a fresh page of the same size, paints the recorded picture again. The colours were set
  // by the test, not by input: they come from the recorded values; the tools and the new layer come
  // from the replayed taps and clicks.
  const fresh = await browser.newPage({ viewport: { width: 1100, height: 760 } });
  const freshErrors = [];
  fresh.on('pageerror', (e) => freshErrors.push(e.message));
  await openPainting(fresh);
  const out = await replay(fresh, file);
  expect(out.counts.clicks).toBeGreaterThanOrEqual(4);
  expect(out.layers).toBe(2);
  expect(out.hash).toBe(out.finalHash);
  expect(freshErrors).toEqual([]);
  await fresh.close();

  // control: the same input with half the pen pressure paints another picture
  const bad = await browser.newPage({ viewport: { width: 1100, height: 760 } });
  await openPainting(bad);
  const worse = await replay(bad, file, { halvePressure: true });
  expect(worse.hash).not.toBe(worse.finalHash);
  await bad.close();
});
