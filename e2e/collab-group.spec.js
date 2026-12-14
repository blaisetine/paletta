// Painting together with three people (V2), end to end: a host and two guests in separate contexts,
// meeting through the test server's MQTT broker (/mqtt) and linked in a full mesh over loopback.
// Checks: two guests follow one link (the second waits for Allow while the first is asked) and first
// see the host's canvas; three-way convergence; a guest's own canvas, read-only by default, then
// read-write, then private; pointers shown only on the canvas they belong to; a private call that the
// third person does not hear and that navigation does not change; and a canvas-owned recording that
// holds the host's stroke on the guest's canvas and nothing from the host's canvas.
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

// A stroke at fractions of the canvas box, in page coordinates (straight into the device: Point does not stop it).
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
  return cv && cv.sync ? { owner: cv.owner, ready: cv.ready, seq: cv.seq, clean: cv.sync.clean,
                           hash: cv.sync.clean ? cv._hash() : null, pending: cv.sync.pending.length } : null;
});

// Waits until every page shows `owner`'s canvas with the same document at the same number.
async function converged(owner, ...pages) {
  let all = [];
  await expect.poll(async () => {
    all = await Promise.all(pages.map(state));
    return all.every((s) => s && s.owner === owner && s.ready && s.hash !== null && s.hash === all[0].hash && s.seq === all[0].seq);
  }, { timeout: 20000 }).toBe(true).catch((e) => { throw new Error('not converged on ' + owner + ': ' + JSON.stringify(all) + '\n' + e.message); });
  return all[0];
}

const ev = (page, fn, arg) => page.evaluate(fn, arg);
const menu = async (page, avatar, item) => {
  await page.locator(avatar).click({ button: 'right' });
  await page.locator('#collab-menu [data-for="' + item + '"]').click();
};
const controls = (page) => page.evaluate(() => { app.collabUI._openPanel(); app.collabUI._show('collab-session'); });

let H, G1, G2;      // host (Ana), guests Sam (g1) and Kim (g2): {context, page, errors}

test.beforeAll(async ({ browser }) => {
  H = await openPainting(browser, 'Ana');
  G1 = await openPainting(browser, 'Sam');
  G2 = await openPainting(browser, 'Kim');
});

test.afterAll(async () => {
  for (const p of [H, G1, G2]) await p?.context.close();
});

test('two guests follow one link, are let in one at a time, see the host\'s canvas, and all three are linked', async () => {
  const host = H.page;
  await paint(host, [[0.1, 0.1], [0.5, 0.4], [0.9, 0.2]], 0xc02020);
  await host.evaluate(() => app.collabUI._openPanel());
  await host.locator('#collab-name').fill('Ana');
  await host.locator('#collab-invite-btn').click();
  await expect.poll(() => host.locator('#collab-invite-link').inputValue(), { timeout: 15000 }).toContain('#join=');
  const invite = await host.locator('#collab-invite-link').inputValue();
  const join = async (page, name) => {
    await page.evaluate((link) => { location.hash = link.slice(link.indexOf('#')); }, invite);
    await page.locator('#collab-join-name').fill(name);
    await page.locator('#collab-join-go').click();
  };
  await join(G1.page, 'Sam');
  await expect(host.locator('#collab-allow-text')).toHaveText('Sam wants to join', { timeout: 20000 });
  // Kim knocks while Sam is being asked: Kim waits, and is asked next (not turned away)
  await join(G2.page, 'Kim');
  await expect(G2.page.locator('#collab-waiting')).toBeVisible({ timeout: 20000 });
  await host.locator('#collab-allow-btn').click();
  await expect(host.locator('#collab-allow-text')).toHaveText('Kim wants to join', { timeout: 10000 });
  await expect(host.locator('#collab-allow-btn')).toBeVisible();
  await host.locator('#collab-allow-btn').click();

  await converged('h', host, G1.page, G2.page);
  await expect(host.locator('#collab')).toBeHidden();                         // nobody else waiting: the panel closes
  expect(await ev(G1.page, () => app.collabUI.session.room.pid)).toBe('g1');
  expect(await ev(G2.page, () => app.collabUI.session.room.pid)).toBe('g2');
  const links = (page) => page.evaluate(() => [...app.collabUI.session.room.links.keys()].sort());
  await expect.poll(() => links(host), { timeout: 20000 }).toEqual(['g1', 'g2']);
  await expect.poll(() => links(G1.page), { timeout: 20000 }).toEqual(['g2', 'h']);
  await expect.poll(() => links(G2.page), { timeout: 20000 }).toEqual(['g1', 'h']);
  for (const p of [host, G1.page, G2.page]) {
    await expect(p.locator('#collab-strip .collab-strip-avatar')).toHaveCount(3);
    await expect(p.locator('#collab-strip .collab-strip-item').first()).toHaveAttribute('data-key', 'me');
  }
  await expect(G2.page.locator('.collab-strip-item[data-key="h"]')).toHaveClass(/is-shown/);
  await expect(G2.page.locator('.collab-strip-item[data-key="h"]')).toHaveClass(/has-canvas/);
  await expect(G2.page.locator('#collab-canvas-status')).toHaveText('Ana’s canvas · Can paint · Group audio');
});

test('three people painting at once on the host\'s canvas converge', async () => {
  const { seq } = await converged('h', H.page, G1.page, G2.page);
  await Promise.all([
    paint(H.page, [[0.2, 0.5], [0.6, 0.55], [0.8, 0.6]], 0x2040c0),
    paint(G1.page, [[0.25, 0.45], [0.55, 0.6], [0.85, 0.5]], 0x20a040),
    paint(G2.page, [[0.3, 0.3], [0.4, 0.7], [0.5, 0.2]], 0xa020a0),
  ]);
  const after = await converged('h', H.page, G1.page, G2.page);
  expect(after.seq).toBe(seq + 3);
});

test('a guest\'s own canvas: read-only by default (the host\'s stroke is rejected), then read-write (accepted)', async () => {
  await menu(G1.page, '#collab-me-avatar', 'collab-create-btn');
  await expect.poll(() => state(G1.page).then((s) => s && s.owner === 'g1' && s.ready), { timeout: 10000 }).toBe(true);
  expect(await ev(G1.page, () => app.collabUI.session.mine.access)).toBe('ro');
  await paint(G1.page, [[0.2, 0.2], [0.8, 0.8]], 0x206020);
  // the host sees Sam has a canvas and opens it with a tap
  await expect(H.page.locator('.collab-strip-item[data-key="g1"]')).toHaveClass(/has-canvas/, { timeout: 10000 });
  await H.page.locator('#collab-avatar-g1').click();
  const before = await converged('g1', H.page, G1.page);
  await expect(H.page.locator('.collab-strip-item[data-key="g1"]')).toHaveClass(/is-shown/);
  await expect(H.page.locator('#collab-canvas-status')).toHaveText('Sam’s canvas · Read-only · Group audio');
  expect(await ev(H.page, () => app.collabUI.session.pointMode.forced)).toBe(true);     // painting blocked: Point on
  await paint(H.page, [[0.1, 0.5], [0.9, 0.5]], 0xff0000);
  const blocked = await converged('g1', H.page, G1.page);
  expect(blocked.seq).toBe(before.seq);
  expect(blocked.hash).toBe(before.hash);
  expect(blocked.pending).toBe(0);
  // read-write: the host's stroke is numbered and converges
  await menu(G1.page, '#collab-me-avatar', 'collab-access-rw');
  await expect.poll(() => ev(H.page, () => app.collabUI.session.pointMode.forced)).toBe(false);
  await expect(H.page.locator('#collab-canvas-status')).toHaveText('Sam’s canvas · Can paint · Group audio');
  await paint(H.page, [[0.1, 0.6], [0.9, 0.6]], 0x0000ff);
  const accepted = await converged('g1', H.page, G1.page);
  expect(accepted.seq).toBeGreaterThan(before.seq);
  expect(accepted.hash).not.toBe(before.hash);
  expect(await ev(G1.page, () => app.collabUI.session.mine.sync.log.some(e => e.op.kind === 'stroke' && e.op.id.startsWith('h:')))).toBe(true);
});

test('Private: the viewer is sent back to its own canvas and nothing more of that canvas reaches it', async () => {
  await converged('g1', H.page, G1.page);
  await menu(G1.page, '#collab-me-avatar', 'collab-access-private');
  await expect.poll(() => state(H.page).then((s) => s && s.owner), { timeout: 10000 }).toBe('h');
  await converged('h', H.page, G2.page);
  expect(await ev(G1.page, () => app.collabUI.session.viewers.size)).toBe(0);
  await H.page.evaluate(() => {
    const room = app.collabUI.session.room, receive = room._receive.bind(room);
    window.__fromG1 = 0;
    room._receive = (from, msg) => { if (msg.canvas === 'g1' && msg.type !== 'canvas-info') window.__fromG1++; receive(from, msg); };
  });
  await paint(G1.page, [[0.3, 0.1], [0.3, 0.9]], 0x808000);
  await paint(G1.page, [[0.6, 0.1], [0.6, 0.9]], 0x008080);
  await H.page.locator('#collab-avatar-g1').click();          // refused at once: the name bubble says why
  await expect(H.page.locator('#collab-avatar-label')).toHaveText('Sam’s canvas is private');
  await H.page.waitForTimeout(1000);
  expect(await ev(H.page, () => window.__fromG1)).toBe(0);
  expect((await state(H.page)).owner).toBe('h');
});

test('pointers are shown only to people viewing the canvas they point at', async () => {
  await menu(G1.page, '#collab-me-avatar', 'collab-access-ro');
  await expect(H.page.locator('.collab-strip-item[data-key="g1"]')).toHaveClass(/has-canvas/);
  await G1.page.locator('#collab-avatar-h').click();          // Sam views Ana's canvas
  await H.page.locator('#collab-avatar-g1').click();          // Ana and Kim view Sam's
  await G2.page.locator('#collab-avatar-g1').click();
  await converged('g1', H.page, G2.page);
  await converged('h', G1.page);
  for (const p of [H.page, G1.page, G2.page]) await p.evaluate(() => app.collabUI._closePanel());
  await G2.page.evaluate(() => { app.collabUI._togglePoint(); });
  const box = await G2.page.locator('#canvas').boundingBox();
  await G2.page.mouse.move(box.x + box.width / 2, box.y + box.height / 2);
  await G2.page.mouse.down();
  await G2.page.mouse.move(box.x + box.width / 2 + 40, box.y + box.height / 2 + 20, { steps: 5 });
  await expect.poll(() => ev(H.page, () => app.collabUI.session.overlay._pointers.has('g2')), { timeout: 5000 }).toBe(true);
  await G2.page.waitForTimeout(500);
  expect(await ev(G1.page, () => app.collabUI.session.overlay._pointers.has('g2'))).toBe(false);
  await G2.page.mouse.up();
  await G2.page.evaluate(() => { app.collabUI._togglePoint(); });
  // and back the other way: Sam points on Ana's canvas, which Ana (on Sam's) does not see
  await G1.page.evaluate(() => { app.collabUI._togglePoint(); });
  const box1 = await G1.page.locator('#canvas').boundingBox();
  await G1.page.mouse.move(box1.x + box1.width / 2, box1.y + box1.height / 2);
  await G1.page.mouse.down();
  await G1.page.mouse.move(box1.x + box1.width / 2 + 30, box1.y + box1.height / 2, { steps: 5 });
  await G1.page.waitForTimeout(500);
  expect(await ev(H.page, () => app.collabUI.session.overlay._pointers.has('g1'))).toBe(false);
  await G1.page.mouse.up();
  await G1.page.evaluate(() => { app.collabUI._togglePoint(); });
});

test('a private call: the third person hears neither, navigation keeps the call, ending keeps mute states', async () => {
  const mic = (page) => page.evaluate(() => app.collabUI.session.media.micState);
  for (const p of [H.page, G1.page, G2.page]) {
    await controls(p);
    await p.locator('#collab-mic-btn').click();
    await expect.poll(() => mic(p), { timeout: 10000 }).toBe('live');
  }
  await H.page.locator('#collab-mic-btn').click();            // Ana mutes herself
  const audible = (page) => page.evaluate(() => app.collabUI.session.media.audibleTracks.length);
  for (const p of [H.page, G1.page, G2.page]) await expect.poll(() => audible(p), { timeout: 20000 }).toBe(2);
  expect(await ev(H.page, () => app.collabUI.session.media.micState)).toBe('muted');
  // senders on a link: the audio tracks it carries
  const sends = (page, pid) => page.evaluate((pid) => app.collabUI.session.room.links.get(pid).pc.getSenders()
    .filter(s => s.track && s.track.kind === 'audio').length, pid);
  expect(await sends(H.page, 'g2')).toBe(1);

  await menu(H.page, '#collab-avatar-g1', 'collab-call-btn');
  await expect(H.page.locator('#collab-call-text')).toHaveText('Calling Sam…');
  await expect(G1.page.locator('#collab-call-text')).toHaveText('Ana asks for a private call', { timeout: 10000 });
  await G1.page.locator('#collab-call-accept').click();
  const call = (page) => page.evaluate(() => app.collabUI.session.media.call);
  await expect.poll(() => call(H.page)).toEqual({ mode: 'call', with: 'g1', state: 'on' });
  await expect.poll(() => call(G1.page)).toEqual({ mode: 'call', with: 'h', state: 'on' });
  await expect(H.page.locator('#collab-call-text')).toHaveText('Private call with Sam');
  await expect(G1.page.locator('#collab-canvas-status')).toContainText('Private call with Ana');
  await expect(G2.page.locator('.collab-strip-item[data-key="h"]')).toHaveClass(/is-call/, { timeout: 10000 });
  await expect(G2.page.locator('.collab-strip-item[data-key="g1"]')).toHaveClass(/is-call/);
  await expect(G2.page.locator('#collab-call')).toBeHidden();
  // Kim hears neither, and neither sends to Kim; Ana hears only Sam
  await expect.poll(() => audible(G2.page)).toBe(0);
  expect(await sends(H.page, 'g2')).toBe(0);
  expect(await sends(G1.page, 'g2')).toBe(0);
  expect(await sends(H.page, 'g1')).toBe(1);
  expect(await ev(H.page, () => {
    const m = app.collabUI.session.media;
    return m.audibleTracks.length === 1 && m.tracksOf('g1').includes(m.audibleTracks[0]);
  })).toBe(true);
  // navigation does not change the audience
  await H.page.locator('#collab-me-avatar').click();
  await converged('h', H.page, G1.page);
  await G1.page.locator('#collab-me-avatar').click();
  await expect.poll(() => state(G1.page).then((s) => s && s.owner === 'g1' && s.ready)).toBe(true);
  expect(await call(H.page)).toEqual({ mode: 'call', with: 'g1', state: 'on' });
  expect(await call(G1.page)).toEqual({ mode: 'call', with: 'h', state: 'on' });
  expect(await sends(H.page, 'g2')).toBe(0);
  expect(await audible(G2.page)).toBe(0);
  // Sam ends it: both back in group audio, mute states as before
  await G1.page.locator('#collab-call-end').click();
  await expect.poll(() => call(H.page)).toEqual({ mode: 'group' });
  await expect.poll(() => call(G1.page)).toEqual({ mode: 'group' });
  await expect(H.page.locator('#collab-call')).toBeHidden();
  expect(await ev(H.page, () => app.collabUI.session.media.micState)).toBe('muted');
  expect(await ev(G1.page, () => app.collabUI.session.media.micState)).toBe('live');
  await expect.poll(() => audible(G2.page), { timeout: 10000 }).toBe(2);
  expect(await sends(H.page, 'g2')).toBe(1);
  await expect(G2.page.locator('.collab-strip-item[data-key="h"]')).not.toHaveClass(/is-call/);
});

test('a guest records its own canvas while viewing the host\'s: the host\'s stroke there is in it, the host\'s canvas is not', async () => {
  const recordings = (page) => page.evaluate(() => app.storage.list().then(r => r.filter(e => e.kind === 'recording').length));
  const before = await recordings(G1.page);
  await menu(G1.page, '#collab-me-avatar', 'collab-access-rw');
  await G1.page.locator('#collab-avatar-h').click();          // Sam and Kim on Ana's canvas, Ana on Sam's
  await G2.page.locator('#collab-avatar-h').click();
  await H.page.locator('#collab-avatar-g1').click();
  await converged('h', G1.page, G2.page);
  await expect.poll(() => state(H.page).then((s) => s && s.owner === 'g1' && s.ready)).toBe(true);

  await controls(G1.page);
  await G1.page.locator('#collab-rec-btn').click();
  await expect(G1.page.locator('#collab-rec-audio')).not.toBeChecked();
  await G1.page.locator('#collab-rec-start').click();
  // only the viewer of Sam's canvas is asked; nothing is recorded meanwhile
  await expect(H.page.locator('#collab-consent-ok')).toBeVisible({ timeout: 10000 });
  await expect(H.page.locator('#collab-blocker')).toBeVisible();
  await expect(H.page.locator('#collab-consent-text')).toHaveText('Sam wants to record this painting');
  expect(await ev(G1.page, () => app.collabUI._rec.waiting && app.collabUI.session.mine._recording === null)).toBe(true);
  expect(await ev(G2.page, () => app.collabUI._consents.length)).toBe(0);
  await H.page.locator('#collab-consent-ok').click();
  await expect.poll(() => ev(G1.page, () => app.collabUI._rec && !app.collabUI._rec.waiting)).toBe(true);
  await expect(H.page.locator('#collab-blocker')).toBeHidden();
  // the dot is on Sam's avatar for everyone
  await expect(H.page.locator('.collab-strip-item[data-key="g1"] .collab-strip-rec')).toBeVisible({ timeout: 10000 });
  await expect(G2.page.locator('.collab-strip-item[data-key="g1"] .collab-strip-rec')).toBeVisible({ timeout: 10000 });
  await expect(G1.page.locator('.collab-strip-item[data-key="me"] .collab-strip-rec')).toBeVisible();
  await expect(G2.page.locator('.collab-strip-item[data-key="h"] .collab-strip-rec')).toBeHidden();

  // Ana paints on Sam's canvas (recorded); Sam and Kim paint on Ana's (not recorded)
  await paint(H.page, [[0.2, 0.3], [0.7, 0.4]], 0xc04040);
  await paint(G1.page, [[0.1, 0.9], [0.9, 0.1]], 0x4040c0);
  await paint(G2.page, [[0.5, 0.1], [0.5, 0.9]], 0x40c040);
  await converged('h', G1.page, G2.page);
  await expect.poll(async () => {
    const h = await state(H.page);
    const owner = await ev(G1.page, () => app.collabUI.session.mine.seq);
    return h.clean && h.pending === 0 && h.seq === owner;
  }, { timeout: 10000 }).toBe(true);
  const hostStroke = await ev(H.page, () => {
    const log = app.collabUI.session.router.shownOn(app.device).sync.log;
    return log.filter(e => e.op.kind === 'stroke' && e.op.id.startsWith('h:')).pop().op.id;
  });

  await controls(G1.page);
  await G1.page.locator('#collab-rec-btn').click();           // Stop recording
  await expect(H.page.locator('.collab-strip-item[data-key="g1"] .collab-strip-rec')).toBeHidden({ timeout: 10000 });
  await expect.poll(() => recordings(G1.page), { timeout: 15000 }).toBe(before + 1);
  const ops = await G1.page.evaluate(async () => {
    const { readRecording } = await import('/js/recording/recordingFile.js');
    const newest = (await app.storage.list()).filter(e => e.kind === 'recording')[0];
    const rec = await readRecording(await app.storage.load(newest.id));
    return rec.ops.map(e => ({ kind: e.op.kind, id: e.op.id }));
  });
  expect(ops.some(o => o.kind === 'mark')).toBe(true);
  expect(ops.filter(o => o.kind === 'stroke').map(o => o.id)).toEqual([hostStroke]);
  expect(await recordings(H.page)).toBe(0);                    // in the owner's gallery only

  for (const p of [H, G1, G2]) expect(p.errors).toEqual([]);
});

test('recording with audio: everyone in group audio is asked, voices join after consent, a private call pauses it', async () => {
  const recordings = (page) => page.evaluate(() => app.storage.list().then(r => r.filter(e => e.kind === 'recording').length));
  const before = await recordings(H.page);
  const capture = () => ev(H.page, () => {
    const c = app.collabUI._rec && app.collabUI._rec.capture;
    return c ? { sources: [...c.sources.keys()].filter(k => k.startsWith('remote-')).length, paused: c.paused } : null;
  });
  // Sam views Ana's canvas; Kim views Sam's (not the recorded one) but is in group audio
  await G2.page.locator('#collab-avatar-g1').click();
  await expect.poll(() => state(G2.page).then((s) => s && s.owner === 'g1' && s.ready), { timeout: 10000 }).toBe(true);
  await controls(H.page);
  await H.page.locator('#collab-rec-btn').click();
  await H.page.locator('#collab-rec-audio').check();
  await H.page.locator('#collab-rec-start').click();
  // with audio, both guests (in group audio) are asked
  await expect(G1.page.locator('#collab-consent-ok')).toBeVisible({ timeout: 10000 });
  await expect(G2.page.locator('#collab-consent-ok')).toBeVisible({ timeout: 10000 });
  await expect(G2.page.locator('#collab-blocker')).toBeHidden();                // not viewing it: no blocker
  await G1.page.locator('#collab-consent-ok').click();                          // the viewer agreed: it starts
  await expect.poll(() => capture().then((c) => c && c.sources), { timeout: 10000 }).toBe(1);     // Sam's voice only
  await G2.page.locator('#collab-consent-ok').click();
  await expect.poll(() => capture().then((c) => c && c.sources), { timeout: 10000 }).toBe(2);
  expect((await capture()).paused).toBe(false);

  // Ana's private call with Sam pauses the recording's audio; ending it resumes
  await menu(H.page, '#collab-avatar-g1', 'collab-call-btn');
  await expect(G1.page.locator('#collab-call-accept')).toBeVisible({ timeout: 10000 });
  await G1.page.locator('#collab-call-accept').click();
  await expect.poll(() => capture().then((c) => c.paused), { timeout: 10000 }).toBe(true);
  await paint(H.page, [[0.4, 0.4], [0.6, 0.6]], 0x8040c0);                   // operations go on being recorded
  await H.page.locator('#collab-call-end').click();
  await expect.poll(() => capture().then((c) => c.paused), { timeout: 10000 }).toBe(false);

  await controls(H.page);
  await H.page.locator('#collab-rec-btn').click();                             // Stop recording
  await expect.poll(() => recordings(H.page), { timeout: 15000 }).toBe(before + 1);
  const saved = await H.page.evaluate(async () => {
    const { readRecording } = await import('/js/recording/recordingFile.js');
    const newest = (await app.storage.list()).filter(e => e.kind === 'recording')[0];
    const rec = await readRecording(await app.storage.load(newest.id));
    return { audio: !!rec.audio && rec.audio.size > 0, type: rec.header.audioType };
  });
  expect(saved.audio).toBe(true);
  expect(saved.type).toMatch(/^audio\//);
  for (const p of [H, G1, G2]) expect(p.errors).toEqual([]);
});
