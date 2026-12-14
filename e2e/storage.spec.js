// End-to-end storage checks (Phase 2.2): one IndexedDB store, migration from the old stores, the
// save flow and project files. Runs in Chromium with real IndexedDB and FileSystem APIs.
import { test, expect } from '@playwright/test';
import fs from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';

const ROOT = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..');
// page scripts: the encoder the old app shipped, deterministic layers and the layer checksum
const HELPERS = fs.readFileSync(path.join(ROOT, 'tests/fixtures/projectV0.js'), 'utf8').replace(/^export /m, 'window.encodeProjectV0 = ') + `
window.makeLayers = (w, h, n, seed) => Array.from({ length: n }, (_, l) => {
  const px = new Uint32Array(w * h);
  let s = seed + l * 7919;
  for (let i = 0; i < px.length; i++) {
    s = (s * 1103515245 + 12345) & 0x7fffffff;
    const a = (i + l * 13) % 7 ? 255 : (s >> 8) & 255;
    px[i] = ((a << 24) | (((s >> 3) % (a + 1)) << 16) | (((s >> 11) % (a + 1)) << 8) | ((s >> 19) % (a + 1))) >>> 0;
  }
  return { visible: l !== 1, locked: l === 2, opacity: 0x10000 - l * 1000, blendMode: l % 3, colorBuffer: px };
});
window.layerState = (layers) => layers.map((l) => ({ visible: l.visible, locked: l.locked, opacity: l.opacity, blendMode: l.blendMode,
  sum: l.colorBuffer.reduce((s, v, i) => (s + v * (i % 97 + 1)) % 1e9, 0) }));
window.PNG4 = () => new Blob([new Uint8Array([0x89, 0x50, 0x4e, 0x47])], { type: 'image/png' });
`;

async function boot(page) {
  await page.goto('index.html');
  await page.waitForFunction(() => window.app && window.app.started);
  await page.evaluate(HELPERS);
}

async function blank(page) {
  await page.goto('e2e/blank.html');
  await page.evaluate(HELPERS);
}

const state = (page) => page.evaluate(() => window.layerState(app.layerPanel.layers));
const tiles = (page) => page.evaluate(() => document.querySelectorAll('#gallery-files .fileItem').length - 1);

// paints two layers with real mouse strokes
async function paint(page) {
  await page.evaluate(() => { app.gallery.open(); app.gallery.__newProject(); });
  const box = await page.locator('#canvas').boundingBox();
  const line = async (x0, y0, dx, dy) => {
    await page.mouse.move(box.x + x0, box.y + y0); await page.mouse.down();
    for (let i = 1; i <= 15; i++) await page.mouse.move(box.x + x0 + i * dx, box.y + y0 + i * dy);
    await page.mouse.up();
  };
  await line(240, 240, 9, 4);                                   // clear of the start button
  await page.evaluate(() => app.layerPanel.addLayer(true));
  await line(260, 360, 8, -5);
  await page.evaluate(() => app.layerPanel.toggleLayerVisible(0));
  const s = await state(page);
  expect(s.map((l) => l.sum > 0)).toEqual([true, true]);      // both layers really hold paint
  return s;
}

async function saveAs(page, name) {
  await page.evaluate(() => app.gallery.open());
  await expect(page.locator('#save')).toBeVisible();
  await page.locator('#save-name').fill(name);
  await page.locator('#save-yes-btn').click();
  await expect(page.locator('#save')).toBeHidden();
}

async function openTile(page, nth) {
  await page.locator('#gallery-files .fileItem .img').nth(nth).click();
  await page.waitForFunction(() => document.getElementById('mainframe').style.display === 'block');
}

// a version 1 database as the old app left it: store "Projects", numeric keys, v0 blobs
async function seedOldIndexedDB(page, entries) {
  return page.evaluate((entries) => new Promise((resolve, reject) => {
    const r = indexedDB.open('Paletta', 1);
    r.onupgradeneeded = () => r.result.createObjectStore('Projects');
    r.onerror = () => reject(r.error);
    r.onsuccess = () => {
      const db = r.result, tx = db.transaction(['Projects'], 'readwrite'), expected = {};
      for (const [key, name, seed] of entries) {
        const layers = window.makeLayers(40, 30, 3, seed);
        tx.objectStore('Projects').put(window.encodeProjectV0({ name, width: 40, height: 30, bgColor: 0xffffffff, layers }, window.PNG4()), key);
        expected[name] = window.layerState(layers);
      }
      tx.oncomplete = () => { db.close(); resolve(expected); };
    };
  }), entries);
}

test.describe('storage', () => {
  test('a save is the painting at the moment it was asked for, though painting goes on while it encodes', async ({ page }) => {
    await boot(page);
    await paint(page);
    const r = await page.evaluate(async () => {
      const { decodeProject } = await import('/js/projectFile.js');
      const sums = (layers) => layers.map((l) => (l.colorBuffer || l.pixels).reduce((s, v, i) => (s + v * (i % 97 + 1)) % 1e9, 0));
      const asked = sums(app.device.layers);
      const saving = app.device.createStorageData('moment');
      for (const l of app.device.layers) l.colorBuffer.fill(0xff0000ff);       // painting on, before the encode ends
      const saved = await decodeProject(await saving);
      return { asked, saved: sums(saved.layers), now: sums(app.device.layers) };
    });
    expect(r.saved).toEqual(r.asked);
    expect(r.now).not.toEqual(r.asked);
  });

  test('save, reload, open: layers and their properties come back bit-exact', async ({ page }) => {
    await boot(page);
    const painted = await paint(page);
    await saveAs(page, 'round trip');
    expect(await tiles(page)).toBe(1);
    await expect(page.locator('#gallery-files .fileItem p').nth(0)).toContainText('round trip');
    expect(await page.evaluate(() => app.device.isCanvasDirty)).toBe(false);

    await boot(page);
    expect(await tiles(page)).toBe(1);
    await openTile(page, 1);
    expect(await state(page)).toEqual(painted);
    // saving the opened painting again overwrites it
    await page.evaluate(() => app.layerPanel.toggleLayerVisible(0));
    await saveAs(page, 'round trip 2');
    expect(await tiles(page)).toBe(1);
    expect((await page.evaluate(() => app.storage.list())).map((r) => r.name)).toEqual(['round trip 2']);
  });

  test('the old IndexedDB store is migrated, bit-exact, ids and times kept, and left in place', async ({ page }) => {
    await blank(page);
    const expected = await seedOldIndexedDB(page, [[1476000000000, 'older', 11], [1476100000000, 'newer', 22]]);
    await boot(page);
    const records = await page.evaluate(() => app.storage.list());
    expect(records.map((r) => [r.id, r.name, r.modified, r.source])).toEqual([
      [1476100000000, 'newer', 1476100000000, 'idb:1476100000000'],
      [1476000000000, 'older', 1476000000000, 'idb:1476000000000']]);
    await openTile(page, 2);
    expect(await state(page)).toEqual(expected.older);
    // the old records are still there, and a second start imports nothing
    expect(await page.evaluate(() => new Promise((resolve) => {
      const tx = app.storage.db.transaction(['Projects'], 'readonly');
      tx.objectStore('Projects').count().onsuccess = (e) => resolve(e.target.result);
    }))).toBe(2);
    await boot(page);
    expect(await tiles(page)).toBe(2);
  });

  test('the Chromium FileSystem (TEMPORARY) is migrated past the 100-entry batch, without duplicates on retry', async ({ page }) => {
    await blank(page);
    const N = 105;
    const expected = await page.evaluate((N) => new Promise((resolve, reject) => {
      window.webkitRequestFileSystem(0, 0, (fs) => {
        let left = N + 1, expected = null;
        const write = (name, blob) => fs.root.getFile(name, { create: true }, (entry) => entry.createWriter((w) => {
          w.onwriteend = () => { if (--left === 0) resolve(expected); };
          w.onerror = reject;
          w.write(blob);
        }, reject), reject);
        for (let i = 0; i < N; i++) {
          const layers = window.makeLayers(8, 8, 1, i);
          if (i === 7) expected = window.layerState(layers);
          write(String(1476000000000 + i * 1000), window.encodeProjectV0({ name: 'fs ' + i, width: 8, height: 8, bgColor: 0xffffffff, layers }, window.PNG4()));
        }
        write('not-a-number', window.encodeProjectV0({ name: 'odd name', width: 8, height: 8, bgColor: 0xffffffff, layers: window.makeLayers(8, 8, 1, 99) }, window.PNG4()));
      }, reject);
    }), N);
    await boot(page);
    expect(await tiles(page)).toBe(N + 1);
    const records = await page.evaluate(() => app.storage.list());
    const seven = records.find((r) => r.name === 'fs 7');
    expect([seven.id, seven.modified, seven.source]).toEqual([1476000007000, 1476000007000, 'fs:0:1476000007000']);
    expect(records.find((r) => r.name === 'odd name').source).toBe('fs:0:not-a-number');
    await openTile(page, 1 + records.indexOf(seven));
    expect(await state(page)).toEqual(expected);
    // a retry (the done flag lost, as after a failure) copies nothing twice
    await page.evaluate(() => app.storage.setSetting('migrated.fs', false));
    await boot(page);
    expect(await tiles(page)).toBe(N + 1);
  });

  test('a painting stored by the old app (v0) opens bit-exact, and a corrupt import is refused', async ({ page }) => {
    await boot(page);
    const expected = await page.evaluate(async () => {
      const layers = window.makeLayers(50, 20, 2, 5);
      await app.storage.save(null, window.encodeProjectV0({ name: 'legacy', width: 50, height: 20, bgColor: 0xffffffff, layers }, window.PNG4()));
      return window.layerState(layers);
    });
    await boot(page);
    await openTile(page, 1);
    expect(await state(page)).toEqual(expected);

    await page.evaluate(() => app.gallery.open());
    await page.locator('#gallery-import-file').setInputFiles({ name: 'broken.paletta', mimeType: 'application/octet-stream', buffer: Buffer.from('PLTA\x01\x00\x00\x00garbage') });
    await expect(page.locator('.toast-error')).toBeVisible();
    expect(await tiles(page)).toBe(1);
  });

  test('download project, then import it: a second, identical painting', async ({ page }) => {
    await boot(page);
    const painted = await paint(page);
    await saveAs(page, 'exported');
    await page.evaluate(() => { app.gallery.__onSelectProject(app.gallery.files.children[1].querySelector('.img').__project); });
    const download = page.waitForEvent('download');
    await page.evaluate(() => app.gallery.__downloadProject());
    const file = await (await download).path();
    expect((await download).suggestedFilename()).toBe('exported.paletta');
    await page.locator('#gallery-import-file').setInputFiles(file);
    await page.waitForFunction(() => document.querySelectorAll('#gallery-files .fileItem').length === 3);
    await openTile(page, 1);                          // the import is listed first
    expect(await state(page)).toEqual(painted);
  });

  test('a failed save keeps the dialog, says why, and keeps the work unsaved', async ({ page }) => {
    await boot(page);
    await paint(page);
    await page.evaluate(() => { app.storage.save = () => Promise.reject(new DOMException('full', 'QuotaExceededError')); app.gallery.open(); });
    await page.locator('#save-yes-btn').click();
    await expect(page.locator('.toast-error')).toContainText('not enough storage');
    await expect(page.locator('#save')).toBeVisible();
    expect(await page.evaluate(() => app.device.isCanvasDirty)).toBe(true);
  });

  test('unsaved work: any edit marks it, × keeps it, No drops it, and opening asks first', async ({ page }) => {
    await boot(page);
    await paint(page);
    await saveAs(page, 'kept');
    await page.evaluate(() => app.gallery.__newProject());
    await page.evaluate(() => app.layerPanel.addLayer(true));            // a layer operation alone
    await page.evaluate(() => app.gallery.open());
    await expect(page.locator('#save')).toBeVisible();
    await page.locator('#save-close').click();                          // ×
    expect(await page.evaluate(() => app.device.isCanvasDirty)).toBe(true);
    await page.locator('#gallery-files .fileItem .img').nth(1).click();  // open another: asks first
    await expect(page.locator('#save')).toBeVisible();
    expect(await page.evaluate(() => app.layerPanel.layers.length)).toBe(2);   // nothing replaced yet
    await page.locator('#save-no-btn').click();                         // No: drop it and open
    await page.waitForFunction(() => document.getElementById('mainframe').style.display === 'block');
    expect(await page.evaluate(() => [app.device.isCanvasDirty, app.gallery.current.name])).toEqual([false, 'kept']);
    // undo is an edit too
    await page.evaluate(() => { app.layerPanel.addLayer(true); app.device.isCanvasDirty = false; app.history.prev(); });
    expect(await page.evaluate(() => app.device.isCanvasDirty)).toBe(true);
  });

  test('an old tab holding the database open delays the upgrade with a notice, not a hang', async ({ page, context }) => {
    await blank(page);
    await page.evaluate(() => new Promise((resolve) => {
      const r = indexedDB.open('Paletta', 1);
      r.onupgradeneeded = () => r.result.createObjectStore('Projects');
      r.onsuccess = () => { window.oldDb = r.result; resolve(); };      // held open, no versionchange handler
    }));
    const second = await context.newPage();
    await second.goto('index.html');
    await expect(second.locator('.toast')).toContainText('Close other Paletta tabs');
    expect(await second.evaluate(() => window.app.started)).toBe(false);
    await page.evaluate(() => window.oldDb.close());
    await second.waitForFunction(() => window.app.started);
    await expect(second.locator('.toast', { hasText: 'Close other Paletta tabs' })).toHaveCount(0);
  });

  test('a painting holds at most 64 layers', async ({ page }) => {
    await boot(page);
    const r = await page.evaluate(() => {
      app.gallery.__newProject();
      for (let i = 0; i < 70; i++) app.layerPanel.addLayer(true);
      return app.layerPanel.layers.length;
    });
    expect(r).toBe(64);
    await expect(page.locator('.toast-error').first()).toContainText('at most 64 layers');
  });
});
