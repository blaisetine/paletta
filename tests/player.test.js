// Recording playback: a host and a guest paint together (SyncPeer + LayerActions over real layer
// panels, numbered in memory as the session's host does), the host's numbered operations are recorded,
// and the player's engine replays them on a third device.
//
// The truth at each recorded time is the host's own document right after that operation.
import { describe, it, expect } from 'vitest';
import { PaintTool } from '../js/tools/paintTools.js';
import { setupPanel, stroke } from './helpers.js';
import { SyncPeer, documentHash } from '../js/collab/sync.js';
import { LayerActions } from '../js/collab/layerActions.js';
import { wire } from '../js/collab/canvas.js';
import { encodeProject } from '../js/projectFile.js';
import { RecordingWriter, readRecording } from '../js/recording/recordingFile.js';
import { ReplayEngine, RecordingPlayer, EventTrack } from '../js/recording/player.js';
import { TouchEvent } from '../js/touch.js';

const W = 96, H = 64;
const NEW_LAYER = 0x77;

function studio() {
  const s = setupPanel(2, W, H);
  s.device.toCanvasCoords = (x, y) => ({ x, y });
  s.device.initPaintTools();
  Object.assign(globalThis.app, { cleanBrushTool: { isDirty() {} }, colorPicker: {} });
  return s;
}

const hashOf = (s) => {
  const layers = s.device.layers;
  return documentHash(layers.map(l => ({ ...l, opacity: l.canonicalOpacity })), layers.map(l => l.colorBuffer));
};

// A session participant: SyncPeer + LayerActions, local strokes collected as tentative ops.
function join(s, author) {
  const la = new LayerActions(s.device, s.lp, author);
  s.sync = new SyncPeer(s.device, { apply: (op, first) => la.apply(op, first), revert: (e) => la.revert(e) }, author);
  s.done = [];
  let cur = null;
  s.device.strokeSink = {
    begin(state, layer) { s.sync.beginLocal(layer); cur = { state, events: [], endDab: null, cancelled: false }; },
    events(ev) { cur.events.push(...ev); },
    end(endDab) { cur.endDab = endDab; s.done.push(s.sync.endLocal(cur)); cur = null; },
    cancel() { cur.cancelled = true; s.done.push(s.sync.endLocal(cur)); cur = null; },
  };
  return s;
}

function paint(s, { color, layerId, pts, size = 10, tool = PaintTool.BRUSH }) {
  s.device.setBrushColor(color);
  s.device.cleanBrush();
  s.device.setMixing('paint');
  s.device.opacity = 100;
  s.doc.setActiveLayer(s.device.layers.find(l => l.ID === layerId));
  stroke(s.device, tool, size, pts, () => 1);
  return s.done.shift();
}

// Records a session; returns the recording blob and the host's hash after every operation.
async function recordSession({ dropUndo = false } = {}) {
  const host = studio();
  // the painting before the recording starts (not part of the events)
  host.device.setBrushColor(0x2080c0);
  host.device.opacity = 100;
  host.doc.setActiveLayer(host.device.layers[0]);
  stroke(host.device, PaintTool.BRUSH, 20, [[4, 50], [90, 40]], () => 1);
  join(host, 'h');
  const L0 = host.device.layers[0].ID, L1 = host.device.layers[1].ID;

  const writer = new RecordingWriter({ name: 'Together', width: W, height: H, audio: false });
  const peers = [host];
  const timeline = [];
  let seq = 0, t = 0;
  const number = (op) => {
    op.seq = ++seq;
    for (const p of peers) p.sync.applyNumbered(op);
    if (dropUndo && op.kind === 'undo') return;
    writer.addOp(wire(op), t);
    timeline.push({ t, kind: op.kind, hash: hashOf(host) });
    t += 100 + (seq % 3) * 37;
  };

  // the start (session.startRecording): a numbered mark, then the canonical document as a project file
  const mark = { kind: 'mark', id: host.sync.nextId(), seq: ++seq };
  host.sync.applyNumbered(mark);
  const d = host.device;
  const project = await encodeProject({ name: 'recording', width: W, height: H, bgColor: d.bgColor,
    layers: d.layers.map(l => ({ opacity: l.canonicalOpacity, blendMode: l.blendMode, visible: l.visible, locked: l.locked,
                                 colorBuffer: l.colorBuffer.slice(), ID: l.ID })) }, null);
  writer.start(project);
  writer.addOp(wire(mark), 0);
  timeline.push({ t: 0, kind: 'mark', hash: hashOf(host) });
  t = 100;

  const guest = studio();
  await guest.device.loadStorageData(project);
  join(guest, 'g');
  peers.push(guest);
  expect(hashOf(guest)).toBe(hashOf(host));

  const a1 = paint(host, { color: 0xff0000, layerId: L0, pts: [[2, 10], [60, 14]] });
  number(a1);
  number(paint(guest, { color: 0x0000ff, layerId: L0, pts: [[6, 12], [70, 18]] }));             // over a1
  number({ kind: 'layer', id: host.sync.nextId(), action: 'add', newId: NEW_LAYER });
  const b2 = paint(guest, { color: 0x00c000, layerId: NEW_LAYER, pts: [[10, 40], [80, 30]], size: 14 });
  number(b2);
  number(paint(host, { color: 0xffff00, layerId: L1, pts: [[30, 2], [40, 60]], tool: PaintTool.KNIFE }));
  number({ kind: 'undo', id: host.sync.nextId(), target: a1.id });                                 // from under the guest's
  number(paint(guest, { color: 0x804020, layerId: L0, pts: [[0, 0], [95, 63]], size: 6 }));
  number({ kind: 'undo', id: guest.sync.nextId(), target: b2.id });
  number({ kind: 'layer', id: host.sync.nextId(), action: 'opacity', layerId: NEW_LAYER, value: 0x8000 });
  number({ kind: 'redo', id: guest.sync.nextId(), target: b2.id });
  const del = { kind: 'layer', id: host.sync.nextId(), action: 'delete', layerId: L1 };
  number(del);
  number(paint(guest, { color: 0x101010, layerId: NEW_LAYER, pts: [[50, 5], [52, 55]], tool: PaintTool.PENCIL, size: 3 }));
  number({ kind: 'undo', id: host.sync.nextId(), target: del.id });
  expect(hashOf(guest)).toBe(hashOf(host));

  const duration = t + 400;
  const blob = await writer.finish({ duration });
  return { blob, timeline, duration, host };
}

// The expected hash at time `t`: after the last operation at or before it.
const expectedAt = (timeline, t) => {
  let h = timeline[0].hash;
  for (const e of timeline) if (e.t <= t) h = e.hash;
  return h;
};

describe('recording playback engine', () => {
  it('replaying straight through matches the host after every operation', async () => {
    const { blob, timeline } = await recordSession();
    const rec = await readRecording(blob);
    expect(rec.ops[0].op.kind).toBe('mark');
    const p = studio();
    const engine = new ReplayEngine(p.device, rec);
    await engine.load();
    expect(hashOf(p)).toBe(timeline[0].hash);
    timeline.forEach((e, i) => {
      engine.advance(e.t);
      expect(hashOf(p), `after operation ${i} (${e.kind})`).toBe(e.hash);
    });
    expect(new Set(timeline.map(e => e.hash)).size).toBeGreaterThan(8);     // the operations change the document
  });

  it('seeking to a time gives the same pixels as replaying straight to it (back and forth)', async () => {
    const { blob, timeline, duration } = await recordSession();
    const rec = await readRecording(blob);
    const p = studio();
    const engine = new ReplayEngine(p.device, rec);
    const times = [duration, 0, timeline[7].t, timeline[3].t + 1, timeline[11].t, timeline[2].t, duration / 2,
                   timeline[timeline.length - 1].t - 1, timeline[5].t, 1e9, -5];
    for (const t of times) {
      await engine.seek(t);
      expect(hashOf(p), `seek ${t}`).toBe(expectedAt(timeline, t));
      expect(engine.time).toBe(Math.max(0, Math.min(duration, t)));
    }
  });

  it('an undo inside the recording replays exactly (and is not a no-op)', async () => {
    const { blob, timeline } = await recordSession();
    const rec = await readRecording(blob);
    const p = studio();
    const engine = new ReplayEngine(p.device, rec);
    const undos = timeline.map((e, i) => i).filter(i => timeline[i].kind === 'undo');
    expect(undos.length).toBe(3);
    for (const i of undos) {
      expect(timeline[i].hash).not.toBe(timeline[i - 1].hash);
      await engine.seek(timeline[i - 1].t);
      expect(hashOf(p)).toBe(timeline[i - 1].hash);
      await engine.seek(timeline[i].t);
      expect(hashOf(p)).toBe(timeline[i].hash);
    }
    // control: the same session recorded without its undo operations ends elsewhere
    const bad = await recordSession({ dropUndo: true });
    const q = studio();
    const e2 = new ReplayEngine(q.device, await readRecording(bad.blob));
    await e2.seek(bad.duration);
    expect(hashOf(q)).not.toBe(timeline[timeline.length - 1].hash);
  });
});

describe('recording player', () => {
  function fakeApp(p) {
    return { device: p.device, history: p.history, gallery: { current: { id: 5 } },
             historyPrev: { enable() {} }, historyNext: { enable() {} } };
  }

  it('painting input is off while open, back after close', async () => {
    const { blob, timeline } = await recordSession();
    const p = studio();
    const app = fakeApp(p);
    const player = new RecordingPlayer(app);
    await player.open(blob, { id: 9 });
    expect(player.isOpen).toBe(true);
    expect(player.el.bar.id).toBe('player-bar');
    const h = hashOf(p);
    p.doc.setActiveLayer(p.device.layers[0]);
    p.device.__onTouch({ etype: TouchEvent.START, touches: [{ pageX: 20, pageY: 20, force: 1 }], pointerType: 'pen', target: p.device.canvas, timeStamp: 0 });
    p.device.__onTouch({ etype: TouchEvent.END, touches: [], pointerType: 'pen', target: p.device.canvas, timeStamp: 1 });
    expect(hashOf(p)).toBe(h);
    expect(h).toBe(timeline[0].hash);
    player.close();
    expect(player.isOpen).toBe(false);
    expect(p.device.isCanvasDirty).toBe(false);
    expect(app.gallery.current).toEqual({ id: 5 });
    expect(p.device.writeHook).toBe(null);
  });

  it('fork: the painting at that moment becomes a new unsaved painting; the recording is unchanged', async () => {
    const { blob, timeline } = await recordSession();
    const before = new Uint8Array(await blob.arrayBuffer());
    const p = studio();
    const app = fakeApp(p);
    const player = new RecordingPlayer(app);
    let closed = null;
    player.onClose = (how) => { closed = how; };
    await player.open(blob, { id: 9 });
    const t = timeline[8].t;
    await player.seek(t);
    expect(hashOf(p)).toBe(timeline[8].hash);
    await player.forkHere();
    expect(closed).toEqual({ forked: true });
    expect(player.isOpen).toBe(false);
    expect(app.gallery.current).toBe(null);
    expect(p.device.isCanvasDirty).toBe(true);
    expect(hashOf(p)).toBe(timeline[8].hash);

    // the forked painting is editable: a stroke changes it, and the recording does not follow
    p.doc.setActiveLayer(p.device.layers[0]);
    p.device.setBrushColor(0x00ffff);
    stroke(p.device, PaintTool.BRUSH, 16, [[5, 5], [90, 60]], () => 1);
    expect(hashOf(p)).not.toBe(timeline[8].hash);
    expect(new Uint8Array(await blob.arrayBuffer())).toEqual(before);

    const again = studio();
    const engine = new ReplayEngine(again.device, await readRecording(blob));
    await engine.seek(t);
    expect(hashOf(again)).toBe(timeline[8].hash);
    await engine.seek(1e9);
    expect(hashOf(again)).toBe(timeline[timeline.length - 1].hash);
  });
});

// A sitting: a new recording of the host's canvas as it is now (a new session numbering its operations from
// a mark), with `strokes` painted during it. Times are the sitting's own; the timeline has the hash after each.
async function sitting(host, strokes, { events = [], start = null } = {}) {
  join(host, 'h');
  const d = host.device;
  const writer = new RecordingWriter({ name: 'Sitting', width: W, height: H });
  let seq = 0, t = 0;
  const mark = { kind: 'mark', id: host.sync.nextId(), seq: ++seq };
  host.sync.applyNumbered(mark);
  writer.start(await encodeProject({ name: 'recording', width: W, height: H, bgColor: d.bgColor,
    layers: d.layers.map(l => ({ opacity: l.canonicalOpacity, blendMode: l.blendMode, visible: l.visible, locked: l.locked,
                                 colorBuffer: l.colorBuffer.slice(), ID: l.ID })) }, null));
  writer.addOp(wire(mark), 0);
  const timeline = [{ t: 0, hash: hashOf(host) }];
  t = 100;
  for (const st of strokes) {
    const op = paint(host, st);
    op.seq = ++seq;
    host.sync.applyNumbered(op);
    writer.addOp(wire(op), t);
    timeline.push({ t, hash: hashOf(host) });
    t += 150;
  }
  writer.setEvents(events);
  if (start) writer.setMeta({ start });
  const duration = t + 200;
  return { blob: await writer.finish({ duration }), timeline, duration };
}

// Three sittings: the second starts where the first ended, the painting changes unrecorded before the third.
async function threeSittings() {
  const host = studio();
  const L0 = host.device.layers[0].ID, L1 = host.device.layers[1].ID;
  const a = await sitting(host, [{ color: 0xff0000, layerId: L0, pts: [[2, 10], [60, 14]] },
                                 { color: 0x0000ff, layerId: L1, pts: [[6, 40], [70, 18]] }]);
  const b = await sitting(host, [{ color: 0x00c000, layerId: L0, pts: [[10, 40], [80, 30]], size: 14 }]);
  join(host, 'x');                                                              // painted without recording
  const between = paint(host, { color: 0x804020, layerId: L1, pts: [[0, 0], [95, 63]], size: 6 });
  between.seq = 1;
  host.sync.applyNumbered(between);
  const c = await sitting(host, [{ color: 0xffff00, layerId: L1, pts: [[30, 2], [40, 60]], tool: PaintTool.KNIFE },
                                 { color: 0x101010, layerId: L0, pts: [[50, 5], [52, 55]], tool: PaintTool.PENCIL, size: 3 }]);
  const offsets = [0, a.duration, a.duration + b.duration];
  const timeline = [a, b, c].flatMap((s, k) => s.timeline.map(e => ({ t: e.t + offsets[k], hash: e.hash })));
  const recs = [await readRecording(a.blob), await readRecording(b.blob), await readRecording(c.blob)];
  return { a, b, c, offsets, timeline, recs, duration: offsets[2] + c.duration, final: hashOf(host) };
}

describe('a recording in segments (sittings)', () => {
  it('plays the segments back to back: straight through and by seeking, each segment from its own start', async () => {
    const { a, b, c, offsets, timeline, recs, duration, final } = await threeSittings();
    expect(b.timeline[0].hash).toBe(a.timeline[a.timeline.length - 1].hash);     // the second goes on from the first
    expect(c.timeline[0].hash).not.toBe(b.timeline[b.timeline.length - 1].hash); // the third does not
    const p = studio();
    const engine = new ReplayEngine(p.device, { segments: recs, continues: [false, true, false] });
    expect(engine.duration).toBe(duration);
    expect(engine.segments.map(s => s.offset)).toEqual(offsets);
    expect(engine.segments.map(s => s.continues)).toEqual([false, true, false]);
    await engine.load();
    for (const [i, e] of timeline.entries()) {
      await engine.advanceTo(e.t);
      expect(hashOf(p), `straight, event ${i} at ${e.t}`).toBe(expectedAt(timeline, e.t));
    }
    await engine.advanceTo(duration);
    expect(hashOf(p)).toBe(final);
    expect(engine.seg).toBe(2);
    const times = [duration, 0, offsets[1], offsets[2] - 1, offsets[2], offsets[1] + 100, 50, offsets[2] + 250, offsets[1] - 1, 1e9, -5];
    for (const t of times) {
      await engine.seek(t);
      expect(hashOf(p), `seek ${t}`).toBe(expectedAt(timeline, Math.max(0, Math.min(duration, t))));
      expect(engine.time).toBe(Math.max(0, Math.min(duration, t)));
    }
    // advance() alone stops at a segment's end and asks for the next one
    await engine.seek(offsets[1] - 1);
    engine.advance(offsets[1] + 120);
    expect(engine.pending).toBe(true);
    expect(engine.seg).toBe(0);
    expect(engine.time).toBe(offsets[1]);
  });

  it('the player opens the segments: one cut mark (where the painting changed unrecorded), the last frame at the end', async () => {
    const { a, b, c, offsets, duration, final } = await threeSittings();
    const p = studio();
    const player = new RecordingPlayer({ device: p.device, history: p.history, gallery: { current: null },
                                         historyPrev: { enable() {} }, historyNext: { enable() {} } });
    await player.open([a.blob, b.blob, c.blob], { id: 3, continues: [false, true, false] });
    expect(player.duration).toBe(duration);
    const cuts = player.el.bar.getElementsByClassName('player-cut');
    expect(cuts.length).toBe(1);
    expect(parseFloat(cuts[0].style.left)).toBeCloseTo(100 * offsets[2] / duration, 5);
    await player.seek(duration);
    expect(hashOf(p)).toBe(final);
    player.close();
    expect(player.isOpen).toBe(false);
  });

  it('the event track starts each segment from its own start state, and names a cut', () => {
    const segs = [{ header: { start: { tool: 1, color: 0x112233 } }, events: [[10, 'u', 'tool', 2], [20, 'v', 1, 0, 5, 5, 10, 10]] },
                  { header: { start: { tool: 4, color: 0x445566 } }, events: [[5, 'u', 'color', 0x778899]] },
                  { header: { start: { tool: 0 } }, events: [] }];
    const track = EventTrack.of(segs, [0, 100, 300], [false, true, false]);
    track.advance(50);
    expect(track.tool).toBe(2);
    track.advance(100);
    expect([track.tool, track.color]).toEqual([4, 0x445566]);
    expect((track.caption() || { text: '' }).text).not.toMatch(/changed between/);   // it goes on: no cut
    track.advance(105);
    expect(track.color).toBe(0x778899);
    expect(track.view[0]).toBe(20);                     // the view stays until the next one
    track.advance(300);
    expect(track.tool).toBe(0);
    expect(track.caption().text).toMatch(/changed between/);
    track.advance(150);                                 // back: from the first segment's start again
    expect([track.tool, track.color]).toEqual([4, 0x778899]);
  });
});
