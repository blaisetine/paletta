// Painting together, end to end: two pages in separate contexts. They meet through the test server's
// MQTT broker (/mqtt, standing in for the public relays) and connect over loopback; the one invitation
// link is passed by the test through the real panel. Checks the flow (invite, one-tap join, safety
// code, Allow), avatars on both sides, the avatar menus, that simultaneous strokes and layer changes
// converge, per-person undo, pointing without pixels, voice and camera with Chromium's fake devices,
// recording only after the guest agrees, rejoining with the same link without duplicates, and Keep a
// copy after the end. Two people in a V2 Room: the guest views the host's canvas ('h'); avatars are
// #collab-me-avatar and #collab-avatar-<pid>.
import { test, expect } from '@playwright/test';

test.describe.configure({ mode: 'serial' });
test.setTimeout(120000);

async function openPainting(browser, name) {
  const context = await browser.newContext({ viewport: { width: 1000, height: 760 }, permissions: ['microphone', 'camera'] });
  await context.addInitScript(() => localStorage.setItem('paletta.collab.relays', 'ws://' + location.host + '/mqtt'));
  const page = await context.newPage();
  const errors = [];
  page.on('pageerror', (e) => errors.push(name + ' pageerror: ' + e.message));
  await page.goto('index.html');
  await page.waitForFunction(() => window.app && window.app.started);
  await page.evaluate(() => { app.gallery.open(); app.gallery.__newProject(); });
  return { context, page, errors };
}

// A stroke at fractions of the canvas box, in page coordinates.
async function paint(page, pts, color) {
  await page.evaluate(([pts, color]) => {
    const r = app.device.canvas.getBoundingClientRect();
    const at = ([fx, fy]) => [r.left + fx * r.width, r.top + fy * r.height];
    if (color !== undefined) app.device.setBrushColor(color);
    app.device.setBrushSize(app.device.paintTool, 24);
    const [x0, y0] = at(pts[0]);
    app.device.beginStroke(x0, y0, 1, 'pen');
    for (const p of pts.slice(1)) { const [x, y] = at(p); app.device.moveStroke(x, y, 1); }
    app.device.endStroke();
  }, [pts, color]);
}

// The canvas on screen: its owner, whether it is loaded, its last number and canonical hash.
const state = (page) => page.evaluate(() => {
  const s = app.collabUI.session;
  const cv = s && s.router.shownOn(app.device);
  return cv && cv.sync ? { owner: cv.owner, state: cv.ready ? 'live' : 'syncing', seq: cv.seq, clean: cv.sync.clean,
                           hash: cv.sync.clean ? cv._hash() : null, layers: app.device.layers.map(l => l.ID) } : null;
});

// Waits until both sides hold the same canonical document at the same number; returns its hash.
async function converged(host, guest) {
  let h, g;
  await expect.poll(async () => {
    h = await state(host); g = await state(guest);
    return !!(h && g && h.owner === g.owner && h.state === 'live' && g.state === 'live' && h.seq === g.seq && h.hash !== null && h.hash === g.hash);
  }, { timeout: 20000 }).toBe(true).catch(async (e) => {
    const ui = (page) => page.evaluate(() => {
      const u = app.collabUI;
      return { pending: !!u._pending, invite: !!u._invite, join: !!u._join, allow: u._allows.length,
               shown: [...document.querySelectorAll('#collab-panel [id^=collab-]')].filter(el => el.offsetParent).map(el => el.id),
               error: document.getElementById('collab-error-text')?.textContent };
    });
    throw new Error('not converged: host ' + JSON.stringify(h) + ' ' + JSON.stringify(await ui(host)) +
                    '\nguest ' + JSON.stringify(g) + ' ' + JSON.stringify(await ui(guest)) + '\n' + e.message);
  });
  return { hash: h.hash, seq: h.seq, layers: h.layers };
}

let invite = '';      // the host's one link for the session

async function connect(host, guest, { allow = true } = {}) {
  // host: pick an animal, Invite
  await host.evaluate(() => app.collabUI._openPanel());
  await host.locator('#collab-name').fill('Ana');
  await host.locator('#collab-avatar-pick [data-avatar="fox"]').click();
  await host.locator('#collab-invite-btn').click();
  await expect.poll(() => host.locator('#collab-invite-link').inputValue(), { timeout: 15000 }).toContain('#join=');
  invite = await host.locator('#collab-invite-link').inputValue();
  await expect(host.locator('#collab-invite-share')).toBeVisible();
  // guest: open the invitation link, Join: no code goes back by hand
  await guest.evaluate((link) => { location.hash = link.slice(link.indexOf('#')); }, invite);
  await guest.locator('#collab-join-name').fill('Sam');
  await guest.locator('#collab-join-go').click();
  if (allow) {
    await expect(host.locator('#collab-allow-btn')).toBeVisible({ timeout: 20000 });
    const hostCode = (await host.locator('#collab-allow-code').textContent()).trim();
    await expect(guest.locator('#collab-wait-code')).toHaveText(new RegExp(hostCode), { timeout: 10000 });
    expect(hostCode).toMatch(/^\d{4}$/);
    await host.locator('#collab-allow-btn').click();
  }
  const done = await converged(host, guest);
  if (allow) await expect(host.locator('#collab')).toBeHidden();             // let in: the panel closes by itself
  return done;
}

let A, B;     // host and guest {context, page, errors}

test.beforeAll(async ({ browser }) => {
  A = await openPainting(browser, 'Ana');
  B = await openPainting(browser, 'Sam');
});

test.afterAll(async () => {
  await A?.context.close();
  await B?.context.close();
});

test('invite, join with the same safety code, Allow: the guest receives the host\'s painting', async () => {
  await paint(A.page, [[0.1, 0.1], [0.5, 0.4], [0.9, 0.2]], 0xc02020);
  const before = await A.page.evaluate(() => app.device.layers.length);
  const doc = await connect(A.page, B.page);
  expect(doc.layers.length).toBe(before);
  await expect(A.page.locator('#collab-session-bar')).toBeVisible();
  await expect(B.page.locator('#collab-session-bar')).toBeVisible();
});

test('each side shows the other\'s avatar: the host\'s animal, the guest\'s initials', async () => {
  await expect(B.page.locator('#collab-avatar-h')).toHaveAttribute('data-avatar', 'fox');
  await expect(A.page.locator('#collab-me-avatar')).toHaveAttribute('data-avatar', 'fox');
  await expect(A.page.locator('#collab-avatar-g1')).toHaveText('S');
  await expect(A.page.locator('#collab-avatar-g1')).not.toHaveClass(/has-animal/);
});

test('right-clicking an avatar opens its menu, made of the panel\'s controls', async () => {
  await A.page.locator('#collab-avatar-g1').click({ button: 'right' });
  await expect(A.page.locator('#collab-menu')).toBeVisible();
  await expect(A.page.locator('#collab-menu [data-for="collab-remove-btn"]')).toBeVisible();
  await A.page.keyboard.press('Escape');
  await expect(A.page.locator('#collab-menu')).toBeHidden();
  await B.page.locator('#collab-me-avatar').click({ button: 'right' });
  await expect(B.page.locator('#collab-menu [data-for="collab-point-btn"]')).toBeVisible();
  await expect(B.page.locator('#collab-menu [data-for="collab-rec-btn"]')).toHaveCount(0);     // only a canvas owner records
  await B.page.keyboard.press('Escape');
});

test('strokes painted at the same time over the same place converge on both sides', async () => {
  const { seq } = await converged(A.page, B.page);
  await Promise.all([
    paint(A.page, [[0.2, 0.5], [0.6, 0.55], [0.8, 0.6]], 0x2040c0),
    paint(B.page, [[0.25, 0.45], [0.55, 0.6], [0.85, 0.5]], 0x20a040),
  ]);
  await paint(B.page, [[0.3, 0.3], [0.4, 0.7]]);
  const after = await converged(A.page, B.page);
  expect(after.seq).toBe(seq + 3);
});

test('a layer added by the guest appears on both sides with the same id', async () => {
  const { layers } = await converged(A.page, B.page);
  await B.page.evaluate(() => app.layerPanel.addLayer(true));
  await expect.poll(async () => (await converged(A.page, B.page)).layers.length).toBe(layers.length + 1);
  await paint(B.page, [[0.1, 0.8], [0.9, 0.8]], 0x804000);    // on the new layer, the guest's active one
  await converged(A.page, B.page);
});

test('undo removes only my own stroke, from under the other person\'s, on both sides', async () => {
  const start = await converged(A.page, B.page);
  await paint(A.page, [[0.1, 0.3], [0.9, 0.35]], 0xff00ff);
  const withA = await converged(A.page, B.page);
  await paint(B.page, [[0.5, 0.1], [0.5, 0.9]], 0x00ffff);
  await converged(A.page, B.page);
  await A.page.evaluate(() => app.history.prev());          // the toolbar's undo, routed to the session
  const undone = await converged(A.page, B.page);
  expect(undone.hash).not.toBe(withA.hash);
  expect(undone.hash).not.toBe(start.hash);
  await A.page.evaluate(() => app.history.next());
  await converged(A.page, B.page);
});

test('Point shows a dot to the other person and paints nothing', async () => {
  const before = await converged(A.page, B.page);
  const menuPoint = async () => {
    await B.page.locator('#collab-me-avatar').click({ button: 'right' });
    await B.page.locator('#collab-menu [data-for="collab-point-btn"]').click();
  };
  await menuPoint();
  const box = await B.page.locator('#canvas').boundingBox();
  await B.page.mouse.move(box.x + box.width / 2, box.y + box.height / 2);
  await B.page.mouse.down();
  await B.page.mouse.move(box.x + box.width / 2 + 40, box.y + box.height / 2 + 20, { steps: 5 });
  await expect.poll(() => A.page.evaluate(() => app.collabUI.session.overlay._pointers.has('g1')), { timeout: 5000 }).toBe(true);
  await B.page.mouse.up();
  await menuPoint();
  const after = await converged(A.page, B.page);
  expect(after.hash).toBe(before.hash);
  expect(after.seq).toBe(before.seq);
});

const controls = (page) => page.evaluate(() => { app.collabUI._openPanel(); app.collabUI._show('collab-session'); });

test('voice and camera reach the other side over the same connection', async () => {
  await controls(A.page);
  await controls(B.page);
  await B.page.locator('#collab-mic-btn').click();
  await expect.poll(() => A.page.evaluate(() =>
    [...document.querySelectorAll('audio')].some(a => a.srcObject && a.srcObject.getAudioTracks().some(t => t.readyState === 'live'))),
    { timeout: 15000 }).toBe(true);
  await A.page.locator('#collab-cam-btn').click();
  await expect.poll(() => B.page.evaluate(() =>
    [...document.querySelectorAll('video')].some(v => v.srcObject && v.srcObject.getVideoTracks().length > 0 && v.offsetParent !== null)),
    { timeout: 15000 }).toBe(true);
  await expect(A.page.locator('#collab-avatar-g1')).toHaveAttribute('data-mic', 'live', { timeout: 10000 });
  await A.page.locator('#collab-cam-btn').click();
  await B.page.locator('#collab-micoff-btn').click();
  await expect(A.page.locator('#collab-avatar-g1')).not.toHaveAttribute('data-mic', /./, { timeout: 10000 });   // no badge when off
});

test('recording starts at once, the guest is only told, and it is saved in the host\'s gallery', async () => {
  await converged(A.page, B.page);
  const before = await A.page.evaluate(() => app.storage.list().then(r => r.filter(e => e.kind === 'recording').length));
  await controls(A.page);
  await A.page.locator('#collab-rec-btn').click();
  await expect(A.page.locator('#collab-rec-audio')).not.toBeChecked();
  await A.page.locator('#collab-rec-start').click();
  // nobody has to agree: it records at once, the panel closes, and the guest gets a notice and the dot
  expect(await A.page.evaluate(() => !app.collabUI._rec.waiting && app.collabUI.session.mine._recording !== null)).toBe(true);
  await expect(A.page.locator('#collab')).toBeHidden();
  await expect(A.page.locator('#collab-rec-dot')).toBeVisible();
  await expect(B.page.locator('.toast', { hasText: 'Ana is recording their canvas, your strokes on it included.' })).toBeVisible({ timeout: 10000 });
  await expect(B.page.locator('#collab-rec-dot')).toBeVisible();
  // what both paint is recorded (the guest paints right away: nothing to answer first)
  await paint(B.page, [[0.2, 0.2], [0.7, 0.3]], 0x40c040);
  await paint(A.page, [[0.3, 0.7], [0.6, 0.2]], 0xc04040);
  await converged(A.page, B.page);
  expect(await A.page.evaluate(() => app.collabUI._rec.writer.opCount)).toBeGreaterThanOrEqual(3);    // the mark and two strokes
  await controls(A.page);
  await A.page.locator('#collab-rec-btn').click();      // Stop recording
  await expect(B.page.locator('#collab-rec-dot')).toBeHidden({ timeout: 10000 });
  await expect(B.page.locator('.toast', { hasText: 'Ana stopped recording.' })).toBeVisible();
  await expect.poll(() => A.page.evaluate(() => app.storage.list().then(r => r.filter(e => e.kind === 'recording').length)),
                    { timeout: 15000 }).toBe(before + 1);
});

test('a lost connection: the guest keeps painting, rejoins, and nothing is lost or doubled', async () => {
  await converged(A.page, B.page);
  await B.page.evaluate(() => app.collabUI.session.room.links.get('h').dc.close());
  await expect.poll(() => A.page.evaluate(() => app.collabUI.session.room.roster.find(p => p.pid === 'g1').connected)).toBe(false);
  await expect.poll(() => B.page.evaluate(() => app.collabUI.session.hostLost)).toBe(true);
  await paint(B.page, [[0.15, 0.15], [0.85, 0.85]], 0x3060ff);       // tentative while disconnected
  const strokeId = await B.page.evaluate(() => app.collabUI.session.router.shownOn(app.device).sync.pending[0].id);
  await controls(A.page);
  await A.page.locator('#collab-invite-again-btn').click();          // shows the same link again
  expect(await A.page.locator('#collab-invite-link').inputValue()).toBe(invite);
  await controls(B.page);
  await B.page.locator('#collab-rejoin-btn').click();                 // the same link, tapped again
  await B.page.locator('#collab-join-go').click();
  const allow = A.page.locator('#collab-allow-btn');
  await allow.waitFor({ state: 'visible', timeout: 5000 }).then(() => allow.click(), () => {});   // a rejoin may skip Allow
  await converged(A.page, B.page);
  const count = await A.page.evaluate((id) => app.collabUI.session.router.shownOn(app.device).sync.log.filter(e => e.op.id === id).length, strokeId);
  expect(count).toBe(1);
});

test('the host ends the session; the guest keeps a copy in its own gallery', async () => {
  const before = await B.page.evaluate(() => app.storage.list().then(r => r.length));
  await controls(A.page);
  await A.page.locator('#collab-end-btn').click();
  await expect(B.page.locator('#collab-ended-keep')).toBeVisible({ timeout: 10000 });
  await B.page.locator('#collab-ended-keep').click();
  await expect.poll(() => B.page.evaluate(() => app.storage.list().then(r => r.length))).toBe(before + 1);
  await expect.poll(() => A.page.evaluate(() => app.collabUI.session)).toBe(null);
  expect(A.errors).toEqual([]);
  expect(B.errors).toEqual([]);
});
