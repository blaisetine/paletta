// An exported video shows what the player shows: the painting, and the toolbar and the panels the painter
// used, painted from the page into the video's frames (js/recording/domPaint.js). Each panel painted is
// compared with a screenshot of the page at the same moment.
//   The panels painted from the page: Chromium and WebKit (the engine of Safari on iPad, where the canvas must
//   also stay clean for a video to be recorded from it).
//   A recording's video, and its options (the toolbar and panels left out, pauses skipped): Chromium. Made frame by
//   frame (WebCodecs): every frame at its time however long it takes to paint, the voice in sync, a file that
//   plays and seeks in a <video>; where the browser encodes no video, recorded in real time (MediaRecorder).
//   Playwright's WebKit on Linux makes no video (its VideoEncoder takes no codec, it has no MediaRecorder) and saves
//   no recording to open in the player.
//   The toolbar painted again in part: Chromium (the same: no recording to open in WebKit).
import { test, expect } from '@playwright/test';
import { writeFileSync } from 'fs';

test.setTimeout(120000);
test.use({ viewport: { width: 1100, height: 760 } });

// the largest mean difference per channel (0–255) between a panel painted and on the screen: up to about 4 when
// this was written (the browsers' own sliders are drawn alike, not the same), against 100 to 150 with no panels
const MAX_DIFF = 6;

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

// The mean difference per channel over each of `ids`' boxes between the screen (a PNG) and a frame (a data URL),
// leaving out what is on the screen only: the player's bar, its caption (the video draws its own) and toasts.
const compare = (page, screen, frame, ids) => page.evaluate(async ({ screen, frame, ids }) => {
  const load = (src) => new Promise((ok, err) => { const i = new Image(); i.onload = () => ok(i); i.onerror = err; i.src = src; });
  const [a, b] = await Promise.all([load('data:image/png;base64,' + screen), load(frame)]);
  const k = devicePixelRatio, W = Math.round(innerWidth * k), H = Math.round(innerHeight * k);      // device pixels
  const pixels = (img) => {
    const c = document.createElement('canvas');
    c.width = W; c.height = H;
    const x = c.getContext('2d');
    x.drawImage(img, 0, 0, W, H);
    return x.getImageData(0, 0, W, H).data;
  };
  const pa = pixels(a), pb = pixels(b);
  const box = (r) => ({ left: r.left * k, top: r.top * k, right: r.right * k, bottom: r.bottom * k });
  const skip = [...document.querySelectorAll('#player-bar, #player-caption, .toast')].map(e => box(e.getBoundingClientRect()));
  const out = {};
  for (const id of ids) {
    const r = box(document.getElementById(id).getBoundingClientRect());
    let sum = 0, n = 0;
    for (let y = Math.max(0, Math.floor(r.top)); y < Math.min(H, Math.ceil(r.bottom)); y++) {
      for (let x = Math.max(0, Math.floor(r.left)); x < Math.min(W, Math.ceil(r.right)); x++) {
        if (skip.some(s => x >= s.left && x < s.right && y >= s.top && y < s.bottom)) continue;
        const i = (x + y * W) * 4;
        sum += Math.abs(pa[i] - pb[i]) + Math.abs(pa[i + 1] - pb[i + 1]) + Math.abs(pa[i + 2] - pb[i + 2]);
        n += 3;
      }
    }
    out[id] = n ? sum / n : Infinity;
  }
  return out;
}, { screen, frame, ids });

// The frame the video would have now (the player's own frame drawing); `bare`: without the toolbar and panels.
const frameNow = (page, bare = false) => page.evaluate(async (bare) => {
  const pl = app.gallery.player, out = document.createElement('canvas');
  const f = pl._videoFrame(out, app.device.getCanvas(), { ui: !bare });
  await f.ready;
  f(pl.time);
  f(pl.time);                           // a second frame: the layers painted once are reused
  f.dispose();
  return out.toDataURL('image/png');
}, bare);

// The screen with the toolbar and the open panels painted by DomPainter over `ground` (a screenshot without
// them), as a data URL; the canvas must read back (a tainted one throws).
const paintedOver = (page, ground) => page.evaluate(async (ground) => {
  const { DomPainter } = await import('/js/recording/domPaint.js');
  const img = await new Promise((ok, err) => { const i = new Image(); i.onload = () => ok(i); i.onerror = err; i.src = 'data:image/png;base64,' + ground; });
  const k = devicePixelRatio, out = document.createElement('canvas');
  out.width = Math.round(innerWidth * k); out.height = Math.round(innerHeight * k);
  const ctx = out.getContext('2d');
  ctx.drawImage(img, 0, 0, out.width, out.height);
  const roots = [...app.panels.panels.filter(p => p.isOpen).map(p => p.el), document.getElementById('toolbar')];
  const painter = new DomPainter();
  await painter.preload(roots);
  for (const el of roots) painter.paint(ctx, el, { s: k, x: 0, y: 0 });
  ctx.getImageData(0, 0, 1, 1);
  return out.toDataURL('image/png');
}, ground);

test('the toolbar and the panels painted from the page look as on the screen', async ({ page }, info) => {
  const errors = [];
  page.on('pageerror', (e) => errors.push(e.message));
  await openPainting(page);
  const results = {};
  const check = async (name, ids, open, close) => {
    const toolbar = (v) => page.evaluate((v) => { document.getElementById('toolbar').style.visibility = v; }, v);
    await toolbar('hidden');                                            // the ground: the page without the toolbar
    const ground = (await page.screenshot()).toString('base64');
    await toolbar('');
    await open();
    await page.waitForTimeout(400);
    const screen = (await page.screenshot()).toString('base64');
    const painted = await paintedOver(page, ground);
    writeFileSync(info.outputPath(name + '-screen.png'), Buffer.from(screen, 'base64'));            // to look at when it fails
    writeFileSync(info.outputPath(name + '-painted.png'), Buffer.from(painted.split(',')[1], 'base64'));
    results[name] = await compare(page, screen, painted, ids);
    await close();
    await page.waitForTimeout(300);
  };
  await check('wheel', ['colorPicker', 'toolbar'], async () => {
    await tap(page, 'toolbar-colorPicker');
    await drag(page, '#colorPicker-valuePanel', [0.2, 0.2], [0.85, 0.6]);
  }, () => tap(page, 'toolbar-colorPicker'));
  // the checkbox on its own too: it is too small to tell in the whole panel's mean
  await check('brush', ['toolPopover', 'toolPopover-autoClean', 'toolbar'], async () => {
    await tap(page, 'toolbar-brushTool');
    await page.locator('#toolPopover .toolPopover-kind', { hasText: 'Flat' }).click();
    await page.locator('#toolPopover-autoClean').check();
    await page.mouse.move(1000, 700);                                   // off it: not the browser's hover look
  }, () => tap(page, 'toolbar-brushTool'));
  await check('blend', ['layers', 'toolbar'], async () => {
    await tap(page, 'toolbar-layers');
    await page.locator('#layers-add').click();
    await page.locator('#layers .layer.is-active .layer-blendMode').click();
    await expect(page.locator('#layers-blend')).toBeVisible();
  }, () => page.keyboard.press('Escape'));
  console.log(JSON.stringify(results));
  for (const name in results) for (const id in results[name]) expect(results[name][id], name + ' ' + id).toBeLessThan(MAX_DIFF);
  expect(errors).toEqual([]);
});

test('the toolbar painted again only where a button changed (a tap, a tool picked) matches the toolbar painted whole', async ({ page, browserName }, info) => {
  test.skip(browserName === 'webkit', 'Playwright\'s WebKit stores no Blob in IndexedDB: a recording is not saved to open');
  const errors = [];
  page.on('pageerror', (e) => errors.push(e.message));
  await openPainting(page);
  await tap(page, 'toolbar-record');
  await page.locator('#collab-rec-start').click();
  await expect(page.locator('#collab-canvas-status')).toHaveText('Recording your canvas');
  // taps on the toolbar: a panel opened and closed, a tool picked, the brush panel opened and closed
  for (const id of ['toolbar-colorPicker', 'toolbar-colorPicker', 'toolbar-pencilTool', 'toolbar-brushTool', 'toolbar-brushTool', 'toolbar-brushTool']) {
    await tap(page, id);
    await page.waitForTimeout(250);
  }
  await tap(page, 'toolbar-record');
  await expect.poll(() => page.evaluate(() => !!document.querySelector('.toast button')), { timeout: 20000 }).toBe(true);
  await page.locator('.toast button', { hasText: 'Open' }).click();
  await expect.poll(() => page.evaluate(() => !!(app.gallery.player && app.gallery.player.isOpen)), { timeout: 20000 }).toBe(true);

  // the frames as an export makes them, 30 per second; after each, the overlay's toolbar against one painted whole
  const out = await page.evaluate(async () => {
    const { DomPainter } = await import('/js/recording/domPaint.js');
    const pl = app.gallery.player, canvas = document.createElement('canvas');
    const f = pl._videoFrame(canvas, app.device.getCanvas()), ov = f.overlay;
    await f.ready;
    const whole = new DomPainter(), toolbar = document.getElementById('toolbar');
    await whole.preload([toolbar]);
    const ref = document.createElement('canvas');
    ref.width = ov.toolbarLayer.width; ref.height = ov.toolbarLayer.height;
    const rctx = ref.getContext('2d');
    let parts = 0, worst = 0, compared = 0, shots = null;
    const paint = ov.painter.paint;
    ov.painter.paint = function (ctx, el, base, cull) { if (cull) parts++; return paint.apply(this, arguments); };
    for (let t = 0; t <= pl.duration; t += 1000 / 30) {
      await pl.seek(t);
      f(t);
      rctx.setTransform(1, 0, 0, 1, 0, 0);
      rctx.clearRect(0, 0, ref.width, ref.height);
      whole.paint(rctx, toolbar, ov.base);
      const a = ov.toolbarLayer.getContext('2d').getImageData(0, 0, ref.width, ref.height).data, b = rctx.getImageData(0, 0, ref.width, ref.height).data;
      let sum = 0, n = 0;
      const r = toolbar.getBoundingClientRect(), s = ov.base.s;
      for (let y = Math.floor(r.top * s); y < Math.min(ref.height, Math.ceil(r.bottom * s)); y++) {
        for (let x = Math.floor(r.left * s); x < Math.ceil(r.right * s); x++) {
          const i = (x + y * ref.width) * 4;
          for (let c = 0; c < 4; c++) sum += Math.abs(a[i + c] - b[i + c]);
          n += 4;
        }
      }
      if (ov.painted.toolbar === ov.frames - 1) {       // a frame that painted it
        compared++;
        if (sum / n > worst) { worst = sum / n; shots = [ov.toolbarLayer.toDataURL(), ref.toDataURL()]; }
      }
    }
    f.dispose();
    return { parts, compared, worst, shots };
  });
  if (out.worst >= 0.5) {       // to look at when it fails
    writeFileSync(info.outputPath('partial.png'), Buffer.from(out.shots[0].split(',')[1], 'base64'));
    writeFileSync(info.outputPath('whole.png'), Buffer.from(out.shots[1].split(',')[1], 'base64'));
  }
  expect(out.compared, 'frames that painted the toolbar').toBeGreaterThan(10);
  expect(out.parts, 'toolbar paints of only what changed').toBeGreaterThan(5);
  expect(out.worst, 'the largest mean difference per channel').toBeLessThan(0.5);
  expect(errors).toEqual([]);
});

const NO_VIDEO = 'Playwright\'s WebKit on Linux makes no video: its VideoEncoder takes no codec, and it has no MediaRecorder';

test('a video shows the toolbar and the panels as the player shows them', async ({ page, browserName }, info) => {
  test.skip(browserName === 'webkit', NO_VIDEO);
  const errors = [];
  page.on('pageerror', (e) => errors.push(e.message));
  await openPainting(page);
  await tap(page, 'toolbar-record');
  await page.locator('#collab-rec-start').click();
  await expect(page.locator('#collab-canvas-status')).toHaveText('Recording your canvas');

  // a colour dragged on the wheel; the Flat brush picked in the brush panel; a layer's blend menu
  await tap(page, 'toolbar-colorPicker');
  await drag(page, '#colorPicker-valuePanel', [0.2, 0.2], [0.85, 0.6]);
  await tap(page, 'toolbar-colorPicker');
  await tap(page, 'toolbar-brushTool');
  await page.locator('#toolPopover .toolPopover-kind', { hasText: 'Flat' }).click();
  await page.waitForTimeout(300);
  await tap(page, 'toolbar-brushTool');
  await tap(page, 'toolbar-layers');
  await page.locator('#layers-add').click();
  await page.locator('#layers .layer.is-active .layer-blendMode').click();
  await expect(page.locator('#layers-blend')).toBeVisible();
  await page.waitForTimeout(300);
  await page.locator('#layers-blend .layers-blend-item[data-mode="1"]').click();
  await tap(page, 'toolbar-layers');
  await tap(page, 'toolbar-record');
  await expect.poll(() => page.evaluate(() => !!document.querySelector('.toast button')), { timeout: 20000 }).toBe(true);

  const ui = await page.evaluate(async () => {
    const { readRecording } = await import('/js/recording/recordingFile.js');
    const newest = (await app.storage.list()).filter(e => e.kind === 'recording')[0];
    const rec = await readRecording((await app.storage.loadRecording(newest))[0]);
    return rec.events.filter(e => e[1] === 'u').map(e => [e[0], ...e.slice(2)]);
  });
  const touches = ui.filter(e => e[1] === 'touch' && e[2] === 'colorPicker');
  const moments = [
    { name: 'wheel', t: touches[Math.floor(touches.length / 2)][0] + 1, ids: ['colorPicker', 'toolbar'] },
    { name: 'brush', t: ui.find(e => e[1] === 'preset')[0] + 150, ids: ['toolPopover', 'toolbar'] },
    { name: 'blend', t: ui.find(e => e[1] === 'popup' && e[2] === 'blend')[0] + 150, ids: ['layers', 'toolbar'] },
  ];

  await page.locator('.toast button', { hasText: 'Open' }).click();
  await expect.poll(() => page.evaluate(() => !!(app.gallery.player && app.gallery.player.isOpen)), { timeout: 20000 }).toBe(true);
  const results = {};
  for (const m of moments) {
    await page.evaluate((t) => app.gallery.player.seek(t), m.t);
    await expect.poll(() => page.evaluate((id) => getComputedStyle(document.getElementById(id)).display !== 'none', m.ids[0])).toBe(true);
    await page.waitForTimeout(600);                                     // transitions and the touch's fade settle
    const screen = (await page.screenshot()).toString('base64');
    const frame = await frameNow(page);
    writeFileSync(info.outputPath(m.name + '-screen.png'), Buffer.from(screen, 'base64'));          // to look at when it fails
    writeFileSync(info.outputPath(m.name + '-frame.png'), Buffer.from(frame.split(',')[1], 'base64'));
    results[m.name] = await compare(page, screen, frame, m.ids);
    if (m.name === 'wheel') results.bare = await compare(page, screen, await frameNow(page, true), m.ids);    // the measure tells
  }
  console.log(JSON.stringify(results));
  for (const m of moments) for (const id of m.ids) expect(results[m.name][id], m.name + ' ' + id).toBeLessThan(MAX_DIFF);
  expect(Math.min(results.bare.colorPicker, results.bare.toolbar)).toBeGreaterThan(4 * MAX_DIFF);

  // the export itself: a video, recorded from frames with the brush panel in them
  const exported = await page.evaluate(async (t) => {
    const pl = app.gallery.player, orig = pl._videoFrame.bind(pl);
    let shot = null;
    pl._videoFrame = (out, canvas) => {
      const f = orig(out, canvas);
      const g = (time, v) => { f(time, v); if (!shot && time >= t) shot = out.toDataURL('image/png'); };
      g.ready = f.ready;
      g.dispose = f.dispose;
      return g;
    };
    const blob = await pl.exportVideo(() => {});
    pl._videoFrame = orig;
    return { size: blob.size, shot };
  }, moments[1].t);
  expect(exported.size).toBeGreaterThan(1000);
  await page.evaluate((t) => app.gallery.player.seek(t), moments[1].t);
  await page.waitForTimeout(600);
  const screen = (await page.screenshot()).toString('base64');
  const during = await compare(page, screen, exported.shot, ['toolPopover']);
  expect(during.toolPopover).toBeLessThan(MAX_DIFF);
  expect(errors).toEqual([]);
});

test('Export video asks for its options: the toolbar and panels left out, pauses skipped make a shorter video', async ({ page, browserName }) => {
  test.skip(browserName === 'webkit', NO_VIDEO);
  const errors = [];
  page.on('pageerror', (e) => errors.push(e.message));
  await openPainting(page);
  const box = await page.locator('#canvas').boundingBox();
  const stroke = async (y) => {
    await page.mouse.move(box.x + 240, box.y + y);
    await page.mouse.down();
    await page.mouse.move(box.x + 360, box.y + y + 40, { steps: 12 });
    await page.mouse.up();
  };
  await tap(page, 'toolbar-record');
  await page.locator('#collab-rec-start').click();
  await expect(page.locator('#collab-canvas-status')).toHaveText('Recording your canvas');
  await stroke(240);
  await page.waitForTimeout(6000);                                      // a pause
  await stroke(320);
  await tap(page, 'toolbar-record');
  await expect.poll(() => page.evaluate(() => !!document.querySelector('.toast button')), { timeout: 20000 }).toBe(true);
  await page.locator('.toast button', { hasText: 'Open' }).click();
  await expect.poll(() => page.evaluate(() => !!(app.gallery.player && app.gallery.player.isOpen)), { timeout: 20000 }).toBe(true);

  // the sheet: the toolbar and panels shown, pauses kept, as the defaults; Cancel makes no video
  const asked = await page.evaluate(() => {
    const pl = app.gallery.player, calls = [];
    pl.exportVideo = async (progress, options) => { calls.push(options); return new Blob([]); };
    window.__calls = calls;
    return pl.track.hasUI;
  });
  expect(asked).toBe(true);
  await page.locator('#player-export').click();
  await expect(page.locator('#player-video-options')).toBeVisible();
  await expect(page.locator('#player-video-ui')).toBeChecked();
  await expect(page.locator('#player-video-skip')).not.toBeChecked();
  await page.locator('#player-video-cancel').click();
  await expect(page.locator('#player-video-options')).toHaveCount(0);
  await page.locator('#player-export').click();
  await page.locator('#player-video-ui').uncheck();
  await page.locator('#player-video-skip').check();
  const download = page.waitForEvent('download');
  await page.locator('#player-video-make').click();
  await download;
  expect(await page.evaluate(() => window.__calls)).toEqual([{ ui: false, skipPauses: true }]);
  await page.locator('#player-export').click();                        // the choice is kept
  await expect(page.locator('#player-video-ui')).not.toBeChecked();
  await expect(page.locator('#player-video-skip')).toBeChecked();
  await page.keyboard.press('Escape');
  await expect(page.locator('#player-video-options')).toHaveCount(0);

  // the video itself: no toolbar painted into it, and the pause left out (it is made in real time)
  const made = await page.evaluate(async () => {
    const pl = app.gallery.player, orig = pl._videoFrame.bind(pl);
    delete pl.exportVideo;
    let overlay = 'not made';
    pl._videoFrame = (out, canvas, options) => {
      const f = orig(out, canvas, options);
      const g = (t, v) => { f(t, v); overlay = f.stats(); };
      g.ready = f.ready;
      g.dispose = f.dispose;
      return g;
    };
    const t0 = performance.now();
    const blob = await pl.exportVideo(() => {}, { ui: false, skipPauses: true });
    const ms = performance.now() - t0;
    pl._videoFrame = orig;
    const { skipPauses } = await import('/js/recording/player.js'), { readMp4 } = await import('/tests/mp4Reader.js');
    const video = readMp4(new Uint8Array(await blob.arrayBuffer())).tracks.find(t => t.handler === 'vide');
    return { size: blob.size, ms, duration: pl.duration, overlay, skipped: skipPauses(pl._activity(false), pl.duration).duration,
             frames: video.samples.length, length: video.duration / video.timescale * 1000 };
  });
  console.log(JSON.stringify(made));
  expect(made.size).toBeGreaterThan(1000);
  expect(made.overlay, 'no toolbar and panels painted').toBe(null);
  expect(made.duration).toBeGreaterThan(6000);
  expect(made.ms, 'the video made without the pause').toBeLessThan(made.duration - 3000);
  // as long as the recording without its pause, to the frame
  expect(made.frames).toBe(Math.ceil(made.skipped * 30 / 1000));
  expect(made.length - made.skipped).toBeGreaterThanOrEqual(0);
  expect(made.length - made.skipped).toBeLessThan(1000 / 30);
  expect(errors).toEqual([]);
});

// A recording made here: `steps` while it records (`voice`: with the microphone, Chromium's fake one), then opened.
async function recordAndOpen(page, steps, { voice = false } = {}) {
  await openPainting(page);
  await tap(page, 'toolbar-record');
  if (voice) await page.locator('#collab-rec-audio').check();
  await page.locator('#collab-rec-start').click();
  await expect(page.locator('#collab-canvas-status')).toHaveText(voice ? 'Recording your canvas and your voice' : 'Recording your canvas');
  await steps();
  await tap(page, 'toolbar-record');
  await expect.poll(() => page.evaluate(() => !!document.querySelector('.toast button')), { timeout: 20000 }).toBe(true);
  await page.locator('.toast button', { hasText: 'Open' }).click();
  await expect.poll(() => page.evaluate(() => !!(app.gallery.player && app.gallery.player.isOpen)), { timeout: 20000 }).toBe(true);
}

async function strokes(page) {
  const box = await page.locator('#canvas').boundingBox();
  for (const y of [200, 300]) {
    await page.mouse.move(box.x + 240, box.y + y);
    await page.mouse.down();
    await page.mouse.move(box.x + 400, box.y + y + 60, { steps: 10 });
    await page.mouse.up();
    await page.waitForTimeout(400);
  }
}

test('a video is made frame by frame: every frame at its time, even at 100 ms a frame to paint; it plays and seeks as painted', async ({ page, browserName }) => {
  test.skip(browserName === 'webkit', NO_VIDEO);
  const errors = [];
  page.on('pageerror', (e) => errors.push(e.message));
  await recordAndOpen(page, async () => {
    await strokes(page);
    await tap(page, 'toolbar-colorPicker');                             // a panel opened: a frame that paints it
    await page.waitForTimeout(500);
    await tap(page, 'toolbar-colorPicker');
    await tap(page, 'toolbar-layers');
    await page.waitForTimeout(500);
    await tap(page, 'toolbar-layers');
    await page.waitForTimeout(300);
  });

  // an export whose frames are painted as they come, some kept to compare with the video; `slow`: each takes 100 ms
  const exportIn = (slow) => page.evaluate(async (slow) => {
    const { readMp4 } = await import('/tests/mp4Reader.js');
    const pl = app.gallery.player, orig = pl._videoFrame.bind(pl);
    const kept = new Map(), keep = [10, 40, 70], hashes = [];
    let frames = 0, W = 0, H = 0;
    pl._videoFrame = (out, canvas, options) => {
      const f = orig(out, canvas, options);
      W = out.width; H = out.height;
      const g = (t, v) => {
        f(t, v);
        const px = out.getContext('2d').getImageData(0, 0, W, H).data;
        if (keep.includes(frames)) kept.set(frames, px);
        let h = 0;
        for (let k = 0; k < px.length; k += 3) h = (h * 31 + px[k]) | 0;
        hashes.push(h);
        frames++;
        if (slow) { const until = performance.now() + 100; while (performance.now() < until); }
      };
      g.ready = f.ready;
      g.dispose = f.dispose;
      return g;
    };
    const t0 = performance.now();
    const blob = await pl.exportVideo(() => {});
    const ms = performance.now() - t0;
    pl._videoFrame = orig;
    const track = readMp4(new Uint8Array(await blob.arrayBuffer())).tracks.find(t => t.handler === 'vide');
    // the file in a <video>: its length and size, and frame i seeked to (the middle of its time) against the one painted
    const el = document.createElement('video');
    el.muted = true;
    el.src = URL.createObjectURL(blob);
    await new Promise((ok, err) => { el.onloadeddata = ok; el.onerror = () => err(new Error('the video does not load: ' + (el.error && el.error.message))); });
    const c = document.createElement('canvas');
    c.width = W; c.height = H;
    const ctx = c.getContext('2d', { willReadFrequently: true });
    const diffs = {};
    for (const i of [...keep, 'end']) {
      el.currentTime = i === 'end' ? el.duration - 0.5 / 30 : (i + 0.5) / 30;
      await new Promise((ok) => { el.onseeked = ok; });
      if (i === 'end') break;
      ctx.drawImage(el, 0, 0, W, H);
      const a = ctx.getImageData(0, 0, W, H).data, b = kept.get(i);
      let sum = 0;
      for (let k = 0; k < a.length; k += 4) sum += Math.abs(a[k] - b[k]) + Math.abs(a[k + 1] - b[k + 1]) + Math.abs(a[k + 2] - b[k + 2]);
      diffs[i] = sum / (a.length / 4 * 3);
    }
    URL.revokeObjectURL(el.src);
    return { ms, frames, duration: pl.duration, type: blob.type, size: blob.size, W, H, width: el.videoWidth, height: el.videoHeight,
             seconds: el.duration, timescale: track.timescale, samples: track.samples.map(s => [s.time, s.duration, s.sync]), diffs, hashes };
  }, slow);

  const check = (made) => {
    const n = Math.ceil(made.duration * 30 / 1000);
    expect(made.type).toBe('video/mp4');
    expect(made.frames, 'frames painted').toBe(n);
    expect(made.timescale).toBe(30000);
    expect(made.samples.length, 'frames in the file').toBe(n);
    // every frame at i / 30 s for 1 / 30 s: no gap, none twice; a keyframe every 2 s
    expect(made.samples.filter((s, i) => s[0] !== i * 1000 || s[1] !== 1000)).toEqual([]);
    expect(made.samples.map((s, i) => [i, s[2]]).filter(([i, key]) => key !== (i % 60 === 0))).toEqual([]);
    // as long as the recording (to the frame), the screen's size
    expect(made.seconds * 1000 - made.duration).toBeGreaterThanOrEqual(0);
    expect(made.seconds * 1000 - made.duration).toBeLessThan(1000 / 30);
    expect([made.width, made.height]).toEqual([made.W, made.H]);
    // each frame seeked to is the frame painted, but for the compression
    expect(Object.keys(made.diffs)).toEqual(['10', '40', '70']);
    for (const i in made.diffs) expect(made.diffs[i], 'frame ' + i).toBeLessThan(3);
  };

  const slow = await exportIn(true);
  console.log('slow', JSON.stringify({ ...slow, samples: slow.samples.length, hashes: undefined }));
  check(slow);
  expect(slow.ms, 'each frame took 100 ms to paint').toBeGreaterThan(slow.frames * 100);

  const fast = await exportIn(false);
  console.log('normal', JSON.stringify({ ...fast, samples: fast.samples.length, hashes: undefined }));
  check(fast);
  expect(fast.ms, 'faster than real time').toBeLessThan(fast.duration);
  // the same frames, whatever each took to paint: the toolbar's glows and the panels' animations follow the video
  expect(fast.hashes.map((h, i) => (h === slow.hashes[i] ? '.' : 'X')).join('')).toBe('.'.repeat(fast.frames));

  // Cancel during the export: it stops (an AbortError), and the player makes the next one
  const cancelled = await page.evaluate(async () => {
    const pl = app.gallery.player;
    let at = 0;
    const result = await pl.exportVideo((f) => { at = f; if (f >= 0.3) pl.cancelExport(); }).then(() => 'made', (e) => e.name);
    return { result, at, exporting: pl.exporting, again: (await pl.exportVideo(() => {})).size };
  });
  expect(cancelled.result).toBe('AbortError');
  expect(cancelled.at).toBeLessThan(0.5);
  expect(cancelled.exporting).toBe(false);
  expect(cancelled.again).toBeGreaterThan(1000);

  // without a video encoder: recorded in real time, as before
  const recorded = await page.evaluate(async () => {
    const pl = app.gallery.player, VE = window.VideoEncoder;
    window.VideoEncoder = undefined;
    try {
      const t0 = performance.now();
      const blob = await pl.exportVideo(() => {});
      return { ms: performance.now() - t0, type: blob.type, size: blob.size, duration: pl.duration };
    } finally {
      window.VideoEncoder = VE;
    }
  });
  console.log('recorded', JSON.stringify(recorded));
  expect(recorded.type).toMatch(/^video\/(webm|mp4)/);
  expect(recorded.size).toBeGreaterThan(1000);
  expect(recorded.ms, 'in real time').toBeGreaterThan(recorded.duration);
  expect(errors).toEqual([]);
});

test('the voice of each sitting is in the video where the sitting plays, in sync within a frame', async ({ page, browserName }) => {
  test.skip(browserName === 'webkit', NO_VIDEO);
  const errors = [];
  page.on('pageerror', (e) => errors.push(e.message));
  await recordAndOpen(page, async () => {
    await strokes(page);
    await page.waitForTimeout(2500);                                    // the fake microphone's beeps
  }, { voice: true });

  const made = await page.evaluate(async () => {
    const { readMp4 } = await import('/tests/mp4Reader.js');
    const pl = app.gallery.player, blob = pl.blob;
    // two sittings of the same recording, back to back
    const onClose = pl.onClose;
    pl.onClose = null;
    await pl.open([blob, blob], { continues: [false, true] });
    pl.onClose = onClose;
    const decode = async (b) => (await new OfflineAudioContext(1, 1, 48000).decodeAudioData(await b.arrayBuffer())).getChannelData(0);
    const source = await decode(pl._audios[0].blob);
    // what the video should hold: each sitting's voice from its start, cut at its end
    const segs = pl.engine.segments, n = Math.round(pl.duration * 48);
    const want = new Float32Array(n);
    for (const s of segs) {
      const from = Math.round(s.offset * 48), to = Math.min(n, Math.round((s.offset + s.duration) * 48));
      want.set(source.subarray(0, Math.max(0, to - from)), from);
    }
    const peak = want.reduce((m, x) => Math.max(m, Math.abs(x)), 0);
    // where a sound starts after 50 ms of quiet (a third of the peak)
    const onsets = (x) => {
      const out = [];
      let quiet = 0;
      for (let i = 0; i < x.length; i++) {
        if (Math.abs(x[i]) >= peak / 3) { if (quiet >= 2400) out.push(i); quiet = 0; } else quiet++;
      }
      return out;
    };
    const run = async () => {
      const file = await pl.exportVideo(() => {});
      const mp4 = readMp4(new Uint8Array(await file.arrayBuffer()));
      const got = await decode(file);
      const a = onsets(want), b = onsets(got);
      const off = a.map(i => { const j = b.reduce((best, k) => (Math.abs(k - i) < Math.abs(best - i) ? k : best), Infinity); return (j - i) / 48; });
      const audio = mp4.tracks.find(t => t.handler === 'soun'), video = mp4.tracks.find(t => t.handler === 'vide');
      return { onsets: a.length, found: b.length, off, worst: Math.max(...off.map(Math.abs)), codec: audio && audio.entry.type,
               audioMs: audio && audio.duration / audio.timescale * 1000, videoMs: video.duration / video.timescale * 1000,
               decodedMs: got.length / 48 };
    };
    const streamed = await run();
    // decoded whole (decodeAudioData), as where AudioDecoder cannot decode the recording
    const AD = window.AudioDecoder;
    window.AudioDecoder = undefined;
    let whole;
    try { whole = await run(); } finally { window.AudioDecoder = AD; }
    return { duration: pl.duration, segments: segs.map(s => [s.offset, s.duration]), peak, streamed, whole };
  });
  console.log(JSON.stringify(made));
  expect(made.segments.length).toBe(2);
  expect(made.peak).toBeGreaterThan(0.05);
  for (const run of [made.streamed, made.whole]) {
    expect(run.codec).toMatch(/^(mp4a|Opus)$/);
    expect(run.onsets, 'beeps in both sittings').toBeGreaterThanOrEqual(4);
    expect(run.found).toBe(run.onsets);
    expect(run.worst, 'the voice off by (ms)').toBeLessThan(1000 / 30);
    // the voice as long as the video, to the frame
    expect(Math.abs(run.audioMs - run.videoMs)).toBeLessThan(1000 / 30);
    expect(Math.abs(run.decodedMs - run.videoMs)).toBeLessThan(1000 / 30);
  }
  expect(errors).toEqual([]);
});
