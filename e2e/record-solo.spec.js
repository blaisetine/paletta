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
  await expect.poll(() => page.evaluate(() => app.collabUI._rec.ops.some(e => e.op.kind === 'undo'))).toBe(true);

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
    const rec = await readRecording(await app.storage.load(newest.id));
    return { audio: !!rec.audio && rec.audio.size > 0, type: rec.header.audioType,
             kinds: rec.ops.map(e => e.op.kind) };
  });
  expect(saved.audio).toBe(true);
  expect(saved.type).toMatch(/^audio\//);
  expect(saved.kinds).toEqual(['mark', 'stroke', 'stroke', 'undo']);

  // Open (from the saved notice) plays it; at its end the painting is the one recorded
  await page.locator('.toast button', { hasText: 'Open' }).click();
  await expect.poll(() => page.evaluate(() => !!(app.gallery.player && app.gallery.player.isOpen)), { timeout: 15000 }).toBe(true);
  await page.evaluate(() => app.gallery.player.seek(app.gallery.player.duration));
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
    return !!(await readRecording(await app.storage.load(newest.id))).audio;
  });
  expect(audio).toBe(false);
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
