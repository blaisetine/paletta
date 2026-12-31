// Recording alone, end to end: the toolbar's Record button opens the same "Record your canvas" dialog
// as in a session (with the microphone in place of the group conversation), the session bar shows the
// dot, what is recorded and a mute button; the gallery, a picture and painting together wait until
// the recording stops; the saved file holds the strokes, the undo and the voice, and the player rebuilds
// the painting exactly from it.
import { test, expect } from '@playwright/test';

test.setTimeout(60000);

async function openPainting(page) {
  await page.goto('index.html');
  await page.waitForFunction(() => window.app && window.app.started);
  await page.evaluate(() => { app.gallery.open(); app.gallery.__newProject(); });
  await page.waitForFunction(() => document.getElementById('mainframe').style.display === 'block');
  await page.evaluate(() => { if (!app.toolbar.__visible) app.toolbar.toggle(); });
}

// A stroke at fractions of the canvas box, in page coordinates.
async function paint(page, pts, color) {
  await page.evaluate(([pts, color]) => {
    const r = app.device.canvas.getBoundingClientRect();
    const at = ([fx, fy]) => [r.left + fx * r.width, r.top + fy * r.height];
    app.device.setBrushColor(color);
    app.device.setBrushSize(app.device.paintTool, 24);
    const [x0, y0] = at(pts[0]);
    app.device.beginStroke(x0, y0, 1, 'pen');
    for (const p of pts.slice(1)) { const [x, y] = at(p); app.device.moveStroke(x, y, 1); }
    app.device.endStroke();
  }, [pts, color]);
}

const tapRecord = async (page) => {
  await page.evaluate(() => { const s = app.toolbar.pageSlider; s.scrollIntoView(s.items.indexOf(document.getElementById('toolbar-record'))); });
  await page.locator('#toolbar-record').click();
};

const recordings = (page) => page.evaluate(() => app.storage.list().then(r => r.filter(e => e.kind === 'recording').length));

const hash = (page) => page.evaluate(async () => {
  const { documentHash } = await import('/js/collab/sync.js');
  const layers = app.device.layers;
  return documentHash(layers.map(l => ({ ...l, opacity: l.canonicalOpacity })), layers.map(l => l.colorBuffer));
});

test.use({ permissions: ['microphone'] });

test('recording alone with audio: the same dialog and bar as in a session, mute, the guards, and a file that replays the painting', async ({ page }) => {
  const errors = [];
  page.on('pageerror', (e) => errors.push(e.message));
  await openPainting(page);
  await paint(page, [[0.1, 0.1], [0.5, 0.3]], 0xc02020);                      // before: in the recording's start
  const before = await recordings(page);

  // the dialog: the session's, with the microphone in place of the group conversation
  await tapRecord(page);
  await expect(page.locator('#collab-record')).toBeVisible();
  await expect(page.locator('#collab-rec-text')).toHaveText('Paletta records your canvas as it happens, so it can be played back later.');
  await expect(page.locator('#collab-rec-audio-text')).toHaveText('Include audio (your microphone)');
  await expect(page.locator('#collab-rec-audio')).not.toBeChecked();
  await page.locator('#collab-rec-audio').check();
  await page.locator('#collab-rec-start').click();

  // the bar: the dot, what is recorded, the mute button; Record becomes Stop
  await expect(page.locator('#collab-session-bar')).toBeVisible();
  await expect(page.locator('#collab-rec-dot')).toBeVisible();
  await expect(page.locator('#collab-canvas-status')).toHaveText('Recording your canvas and your voice');
  await expect(page.locator('#collab-bar-mic')).toBeVisible();
  await expect(page.locator('#toolbar-record')).toHaveClass(/is-recording/);
  await expect(page.locator('#toolbar-record')).toHaveAttribute('title', 'Stop recording');
  await expect(page.locator('#collab-strip')).toBeEmpty();
  expect(await page.evaluate(() => [...app.collabUI._rec.capture.sources.keys()])).toEqual(['local']);

  await paint(page, [[0.2, 0.6], [0.8, 0.7]], 0x2040c0);
  await paint(page, [[0.6, 0.1], [0.7, 0.9]], 0x20a040);
  await page.evaluate(() => app.history.prev());                               // undo the green stroke
  await expect.poll(() => page.evaluate(() => app.collabUI._rec.writer.opCount)).toBe(4);   // the mark, 2 strokes, the undo

  // mute: silence in the mix (the track is off), the bar says so; unmute
  await page.locator('#collab-bar-mic').click();
  await expect(page.locator('#collab-canvas-status')).toHaveText('Recording your canvas · muted');
  await expect(page.locator('#collab-bar-mic')).toHaveAttribute('aria-pressed', 'true');
  expect(await page.evaluate(() => app.collabUI._rec.solo.mic.getAudioTracks()[0].enabled)).toBe(false);
  await page.locator('#collab-bar-mic').click();
  await expect(page.locator('#collab-canvas-status')).toHaveText('Recording your canvas and your voice');
  expect(await page.evaluate(() => app.collabUI._rec.solo.mic.getAudioTracks()[0].enabled)).toBe(true);

  // the gallery, a picture and painting together wait until the recording stops
  await page.evaluate(() => app.gallery.open());
  await expect(page.locator('.toast', { hasText: 'Stop recording to open the gallery.' })).toBeVisible();
  await expect(page.locator('#gallery-files')).toBeHidden();
  const chooserOpened = await page.evaluate(() => {
    const input = document.getElementById('imageTool-file');
    const e = new MouseEvent('click', { cancelable: true });
    input.dispatchEvent(e);
    return !e.defaultPrevented;
  });
  expect(chooserOpened).toBe(false);
  await expect(page.locator('.toast', { hasText: 'Stop recording to add an image.' })).toBeVisible();
  await page.evaluate(() => app.collabUI._startInvite());
  await expect(page.locator('.toast', { hasText: 'Stop recording to paint together.' })).toBeVisible();
  expect(await page.evaluate(() => app.collabUI.isSessionActive || !!app.collabUI._invite)).toBe(false);

  const painted = await hash(page);
  await page.evaluate(() => { window.__mic = app.collabUI._rec.solo.mic; });
  await page.waitForTimeout(1200);                                             // some audio
  await tapRecord(page);                                                       // Stop

  await expect.poll(() => recordings(page), { timeout: 15000 }).toBe(before + 1);
  await expect(page.locator('#collab-session-bar')).toBeHidden();
  await expect(page.locator('#toolbar-record')).not.toHaveClass(/is-recording/);
  expect(await page.evaluate(() => window.__mic.getAudioTracks().every(t => t.readyState === 'ended'))).toBe(true);
  expect(await page.evaluate(() => app.collabUI.isRecording)).toBe(false);

  const saved = await page.evaluate(async () => {
    const { readRecording } = await import('/js/recording/recordingFile.js');
    const newest = (await app.storage.list()).filter(e => e.kind === 'recording')[0];
    const rec = await readRecording((await app.storage.loadRecording(newest))[0]);
    return { audio: !!rec.audio && rec.audio.size > 0, type: rec.header.audioType,
             kinds: rec.ops.map(e => e.op.kind) };
  });
  expect(saved.audio).toBe(true);
  expect(saved.type).toMatch(/^audio\//);
  expect(saved.kinds).toEqual(['mark', 'stroke', 'stroke', 'undo']);

  // Open (from the saved notice) plays it; its pre-roll takes a snapshot after each stroke and undo; at its end
  // (from the last snapshot) the painting is the one recorded
  await page.evaluate(() => { app.gallery.__player().snapshotOptions = { every: 0.1, msPerKB: 0 }; });
  await page.locator('.toast button', { hasText: 'Open' }).click();
  await expect.poll(() => page.evaluate(() => !!(app.gallery.player && app.gallery.player.isOpen)), { timeout: 15000 }).toBe(true);
  await expect.poll(() => page.evaluate(() => app.gallery.player.preroll && app.gallery.player.preroll.done), { timeout: 15000 }).toBe(true);
  expect(await page.evaluate(() => ({ error: app.gallery.player.preroll.error, at: app.gallery.player.engine.segments[0].snapshots.map(s => s.index) })))
    .toEqual({ error: null, at: [2, 3, 4] });
  await page.evaluate(() => app.gallery.player.seek(app.gallery.player.duration));
  await expect.poll(() => hash(page), { timeout: 10000 }).toBe(painted);
  // back a little, past every operation still: from the last snapshot, the same painting
  await page.evaluate(() => app.gallery.player.seek(app.gallery.player.duration - 1));
  await expect.poll(() => page.evaluate(() => app.gallery.player.engine.base), { timeout: 10000 }).toBe(4);
  await expect.poll(() => hash(page), { timeout: 10000 }).toBe(painted);
  expect(errors).toEqual([]);
});

test('a recording alone without audio: no microphone, no mute button; Cancel in the dialog records nothing', async ({ page }) => {
  const errors = [];
  page.on('pageerror', (e) => errors.push(e.message));
  await openPainting(page);
  const before = await recordings(page);

  await tapRecord(page);
  await page.locator('#collab-rec-cancel').click();
  await expect(page.locator('#collab')).toBeHidden();
  expect(await page.evaluate(() => app.collabUI.isRecording)).toBe(false);

  await tapRecord(page);
  await page.locator('#collab-rec-start').click();
  await expect(page.locator('#collab-canvas-status')).toHaveText('Recording your canvas');
  await expect(page.locator('#collab-bar-mic')).toBeHidden();
  expect(await page.evaluate(() => app.collabUI._rec.capture)).toBeNull();
  await paint(page, [[0.3, 0.3], [0.6, 0.6]], 0x803020);
  await tapRecord(page);
  await expect.poll(() => recordings(page), { timeout: 15000 }).toBe(before + 1);
  const audio = await page.evaluate(async () => {
    const { readRecording } = await import('/js/recording/recordingFile.js');
    const newest = (await app.storage.list()).filter(e => e.kind === 'recording')[0];
    return !!(await readRecording((await app.storage.loadRecording(newest))[0])).audio;
  });
  expect(audio).toBe(false);
  expect(errors).toEqual([]);
});

test('Record opens a dialog titled Record beside the Record button, which shows it open; Paint together keeps its own', async ({ page }) => {
  await page.setViewportSize({ width: 1280, height: 1300 });       // room for the panel beside its button
  await openPainting(page);
  const state = () => page.evaluate(() => {
    const top = (id) => Math.round(document.getElementById(id).getBoundingClientRect().top);
    const open = (id) => document.getElementById(id).classList.contains('is-open');
    return { title: document.getElementById('collab-title').textContent, record: open('toolbar-record'), together: open('toolbar-collab'),
             besideRecord: top('collab') === top('toolbar-record'), besideTogether: top('collab') === top('toolbar-collab') };
  });
  await tapRecord(page);
  await expect(page.locator('#collab-record')).toBeVisible();
  expect(await state()).toEqual({ title: 'Record', record: true, together: false, besideRecord: true, besideTogether: false });
  await page.locator('#collab-rec-cancel').click();
  await expect(page.locator('#collab')).toBeHidden();
  expect(await state()).toMatchObject({ record: false, together: false });
  await page.locator('#toolbar-collab').click();
  await expect(page.locator('#collab-idle')).toBeVisible();
  expect(await state()).toEqual({ title: 'Paint together', record: false, together: true, besideRecord: false, besideTogether: true });
});

test('after a recording alone stops, undo goes back through what it recorded, layers included, and on before it; redo returns', async ({ page }) => {
  const errors = [];
  page.on('pageerror', (e) => errors.push(e.message));
  await openPainting(page);
  const snap = () => page.evaluate(async () => {
    const { documentHash } = await import('/js/collab/sync.js');
    const layers = app.device.layers;
    return documentHash(layers.map(l => ({ ...l, opacity: l.canonicalOpacity })), layers.map(l => l.colorBuffer));
  });
  const states = [await snap()];
  await paint(page, [[0.1, 0.1], [0.5, 0.3]], 0xc02020);
  states.push(await snap());
  await tapRecord(page);
  await page.locator('#collab-rec-start').click();
  await expect(page.locator('#collab-canvas-status')).toHaveText('Recording your canvas');
  await paint(page, [[0.2, 0.6], [0.8, 0.7]], 0x2040c0);
  states.push(await snap());
  await page.evaluate(() => app.layerPanel.addLayer());
  await expect.poll(() => page.evaluate(() => app.device.layers.length)).toBe(2);
  states.push(await snap());
  await paint(page, [[0.6, 0.1], [0.7, 0.9]], 0x20a040);
  states.push(await snap());
  await page.evaluate(() => app.layerPanel.setLayerOpacity(1, 0x8000));
  states.push(await snap());
  await tapRecord(page);
  await expect(page.locator('#toolbar-record')).not.toHaveClass(/is-recording/);
  await expect(page.locator('#toolbar-historyPrev')).toHaveCSS('opacity', '1');
  const back = [];
  for (let k = 0; k < states.length - 1; k++) { await page.evaluate(() => app.history.prev()); back.push(await snap()); }
  expect(back).toEqual(states.slice(0, -1).reverse());
  const forward = [];
  for (let k = 0; k < states.length - 1; k++) { await page.evaluate(() => app.history.next()); forward.push(await snap()); }
  expect(forward).toEqual(states.slice(1));
  expect(errors).toEqual([]);
});

test('stopping a recording and opening the gallery at once: the painting is being saved, not offered for saving', async ({ page }) => {
  const errors = [];
  page.on('pageerror', (e) => errors.push(e.message));
  await openPainting(page);
  await tapRecord(page);
  await page.locator('#collab-rec-start').click();
  await expect(page.locator('#collab-canvas-status')).toHaveText('Recording your canvas');
  await paint(page, [[0.3, 0.3], [0.6, 0.6]], 0x803020);
  await paint(page, [[0.2, 0.7], [0.7, 0.2]], 0x208030);
  // a slow store: the painting's last save is still running when the gallery opens
  await page.evaluate(() => {
    const save = app.storage.save.bind(app.storage);
    app.storage.save = async (...args) => { await new Promise(r => setTimeout(r, 1500)); return save(...args); };
  });
  await tapRecord(page);
  await expect.poll(() => page.evaluate(() => app.collabUI.isRecording)).toBe(false);
  await page.evaluate(() => app.gallery.open());
  await expect(page.locator('#gallery-files')).toBeVisible();
  await expect.poll(() => page.evaluate(() => app.device.isCanvasDirty), { timeout: 15000 }).toBe(false);
  await page.waitForTimeout(500);
  await expect(page.getByText('Save Project?')).toBeHidden();
  expect(errors).toEqual([]);
});

// The recordings of a painting are one recording in segments, played from the painting's tile.
const recordingOf = (page) => page.evaluate(async () => {
  const all = await app.storage.list();
  return all.filter(e => e.kind === 'recording').map(r => ({ id: r.id, painting: r.painting, duration: r.duration,
    continues: (r.segments || []).map(s => s.continues) }));
});

async function sittingOn(page, { goOn = true, pts, color }) {
  await tapRecord(page);
  await expect(page.locator('#collab-record')).toBeVisible();
  if (!goOn) await page.locator('#collab-rec-continue').uncheck();
  await page.locator('#collab-rec-start').click();
  await expect(page.locator('#collab-canvas-status')).toHaveText('Recording your canvas');
  await paint(page, pts, color);
  await tapRecord(page);
  await expect.poll(() => page.evaluate(() => app.collabUI.isRecording)).toBe(false);
}

// Opens the stored painting `id` on the canvas, from the gallery.
async function reopen(page, id) {
  await page.evaluate(() => app.gallery.open());
  await expect(page.locator('#gallery-files')).toBeVisible();
  await page.evaluate((id) => { app.gallery.active_project = app.gallery.__projectById(id); app.gallery.userOpen = false; app.gallery.__openProject(); }, id);
  await page.waitForFunction(() => document.getElementById('mainframe').style.display === 'block');
  await page.evaluate(() => { if (!app.toolbar.__visible) app.toolbar.toggle(); });
}

test('a painting recorded in sittings: one recording on its tile, going on seamlessly or after a cut; exported with the painting and imported back', async ({ page }) => {
  test.setTimeout(120000);
  const errors = [];
  page.on('pageerror', (e) => errors.push(e.message));
  await openPainting(page);

  // the first sitting: a new painting has no recording to go on with
  await tapRecord(page);
  await expect(page.locator('#collab-rec-continue-row')).toBeHidden();
  await page.locator('#collab-rec-cancel').click();
  await sittingOn(page, { pts: [[0.1, 0.2], [0.8, 0.3]], color: 0xc02020 });
  await expect.poll(async () => (await recordingOf(page)).length, { timeout: 15000 }).toBe(1);
  const [first] = await recordingOf(page);
  expect(first.painting).toBe(await page.evaluate(() => app.gallery.current && app.gallery.current.id));
  expect(first.painting).toBeTruthy();
  const paintingId = first.painting;

  // the second, right away: it goes on with it, seamlessly
  await tapRecord(page);
  await expect(page.locator('#collab-rec-continue-row')).toBeVisible();
  await expect(page.locator('#collab-rec-continue')).toBeChecked();
  await expect(page.locator('#collab-rec-continue-text')).toContainText('Go on with this painting’s recording (0:0');
  await page.locator('#collab-rec-cancel').click();
  await sittingOn(page, { pts: [[0.2, 0.5], [0.7, 0.6]], color: 0x2040c0 });
  await expect.poll(async () => (await recordingOf(page))[0].continues, { timeout: 15000 }).toEqual([false, true]);

  // the gallery: the painting's tile plays it; the recording has no tile of its own
  await page.evaluate(() => app.gallery.open());
  await expect(page.locator('#gallery-files')).toBeVisible();
  await expect(page.locator('#gallery-files .fileItem.has-recording .fileItem-process')).toHaveCount(1);
  await expect(page.locator('#gallery-files .fileItem.is-recording')).toHaveCount(0);

  // after the app starts again too: the tiles as stored, and the painting opened again still goes on seamlessly
  await page.reload();
  await page.waitForFunction(() => window.app && window.app.started);
  await page.evaluate(() => app.gallery.open());
  await expect(page.locator('#gallery-files .fileItem.has-recording .fileItem-process')).toHaveCount(1);
  await expect(page.locator('#gallery-files .fileItem.is-recording')).toHaveCount(0);
  await reopen(page, paintingId);
  await sittingOn(page, { pts: [[0.3, 0.8], [0.9, 0.7]], color: 0x20a040 });
  await expect.poll(async () => (await recordingOf(page))[0].continues, { timeout: 15000 }).toEqual([false, true, true]);

  // painted without recording, then recorded again: a cut
  await paint(page, [[0.5, 0.1], [0.5, 0.9]], 0x606000);
  await sittingOn(page, { pts: [[0.1, 0.9], [0.9, 0.1]], color: 0x803080 });
  await expect.poll(async () => (await recordingOf(page))[0].continues, { timeout: 15000 }).toEqual([false, true, true, false]);
  expect((await recordingOf(page)).length).toBe(1);
  const painted = await hash(page);

  // the tile's mark plays the four, with the cut marked, and ends on the painting
  await page.evaluate(() => app.gallery.open());
  await expect(page.locator('#gallery-files')).toBeVisible();
  await page.locator('#gallery-files .fileItem-process').click();
  await expect.poll(() => page.evaluate(() => !!(app.gallery.player && app.gallery.player.isOpen)), { timeout: 15000 }).toBe(true);
  await expect(page.locator('#player-bar .player-cut')).toHaveCount(1);
  expect(await page.evaluate(() => app.gallery.player.engine.segments.length)).toBe(4);
  await page.evaluate(() => app.gallery.player.seek(app.gallery.player.duration));
  await expect.poll(() => hash(page), { timeout: 10000 }).toBe(painted);
  await page.locator('#player-close').click();
  await expect(page.locator('#gallery-files')).toBeVisible();

  // exported with its recording, in one file
  await page.evaluate((id) => { app.gallery.__onSelectProject(app.gallery.__projectById(id)); app.gallery.__onTouchHold(); }, paintingId);
  await expect(page.locator('#gallery-play-btn')).toBeVisible();          // its menu: Play, for its recording
  await page.locator('#gallery-export-btn').click();
  await expect(page.locator('#gallery-export-bundle-btn')).toBeVisible();
  const download = page.waitForEvent('download');
  await page.locator('#gallery-export-bundle-btn').click();
  const bundle = await (await download).path();
  expect((await download).suggestedFilename()).toMatch(/\.paletta$/);

  // erasing the painting keeps its recording, on a tile of its own; erased too, nothing is left
  await page.evaluate((id) => { app.gallery.__onSelectProject(app.gallery.__projectById(id)); app.gallery.__delete(); }, paintingId);
  await expect(page.locator('#gallery-files .fileItem.is-recording')).toHaveCount(1);
  expect((await recordingOf(page))[0].painting).toBe(null);
  await page.evaluate((id) => { app.gallery.__onSelectProject(app.gallery.__projectById(id)); app.gallery.__delete(); }, first.id);
  await expect(page.locator('#gallery-files .fileItem.is-recording')).toHaveCount(0);
  expect(await recordingOf(page)).toEqual([]);
  expect(await page.evaluate(async () => (await app.storage.list()).length)).toBe(0);
  expect(await page.evaluate(() => new Promise((resolve) => {                   // the segments' files went with it
    const req = app.storage.tx(['files'], 'readonly').objectStore('files').count();
    req.onsuccess = () => resolve(req.result);
  }))).toBe(0);

  // imported: the painting and its recording, linked again, the sittings and the cut kept
  await page.locator('#gallery-import-file').setInputFiles(bundle);
  await expect(page.locator('#gallery-files .fileItem.has-recording .fileItem-process')).toHaveCount(1);
  const back = await recordingOf(page);
  expect(back.length).toBe(1);
  expect(back[0].continues).toEqual([false, true, true, false]);
  const imported = await page.evaluate(async () => (await app.storage.list()).find(e => e.kind !== 'recording').id);
  expect(back[0].painting).toBe(imported);

  // a new recording of it, not going on: the old one keeps a tile of its own
  await reopen(page, imported);
  await sittingOn(page, { goOn: false, pts: [[0.4, 0.4], [0.6, 0.6]], color: 0x208080 });
  await expect.poll(async () => (await recordingOf(page)).length, { timeout: 15000 }).toBe(2);
  const both = await recordingOf(page);
  expect(both.find(r => r.id === back[0].id).painting).toBe(null);
  expect(both.find(r => r.id !== back[0].id)).toMatchObject({ painting: imported, continues: [false] });
  await page.evaluate(() => app.gallery.open());
  await expect(page.locator('#gallery-files .fileItem.is-recording')).toHaveCount(1);
  await expect(page.locator('#gallery-files .fileItem.has-recording')).toHaveCount(1);
  expect(errors).toEqual([]);
});

// A sitting is stored a while after Stop (its file made, the painting saved): its painting's tile, playing the
// recording, waits for it. Opened at once, the player put another picture on the canvas and nulled the
// painting shown: the sitting was stored on its own, its picture the player's, while playback ran beside the save.
test('the painting\'s tile played while its new sitting is still being stored: it waits, then plays both sittings', async ({ page }) => {
  const errors = [];
  page.on('pageerror', (e) => errors.push(e.message));
  await openPainting(page);
  await sittingOn(page, { pts: [[0.1, 0.2], [0.8, 0.3]], color: 0xc02020 });
  await expect.poll(async () => (await recordingOf(page)).length, { timeout: 15000 }).toBe(1);
  const [first] = await recordingOf(page);

  // the second sitting, stored slowly; the gallery opens and the tile is tapped (twice) while it is stored
  await page.evaluate(() => {
    const add = app.storage.addSegment.bind(app.storage);
    window.__stored = 0;
    app.storage.addSegment = async (...args) => {
      await new Promise(r => setTimeout(r, 1500));
      const r = await add(...args);
      window.__stored++;
      return r;
    };
    const open = app.gallery.__player().open.bind(app.gallery.__player());
    window.__opens = [];
    app.gallery.__player().open = (...args) => { window.__opens.push(window.__stored); return open(...args); };
  });
  await tapRecord(page);
  await page.locator('#collab-rec-start').click();
  await expect(page.locator('#collab-canvas-status')).toHaveText('Recording your canvas');
  await paint(page, [[0.2, 0.5], [0.7, 0.6]], 0x2040c0);
  const painted = await hash(page);
  await tapRecord(page);
  await expect.poll(() => page.evaluate(() => app.collabUI.isRecording)).toBe(false);
  await page.evaluate(() => app.gallery.open());
  await expect(page.locator('#gallery-files')).toBeVisible();
  await page.locator('#gallery-files .fileItem-process').click();
  await expect(page.locator('.toast', { hasText: 'Saving…' })).toBeVisible();
  expect(await page.evaluate(() => window.__opens)).toEqual([]);
  await page.locator('#gallery-files .fileItem-process').click();

  // opened once, after the sitting was stored: one recording, the painting's, going on seamlessly
  await expect.poll(() => page.evaluate(() => !!(app.gallery.player && app.gallery.player.isOpen)), { timeout: 15000 }).toBe(true);
  expect(await page.evaluate(() => window.__opens)).toEqual([1]);
  expect(await recordingOf(page)).toEqual([expect.objectContaining({ id: first.id, painting: first.painting, continues: [false, true] })]);
  expect(await page.evaluate(() => app.gallery.player.engine.segments.length)).toBe(2);
  await page.evaluate(() => app.gallery.player.seek(app.gallery.player.duration));
  await expect.poll(() => hash(page), { timeout: 10000 }).toBe(painted);
  await expect(page.locator('.toast', { hasText: 'Saving…' })).toBeHidden();
  expect(errors).toEqual([]);
});
