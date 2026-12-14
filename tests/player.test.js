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
import { wire } from '../js/collab/session.js';
import { encodeProject } from '../js/projectFile.js';
import { RecordingWriter, readRecording } from '../js/recording/recordingFile.js';
import { ReplayEngine, RecordingPlayer } from '../js/recording/player.js';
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
