// End-to-end checks for the Help panel (UI item 2): tabs, previous / next, keys, closing, the
// remembered tab, opening once by itself after the user's first painting, an icon for every toolbar
// button, and a phone layout without sideways overflow.
import { test, expect } from '@playwright/test';

const TABS = ['start', 'painting', 'colour', 'canvas', 'layers', 'reference', 'saving', 'shortcuts', 'about'];

async function open(page, viaUser = false) {
  await page.goto('index.html');
  await page.waitForFunction(() => window.app && window.app.started);
  if (viaUser) {
    await page.locator('#gallery-files-newProject .img').click();
    await page.locator('#gallery-create-btn').click();
  } else {
    await page.evaluate(() => { app.gallery.open(); app.gallery.__newProject(); });
  }
  await page.waitForFunction(() => document.getElementById('mainframe').style.display === 'block');
}

// The tab shown, and whether exactly its page is visible.
const shown = (page) => page.evaluate((tabs) => {
  const visible = tabs.filter((t) => !document.getElementById('help-' + t).hidden);
  const selected = tabs.filter((t) => document.getElementById('help-tab-' + t).getAttribute('aria-selected') === 'true');
  return visible.length === 1 && selected.length === 1 && visible[0] === selected[0] ? visible[0] : { visible, selected };
}, TABS);

// "?" is the toolbar's last button: scrolled into view first
const clickInfo = async (page) => {
  await page.evaluate(() => { const s = app.toolbar.pageSlider; s.scrollIntoView(s.items.indexOf(document.getElementById('toolbar-info'))); });
  await page.locator('#toolbar-info').click();
};

test.describe('help', () => {
  let errors;

  test.beforeEach(async ({ page }) => {
    errors = [];
    page.on('pageerror', (e) => errors.push('pageerror: ' + e.message));
    page.on('console', (m) => { if (m.type() === 'error') errors.push('console: ' + m.text()); });
  });

  test.afterEach(async () => {
    expect(errors).toEqual([]);
  });

  test('"?" opens Help on Getting started; tabs and previous / next walk every page in order', async ({ page }) => {
    await open(page);
    await expect(page.locator('#help')).toBeHidden();
    await clickInfo(page);
    await expect(page.locator('#help')).toBeVisible();
    await expect(page.locator('#toolbar-info')).toHaveClass(/is-open/);
    expect(await shown(page)).toBe('start');
    for (const t of TABS) {
      await page.locator('#help-tab-' + t).click();
      expect(await shown(page)).toBe(t);
    }
    // the first page has no previous, the last no next
    await page.locator('#help-tab-start').click();
    await expect(page.locator('#help-start .help-step[data-step="-1"]')).toBeHidden();
    for (let i = 1; i < TABS.length; i++) {
      await page.locator(`#help-${TABS[i - 1]} .help-step[data-step="1"]`).click();
      expect(await shown(page)).toBe(TABS[i]);
    }
    await expect(page.locator('#help-about .help-step[data-step="1"]')).toBeHidden();
    await page.locator('#help-about .help-step[data-step="-1"]').click();
    expect(await shown(page)).toBe('shortcuts');
    // a fixed height: switching tabs never moves or resizes the panel
    const boxes = [];
    for (const t of ['start', 'painting', 'about']) {
      await page.locator('#help-tab-' + t).click();
      boxes.push(await page.locator('#help').boundingBox());
    }
    expect(boxes[1]).toEqual(boxes[0]);
    expect(boxes[2]).toEqual(boxes[0]);
    const vp = page.viewportSize();
    expect(boxes[0].y + boxes[0].height).toBeLessThanOrEqual(vp.height);
  });

  test('keys move between tabs; Escape, a tap outside and "?" again close it', async ({ page }) => {
    await open(page);
    await clickInfo(page);
    await page.locator('#help-tab-start').focus();
    await page.keyboard.press('ArrowRight');
    expect(await shown(page)).toBe('painting');
    expect(await page.evaluate(() => document.activeElement.id)).toBe('help-tab-painting');
    await page.keyboard.press('End');
    expect(await shown(page)).toBe('about');
    await page.keyboard.press('ArrowRight');
    expect(await shown(page)).toBe('start');            // round
    await page.keyboard.press('ArrowLeft');
    expect(await shown(page)).toBe('about');
    await page.keyboard.press('Home');
    expect(await shown(page)).toBe('start');
    await page.keyboard.press('Escape');
    await expect(page.locator('#help')).toBeHidden();
    await expect(page.locator('#toolbar-info')).not.toHaveClass(/is-open/);

    await clickInfo(page);
    await expect(page.locator('#help')).toBeVisible();
    const vp = page.viewportSize();
    await page.mouse.click(vp.width - 20, vp.height - 20);            // the canvas beside the panel
    await expect(page.locator('#help')).toBeHidden();

    await clickInfo(page);
    await expect(page.locator('#help')).toBeVisible();
    await clickInfo(page);
    await expect(page.locator('#help')).toBeHidden();
  });

  test('the last tab read comes back on the next open, also after a reload', async ({ page }) => {
    await open(page);
    await clickInfo(page);
    await page.locator('#help-tab-layers').click();
    await page.keyboard.press('Escape');
    await clickInfo(page);
    expect(await shown(page)).toBe('layers');
    await page.waitForTimeout(700);                    // preferences are written after 500 ms
    await open(page);
    await clickInfo(page);
    expect(await shown(page)).toBe('layers');
  });

  test('it opens by itself once, on Getting started, after the first painting the user opens', async ({ page }) => {
    await open(page, true);
    await expect(page.locator('#help')).toBeVisible();
    expect(await shown(page)).toBe('start');
    await expect(page.locator('#toolbar-info')).toHaveClass(/is-open/);
    await page.locator('#help-close').click();
    await expect(page.locator('#help')).toBeHidden();
    await expect(page.locator('#toolbar-info')).not.toHaveClass(/is-open/);
    // not again: another painting, and after a reload
    await page.evaluate(() => app.gallery.open());
    await page.locator('#gallery-files-newProject .img').click();
    await page.locator('#gallery-create-btn').click();
    await page.waitForTimeout(300);
    await expect(page.locator('#help')).toBeHidden();
    await page.waitForTimeout(700);
    await open(page, true);
    await page.waitForTimeout(300);
    await expect(page.locator('#help')).toBeHidden();
  });

  test('a painting opened by code (not by the user) does not open it', async ({ page }) => {
    await open(page);
    await page.waitForTimeout(300);
    await expect(page.locator('#help')).toBeHidden();
  });

  test('every toolbar button has its icon in the guide, drawn with the toolbar\'s own picture', async ({ page }) => {
    await open(page);
    const r = await page.evaluate(() => {
      const icons = new Map([...document.querySelectorAll('#help .help-icon')].map((el) => [el.dataset.icon, getComputedStyle(el).backgroundImage]));
      return [...document.querySelectorAll('#toolbar-page .widget')].map((w) => {
        const id = w.id.slice('toolbar-'.length);
        return { id, help: icons.get(id) || null, toolbar: getComputedStyle(w).backgroundImage };
      });
    });
    expect(r.length).toBe(19);
    for (const { id, help, toolbar } of r) {
      expect(help, id).not.toBeNull();
      expect(help, id).toBe(toolbar);
    }
  });

  test.describe('on a phone', () => {
    test.use({ viewport: { width: 375, height: 667 }, isMobile: true, hasTouch: true, deviceScaleFactor: 2 });

    test('a sheet inside the screen; no page is cut off sideways; every tab in view', async ({ page }) => {
      await open(page, true);
      await expect(page.locator('#help')).toBeVisible();
      for (const t of TABS) {
        await page.evaluate((t) => app.info.select(t), t);
        const r = await page.evaluate(() => {
          const help = document.getElementById('help').getBoundingClientRect();
          const body = document.getElementById('help-body');
          const tabs = document.getElementById('help-tabs'), row = tabs.getBoundingClientRect();
          return { left: help.left, right: help.right, top: help.top, bottom: help.bottom,
                   overflow: body.scrollWidth - body.clientWidth,
                   tabIn: [...tabs.children].every((tab) => { const b = tab.getBoundingClientRect(); return b.left >= row.left - 1 && b.right <= row.right + 1; }) };
        });
        expect(r.left, t).toBeGreaterThanOrEqual(0);
        expect(r.right, t).toBeLessThanOrEqual(375);
        expect(r.top, t).toBeGreaterThanOrEqual(0);
        expect(r.bottom, t).toBeLessThanOrEqual(667);
        expect(r.overflow, t).toBeLessThanOrEqual(0);
        expect(r.tabIn, t).toBe(true);
      }
    });
  });
});
