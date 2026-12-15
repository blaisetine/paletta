// Recorded paintings as tests: each recording in e2e/fixtures/recordings is played back through the app
// as its painter's input (js/recording/inputReplay.js), on a fresh page with the recorded window, and must
// paint the picture recorded at its end (header.finalHash). A change to the brush, the layers, the view or
// the toolbar that alters what the same hand would paint fails here.
//
// Long (a painting is minutes of input): run with npm run test:replay.
import fs from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { test, expect } from '@playwright/test';

const DIR = path.join(path.dirname(fileURLToPath(import.meta.url)), 'fixtures', 'recordings');
const files = fs.existsSync(DIR) ? fs.readdirSync(DIR).filter(f => f.endsWith('.paletta-rec')).sort() : [];

// The sitting's header (the file's second section; a fixture is one sitting), read here: the window the replay needs.
function headerOf(file) {
  const bytes = fs.readFileSync(file);
  const sitting = 5 + 8 + bytes.readUInt32LE(5);
  return JSON.parse(bytes.subarray(sitting + 4, sitting + 4 + bytes.readUInt32LE(sitting)).toString('utf8'));
}

for (const name of files) {
  test(`${name}: the recorded input paints the recorded picture`, async ({ browser }) => {
    const header = headerOf(path.join(DIR, name));
    expect(header.solo, 'a recording made alone (in a session, others paint too)').toBe(true);
    expect(Number.isSafeInteger(header.finalHash), 'the picture at its end').toBe(true);
    const { w, h, dpr } = header.viewport;
    const context = await browser.newContext({ viewport: { width: w, height: h }, deviceScaleFactor: dpr });
    const page = await context.newPage();
    const errors = [];
    page.on('pageerror', (e) => errors.push(e.message));
    await page.goto('index.html');
    await page.waitForFunction(() => window.app && window.app.started);
    await page.evaluate(() => { app.gallery.open(); app.gallery.__newProject(); });
    await page.waitForFunction(() => document.getElementById('mainframe').style.display === 'block');
    const out = await page.evaluate(async (url) => {
      const { readRecording } = await import('/js/recording/recordingFile.js');
      const { replayInput } = await import('/js/recording/inputReplay.js');
      const { pictureHash } = await import('/js/collab/canvas.js');
      const rec = await readRecording(await (await fetch(url)).blob());
      const counts = await replayInput(app, rec);
      return { hash: pictureHash(app.device), finalHash: rec.header.finalHash, layers: app.device.layers.length, counts };
    }, '/e2e/fixtures/recordings/' + encodeURIComponent(name));
    expect(out.counts.pointers).toBeGreaterThan(0);
    expect(out.hash, `${name}: ${JSON.stringify(out.counts)}, ${out.layers} layers`).toBe(out.finalHash);
    expect(errors).toEqual([]);
    await context.close();
  });
}
