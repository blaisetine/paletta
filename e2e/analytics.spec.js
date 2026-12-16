// Usage counts: GoatCounter's script (served with the app) counts the page view and the app's events at
// paletta.goatcounter.com, which the page's Content-Security-Policy lets through; events carry a fixed name and title only.
// A local server is never counted; here it is allowed (as on the site) and the requests are caught.
import { test, expect } from '@playwright/test';

const COUNT = 'https://paletta.goatcounter.com/count';

async function catchCounts(page) {
  const hits = [];
  await page.route(COUNT + '*', (route) => {
    const q = new URL(route.request().url()).searchParams;
    hits.push({ p: q.get('p'), t: q.get('t'), e: q.get('e') === 'true', all: route.request().url() });
    return route.fulfill({ status: 200, body: '' });
  });
  return hits;
}

test('the page view and an event are counted, through the security policy, with only its own fields', async ({ page }) => {
  const problems = [];
  page.on('pageerror', (e) => problems.push(e.message));
  page.on('console', (m) => { if (m.type() === 'error' || /goatcounter|Content Security Policy/i.test(m.text())) problems.push(m.text()); });
  await page.addInitScript(() => { window.goatcounter = { allow_local: true }; });
  const hits = await catchCounts(page);
  await page.goto('index.html');
  await page.waitForFunction(() => window.app && window.app.started);
  await expect.poll(() => hits.filter(h => !h.e).length).toBe(1);
  expect(hits[0].p).toMatch(/\/index\.html$/);

  await page.evaluate(() => { app.gallery.open(); app.gallery.__newProject(); });
  await page.waitForFunction(() => document.getElementById('mainframe').style.display === 'block');
  await expect.poll(() => hits.filter(h => h.e).map(h => [h.p, h.t])).toEqual([['painting-new', 'New painting']]);
  // only GoatCounter's own fields: the path or event name, its title, the referrer, the screen width, the bot mark
  for (const h of hits) expect([...new URL(h.all).searchParams.keys()].filter(k => !['p', 't', 'r', 'e', 's', 'b', 'q', 'rnd'].includes(k))).toEqual([]);
  expect(problems).toEqual([]);
});

test('a local server is not counted', async ({ page }) => {
  const hits = await catchCounts(page);
  await page.goto('index.html');
  await page.waitForFunction(() => window.app && window.app.started && window.goatcounter && window.goatcounter.count);
  await page.evaluate(() => { app.gallery.open(); app.gallery.__newProject(); });
  await page.waitForFunction(() => document.getElementById('mainframe').style.display === 'block');
  await page.waitForTimeout(500);
  expect(hits).toEqual([]);
});
