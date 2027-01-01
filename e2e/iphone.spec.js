// An iPhone 15 Pro, in Safari (its window under the address bar) and installed on the Home Screen (the
// whole screen), upright and on its side: every panel opens on screen with its close button, every
// control in it can be reached and tapped, Help shows all its tabs at once, the brush and pencil values
// fit without scrolling, the new-painting bar is short, and every toolbar button can be reached.
import { test, expect, devices } from '@playwright/test';

const PHONE = devices['iPhone 15 Pro'], SIDE = devices['iPhone 15 Pro landscape'];
const SIZES = [
  ['Safari upright', PHONE.viewport],
  ['Home Screen upright', PHONE.screen],
  ['Safari on its side', SIDE.viewport],
  ['Home Screen on its side', { width: PHONE.screen.height, height: PHONE.screen.width }],
];

async function open(page, { painting = true } = {}) {
  await page.addInitScript(`window.__reach = ${IN_REACH};`);
  await page.goto('index.html');
  await page.waitForFunction(() => window.app && window.app.started);
  if (painting) await page.evaluate(() => { app.gallery.open(); app.gallery.__newProject(); });
  // a notice (storage, first use) may lie over the panels: what is checked is the panels' own layout
  await page.addStyleTag({ content: '#toasts { display: none !important; }' });
}

function collectErrors(page) {
  const errors = [];
  page.on('pageerror', (e) => errors.push('pageerror: ' + e.message));
  page.on('console', (m) => { if (m.type() === 'error') errors.push('console: ' + m.text()); });
  return errors;
}

// In the page (window.__reach): why `el` cannot be tapped where it is, or null when it can (its box on screen, and its
// centre hits it rather than something over it).
const IN_REACH = `(el) => {
  const r = el.getBoundingClientRect();
  if (r.width < 1 || r.height < 1) return 'no size';
  if (r.left < -0.5 || r.top < -0.5 || r.right > innerWidth + 0.5 || r.bottom > innerHeight + 0.5) {
    return 'off screen ' + JSON.stringify([r.left, r.top, r.right, r.bottom].map(Math.round));
  }
  const hit = document.elementFromPoint(r.left + r.width / 2, r.top + r.height / 2);
  const label = el.closest('label');
  return (hit && (el.contains(hit) || hit.contains(el) || (label && label.contains(hit)))) ? null
       : 'covered by ' + (hit ? hit.id || hit.className || hit.tagName : 'nothing');
}`;

const PANELS = {
  layers:      'app.panels.open(app.layerPanel)',
  colours:     'app.panels.open(app.colorPicker)',
  settings:    'app.panels.open(app.settings)',
  reference:   'app.panels.open(app.reference)',
  brush:       'app.toolPopover.open(0)',
  pencil:      'app.toolPopover.open(1)',
  eraser:      'app.toolPopover.open(2)',
  help:        "app.info.open('start')",
  together:    'app.collabUI.open()',
};

for (const [name, viewport] of SIZES) {
  test.describe(`iPhone 15 Pro, ${name} (${viewport.width}x${viewport.height})`, () => {
    test.use({ viewport, deviceScaleFactor: PHONE.deviceScaleFactor, isMobile: true, hasTouch: true, userAgent: PHONE.userAgent });

    test('every panel opens on screen, and every control in it can be reached and tapped', async ({ page }) => {
      const errors = collectErrors(page);
      await open(page);
      const bad = [];
      for (const [panel, opener] of Object.entries(PANELS)) {
        await page.evaluate(opener);
        bad.push(...await page.evaluate(() => {
          const reach = window.__reach;
          const el = [...document.querySelectorAll('.panel')].find((p) => p.style.display !== 'none' && p.offsetParent !== null);
          if (!el) return ['no panel'];
          const out = [];
          const why = reach(el.querySelector('.panel-close'));
          if (why) out.push('close: ' + why);
          // a control scrolled out of a panel's body is still in reach once scrolled to
          for (const c of el.querySelectorAll('button, input:not([type=file]), select, [role=tab]')) {
            if (c.closest('[hidden]') || c.getClientRects().length === 0 || getComputedStyle(c).visibility === 'hidden') continue;
            c.scrollIntoView({ block: 'nearest', inline: 'nearest' });
            const w = reach(c);
            if (w) out.push((c.id || c.getAttribute('aria-label') || c.textContent.trim()) + ': ' + w);
          }
          el.querySelector('.panel-close').click();
          return out;
        }).then((list) => list.map((m) => panel + ' ' + m)));
      }
      expect(bad).toEqual([]);
      expect(errors).toEqual([]);
    });

    test('Help shows every tab at once, without scrolling them; each opens its page', async ({ page }) => {
      await open(page);
      await page.evaluate(() => app.info.open('start'));
      const tabs = await page.locator('#help-tabs [role=tab]').all();
      expect(tabs.length).toBe(9);
      const out = await page.evaluate(() => {
        const reach = window.__reach;
        const row = document.getElementById('help-tabs');
        return { scroll: row.scrollWidth - row.clientWidth,
                 bad: [...row.querySelectorAll('[role=tab]')].map((t) => reach(t) && t.textContent + ': ' + reach(t)).filter(Boolean) };
      });
      expect(out).toEqual({ scroll: 0, bad: [] });
      for (const tab of tabs) {
        await tab.tap();
        await expect(page.locator('#' + await tab.getAttribute('aria-controls'))).toBeVisible();
      }
    });

    test('the brush and pencil values fit on screen without scrolling', async ({ page }) => {
      await open(page);
      for (const tool of [0, 1]) {
        const out = await page.evaluate((tool) => {
          const reach = window.__reach;
          app.toolPopover.open(tool);
          const body = app.toolPopover.body;
          const controls = [...app.toolPopover.panel.querySelectorAll('input, button')]
            .filter((c) => !c.closest('[hidden]') && c.getClientRects().length);
          const bad = controls.map((c) => reach(c) && (c.id || c.textContent) + ': ' + reach(c)).filter(Boolean);
          return { scroll: body.scrollHeight - body.clientHeight, controls: controls.length, bad };
        }, tool);
        expect(out.scroll, 'tool ' + tool).toBeLessThanOrEqual(1);
        expect(out.bad, 'tool ' + tool).toEqual([]);
        // the preset chips, the close button and Reset, and a slider and a number per value; the brush's Auto clean
        expect(out.controls, 'tool ' + tool).toBe(tool === 0 ? 1 + 6 + 1 + 6 * 2 + 1 : 1 + 5 + 1 + 5 * 2);
      }
    });

    test('the new-painting bar: icon buttons in reach, at most two rows; a shape sets the size', async ({ page }) => {
      const errors = collectErrors(page);
      await open(page, { painting: false });
      await page.evaluate(() => app.gallery.open());
      await page.locator('#gallery-files-newProject .img').tap();
      const form = page.locator('#gallery-new');
      await expect(form).toBeVisible();
      const ids = ['gallery-width', 'gallery-height', 'gallery-size-screen', 'gallery-size-portrait', 'gallery-size-landscape',
                   'gallery-color', 'gallery-import-btn', 'gallery-create-btn'];
      // the paintings slide down to uncover it
      await expect.poll(() => page.evaluate((ids) => {
        const reach = window.__reach;
        return ids.map((id) => reach(document.getElementById(id)) && id + ': ' + reach(document.getElementById(id))).filter(Boolean);
      }, ids)).toEqual([]);
      for (const id of ids.slice(2)) {
        const box = await page.locator('#' + id).boundingBox();
        expect(box.height, id).toBeGreaterThanOrEqual(44);
        expect(box.width, id).toBeGreaterThanOrEqual(44);
      }
      // no words on the buttons: icons with names for screen readers
      for (const id of ['gallery-size-screen', 'gallery-size-portrait', 'gallery-size-landscape', 'gallery-import-btn', 'gallery-create-btn']) {
        await expect(page.locator('#' + id)).toHaveText('');
        await expect(page.locator('#' + id)).toHaveAttribute('aria-label', /\w/);
      }
      const rows = await page.evaluate(() =>
        new Set([...document.getElementById('gallery-new').children].map((c) => Math.round(c.getBoundingClientRect().top))).size);
      expect(rows).toBeLessThanOrEqual(2);
      await page.locator('#gallery-size-portrait').tap();
      await expect(page.locator('#gallery-size-portrait')).toHaveAttribute('aria-pressed', 'true');
      await expect(page.locator('#gallery-size-screen')).toHaveAttribute('aria-pressed', 'false');
      const [w, h] = [+(await form.getByLabel('Width').inputValue()), +(await form.getByLabel('Height').inputValue())];
      expect(h).toBeGreaterThan(w);
      // no close button: "+" again closes it, and a third tap opens it again
      await expect(page.locator('#gallery-new .panel-close')).toHaveCount(0);
      await page.locator('#gallery-files-newProject .img').tap();
      await expect(form).toBeHidden();
      await page.locator('#gallery-files-newProject .img').tap();
      await expect(form).toBeVisible();
      await page.locator('#gallery-create-btn').tap();
      await expect(page.locator('#mainframe')).toBeVisible();
      expect(await page.evaluate(() => [app.device.canvasWidth, app.device.canvasHeight])).toEqual([w, h]);
      expect(errors).toEqual([]);
    });

    test('every toolbar button can be scrolled to and tapped', async ({ page }) => {
      await open(page);
      const bad = await page.evaluate(() => {
        const reach = window.__reach;
        const s = app.toolbar.pageSlider;
        return s.items.map((el, i) => { s.scrollIntoView(i); return reach(el) && el.id + ': ' + reach(el); }).filter(Boolean);
      });
      expect(bad).toEqual([]);
    });
  });
}
