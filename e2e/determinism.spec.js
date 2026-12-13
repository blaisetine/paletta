// Two painters sharing a canvas replay each other's strokes, so every browser engine must render a
// stroke to the same bytes: the stroke goldens rendered in this browser equal the fixture recorded in
// Node. Runs in Chromium and in WebKit (the engine of Safari on iPad).
import { test, expect } from '@playwright/test';
import fs from 'node:fs';

const golden = JSON.parse(fs.readFileSync(new URL('../tests/fixtures/strokeGolden.json', import.meta.url), 'utf8'));

test('stroke goldens render byte for byte as in Node', async ({ page }) => {
  test.setTimeout(120000);
  await page.goto('/tests/browser/harness.html');
  const hashes = await page.evaluate(async () => {
    const { makeDeviceOn } = await import('/tests/makeDevice.js');
    const { CASES, runCase } = await import('/tests/strokeBattery.js');
    const make = (dpr, W, H) => makeDeviceOn(document.createElement('canvas'), dpr, W, H);
    const out = {};
    for (const c of CASES) out[c.key] = runCase(make, c);
    return out;
  });
  expect(Object.keys(hashes).sort()).toEqual(Object.keys(golden).sort());
  for (const key of Object.keys(golden)) {
    const first = hashes[key].findIndex((h, i) => h !== golden[key][i]);
    expect(first, `${key}: first differing stroke`).toBe(-1);
  }
});
