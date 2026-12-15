// End-to-end storage checks: the IndexedDB store, the save flow and painting files. Runs in Chromium with
// real IndexedDB.
import { test, expect } from '@playwright/test';

// a page script: the layers' state and checksum
const HELPERS = `
window.layerState = (layers) => layers.map((l) => ({ visible: l.visible, locked: l.locked, opacity: l.opacity, blendMode: l.blendMode,
  sum: l.colorBuffer.reduce((s, v, i) => (s + v * (i % 97 + 1)) % 1e9, 0) }));
`;

async function boot(page) {
  await page.goto('index.html');
  await page.waitForFunction(() => window.app && window.app.started);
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

  test('an import of a file of another version, or a damaged one, is refused with a clear error', async ({ page }) => {
    await boot(page);
    await page.evaluate(() => app.gallery.open());
    const refused = async (name, bytes, message) => {
      await page.locator('#gallery-import-file').setInputFiles({ name, mimeType: 'application/octet-stream', buffer: Buffer.from(bytes) });
      await expect(page.locator('.toast-error', { hasText: message })).toBeVisible();
      await page.evaluate(() => document.querySelectorAll('.toast').forEach((t) => t.remove()));
    };
    const otherVersion = /made by another version of Paletta/;
    await refused('old.paletta', 'PLTA\x01\x00\x00\x00garbage', /This file is not a Paletta painting, or it was made by another version/);
    await refused('older.paletta', '\x00\x00\x00\x00\x01\x00\x00\x00garbage', /not a Paletta painting/);
    await refused('old.paletta-rec', 'PREC\x03\x00garbage', /This file is not a Paletta recording, or it was made by another version/);
    await refused('next.paletta', 'PLTP\x02garbage', /^This painting was made by another version of Paletta\.$/);
    await refused('next.paletta-rec', 'PLTR\x02garbage', /^This recording was made by another version of Paletta\.$/);
    await refused('next-bundle.paletta', 'PLTB\x02garbage', otherVersion);
    await refused('broken.paletta', 'PLTP\x01\x05\x00\x00\x00garbage', /The painting is damaged/);
    expect(await tiles(page)).toBe(0);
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
