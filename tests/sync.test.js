// Collaborative painting: journal, host sequencer, deferral and per-person undo.
//
// Every scenario is checked against a reference device that applies only the canonical operations,
// in number order, with no tentative drawing: both painters must end pixel-identical to it.
// Known-bad controls must diverge.
import { describe, it, expect } from 'vitest';
import { PaintTool } from '../js/tools/paintTools.js';
import { makeDevice, stroke } from './helpers.js';
import { TileJournal } from '../js/collab/journal.js';
import { SyncPeer, InMemoryHost, documentHash, LOG_SIZE } from '../js/collab/sync.js';
import { wire, unwire } from '../js/collab/canvas.js';

const W = 64, H = 48;
const TOOLS = [PaintTool.BRUSH, PaintTool.PENCIL, PaintTool.ERASER, PaintTool.KNIFE];
const GROUND = (px) => { for (let i = 0; i < px.length; i++) px[i] = [0xff1e14dc, 0xff00d7ff, 0xffc83c1e, 0, 0x80406080][Math.floor((i % W) / 8) % 5]; };

function prng(seed) {
  return () => { seed = (seed * 1103515245 + 12345) & 0x7fffffff; return (seed >>> 8); };
}

// `tips`: each brush or pencil stroke also gets a tip (presets phase 3): round, flat, filbert or side.
function randomStrokes(rnd, n, tips = false) {
  const out = [];
  for (let k = 0; k < n; k++) {
    const pts = [];
    let x = rnd() % (W + 20) - 10, y = rnd() % (H + 20) - 10;
    for (let i = 0, m = 1 + rnd() % 5; i < m; i++) {
      pts.push([x + (rnd() % 100) / 100, y + (rnd() % 100) / 100]);
      x += rnd() % 21 - 10; y += rnd() % 21 - 10;
    }
    const p0 = (1 + rnd() % 100) / 100;
    out.push({ tool: TOOLS[rnd() % 4], size: 1 + rnd() % 24, opacity: rnd() % 3 ? 100 : 1 + rnd() % 100,
               color: rnd() % 3 === 0 ? rnd() % 0x1000000 : -1, layer: rnd() % 3 === 0 ? 1 : 0,
               clean: rnd() % 6 === 0, cancel: rnd() % 9 === 0, light: rnd() % 5 === 0,
               pts, p0, ramp: rnd() % 2 });
    if (tips) out[k].tip = rnd() % 4;
  }
  return out;
}

// A painter: a device with two layers (ids 7 and 8) and a SyncPeer whose sink collects its strokes.
function painter(author) {
  const p = makeDevice(1, W, H);
  p.layer.ID = 7;
  const top = { ID: 8, colorBuffer: new Uint32Array(W * H), opacity: 0x10000, canonicalOpacity: 0x10000, visible: true, locked: false,
                blend: p.blendOps.getBlendFunction(0) };
  p.doc.insertLayer(1, top);
  p.doc.setActiveLayer(p.layer);
  p.layers = [p.layer, top];
  GROUND(p.layer.colorBuffer);
  p.sync = new SyncPeer(p.device, layerOps(p), author);
  p.done = [];
  let cur = null;
  p.device.strokeSink = {
    begin(state, layer) { p.sync.beginLocal(layer); cur = { state, events: [], endDab: null, cancelled: false }; },
    events(ev) { cur.events.push(...ev); },
    end(endDab) { cur.endDab = endDab; p.done.push(p.sync.endLocal(cur)); cur = null; },
    cancel() { cur.cancelled = true; p.done.push(p.sync.endLocal(cur)); cur = null; },
  };
  return p;
}

// Layer actions for the test document: delete and restore a layer by id.
function layerOps(p) {
  return {
    apply(op) {
      const i = p.doc.layers.findIndex(l => l.ID === op.layerId);
      if (op.action !== 'delete' || i < 0 || p.doc.layers.length === 1) return null;
      const layer = p.doc.layers[i];
      p.doc.removeLayer(i);
      return { layer, index: i };
    },
    revert(e) { p.doc.insertLayer(e.index, e.layer); },
  };
}

function setup(s, p) {
  if (s.color >= 0) p.device.setBrushColor(s.color);
  if (s.clean) p.device.cleanBrush();
  p.device.setMixing(s.light ? 'light' : 'paint');
  if (s.tip !== undefined && (s.tool === PaintTool.BRUSH || s.tool === PaintTool.PENCIL)) p.device.setTip(s.tool, s.tip);
  p.device.setPaintTool(s.tool);
  p.device.opacity = s.opacity;
  p.doc.setActiveLayer(p.layers[s.layer || 0]);
}

const pressureOf = (s) => s.ramp ? (i) => Math.min(1, s.p0 + i * 0.07) : () => s.p0;

function paint(p, s) {
  setup(s, p);
  const pressure = pressureOf(s);
  if (s.cancel) {
    p.device.setBrushSize(s.tool, s.size);
    p.device.beginStroke(s.pts[0][0], s.pts[0][1], pressure(0), 'pen');
    s.pts.slice(1).forEach(([x, y], i) => p.device.moveStroke(x, y, pressure(i + 1)));
    p.device.cancelStroke();
  } else {
    stroke(p.device, s.tool, s.size, s.pts, pressure);
  }
  return p.done.shift();
}

// The canonical document: a fresh device applying `ops` in order (strokes, and deletes by id).
function reference(ops) {
  const r = painter('r');
  r.sync.detach();
  r.device.strokeSink = null;
  const ctx = r.device.createStrokeContext(r.device.maxBrushSize);
  for (const op of ops) {
    if (op.kind === 'layer') { layerOps(r).apply(op); continue; }
    const layer = r.doc.layers.find(l => l.ID === op.layerId);
    if (!layer || layer.locked) continue;
    ctx.aaBuffer.fill(0);
    r.device.remoteBegin(ctx, op.state, layer);
    r.device.remoteEvents(ctx, op.events);
    if (op.cancelled) r.device.remoteCancel(ctx); else r.device.remoteEnd(ctx, op.endDab);
  }
  return r;
}

const hashOf = (p) => documentHash(p.layers, p.layers.map(l => l.colorBuffer));
const equalDocs = (a, b) => hashOf(a) === hashOf(b);

// ── convergence ──────────────────────────────────────────────────────────────

function runConvergence(seed, N, tips = false) {
  const rnd = prng(seed);
  const a = painter('a'), b = painter('b');
  const host = new InMemoryHost(a.sync, b.sync);
  const as = randomStrokes(prng(rnd()), N, tips), bs = randomStrokes(prng(rnd()), N, tips);
  const canon = [];
  for (let k = 0; k < N; k++) {
    const aOp = paint(a, as[k]), bOp = paint(b, bs[k]);
    const order = rnd() % 2 ? [aOp, bOp] : [bOp, aOp];
    for (const op of order) { host.sequence(op); canon.push(op); }
    if (!equalDocs(a, b)) return { divergeAt: k };
  }
  return { divergeAt: equalDocs(a, reference(canon)) ? -1 : N, redraws: a.sync.redraws + b.sync.redraws };
}

describe('sync convergence (200 seeded runs, two layers)', () => {
  it('both painters equal the canonical document, and the redraw path is exercised', () => {
    let bad = null, redraws = 0;
    for (let s = 0; s < 200 && !bad; s++) {
      const r = runConvergence(1000 + s * 7, 8);
      redraws += r.redraws || 0;
      if (r.divergeAt >= 0) bad = `run ${s}, stroke ${r.divergeAt}`;
    }
    expect(bad).toBe(null);
    expect(redraws).toBeGreaterThan(0);
  });

  it('with shaped tips too (60 seeded runs): flats, filberts and the pencil\'s side turning with each stroke', () => {
    let bad = null, redraws = 0;
    for (let s = 0; s < 60 && !bad; s++) {
      const r = runConvergence(3000 + s * 7, 8, true);
      redraws += r.redraws || 0;
      if (r.divergeAt >= 0) bad = `run ${s}, stroke ${r.divergeAt}`;
    }
    expect(bad).toBe(null);
    expect(redraws).toBeGreaterThan(0);
  });
});

// ── the carry: what a recording leaves out ───────────────────────────────────

// A numbered stroke as a recording keeps it, read right after its recorder applied it: no footprint where it
// is the carry (recordingFile.js). `carryAll`: the known-bad control, every footprint left out as if carried.
const recorded = (op, carryAll) => (op.kind === 'stroke' && (op.carried || (carryAll && op.state.brushFootprint)))
  ? { ...op, carried: true, state: { ...op.state, brushFootprint: null } } : { ...op, carried: false };

// `a` records (it numbers and applies each operation first); `b` paints too, some of its strokes numbered while
// one of a's is being drawn. The brush is rarely cleaned, so that strokes carry paint from one to the next.
// A replay of the recorded operations alone, in order, must give the canonical document.
function runRecorded(seed, N, { carryAll = false, alone = false, tips = false } = {}) {
  const rnd = prng(seed);
  const a = painter('a'), b = painter('b'), r = painter('r');
  r.device.strokeSink = null;
  const keep = (s, k) => ({ ...s, color: k % 7 === 0 ? s.color : -1, clean: false });
  const as = randomStrokes(prng(rnd()), 4 * N, tips).map(keep), bs = randomStrokes(prng(rnd()), N, tips).map(keep);
  const canon = [], kept = [];
  const number = (op) => {
    op.seq = canon.length + 1;
    a.sync.applyNumbered(op);
    kept.push(recorded(op, carryAll));
    b.sync.applyNumbered(op);
    canon.push(op);
  };
  let ai = 0;
  for (let k = 0; k < N; k++) {
    for (let n = 1 + rnd() % 3; n > 0; n--) number(paint(a, as[ai++]));
    if (alone) continue;
    const bOp = paint(b, bs[k]);
    if (rnd() % 2) {
      number(bOp);
      continue;
    }
    const s = as[ai++];                       // b's stroke numbered while a draws
    setup(s, a);
    const pressure = pressureOf(s);
    a.device.setBrushSize(s.tool, s.size);
    a.device.beginStroke(s.pts[0][0], s.pts[0][1], pressure(0), 'pen');
    const half = Math.ceil(s.pts.length / 2);
    s.pts.slice(1, half).forEach(([x, y], i) => a.device.moveStroke(x, y, pressure(i + 1)));
    number(bOp);
    s.pts.slice(half).forEach(([x, y], i) => a.device.moveStroke(x, y, pressure(half + i)));
    if (s.cancel) a.device.cancelStroke(); else a.device.endStroke();
    number(a.done.shift());
  }
  for (const op of kept) r.sync.applyNumbered(op);
  const strokes = kept.filter(op => op.kind === 'stroke');
  // stored though alone: the first, and one after a cancelled stroke begun with a brush to clean (the carry
  // is then unknown: sync.js)
  const unknown = strokes.filter((op, i) => i === 0 || (strokes[i - 1].cancelled && !strokes[i - 1].state.brushFootprint && !strokes[i - 1].carried));
  return { equal: equalDocs(r, a) && equalDocs(r, reference(canon)) && equalDocs(a, b),
           carried: strokes.filter(op => op.carried).length, stored: strokes.filter(op => op.state.brushFootprint).length,
           storedUnknown: unknown.filter(op => op.state.brushFootprint).length, redraws: a.sync.redraws };
}

describe('the carry (a recording leaves out the footprints a replay gets from the stroke before)', () => {
  it('a replay of the recorded operations equals the canonical document (60 seeded runs)', () => {
    let bad = null, carried = 0, stored = 0, redraws = 0;
    for (let s = 0; s < 60 && !bad; s++) {
      const r = runRecorded(5000 + s * 11, 6);
      carried += r.carried; stored += r.stored; redraws += r.redraws;
      if (!r.equal) bad = `run ${s}`;
    }
    expect(bad).toBe(null);
    expect(carried, 'strokes recorded without their footprint').toBeGreaterThan(300);
    expect(stored, 'strokes whose footprint is not the carry (the other painter\'s came between)').toBeGreaterThan(300);
    expect(redraws, 'strokes painted again on the recorder (its carry then comes from the repaint)').toBeGreaterThan(0);
  });

  it('with shaped tips: a replay equals the canonical document, the carried footprints at the tips\' resting angle (30 seeded runs)', () => {
    let bad = null, carried = 0;
    for (let s = 0; s < 30 && !bad; s++) {
      const r = runRecorded(9000 + s * 11, 6, { tips: true });
      carried += r.carried;
      if (!r.equal) bad = `run ${s}`;
    }
    expect(bad).toBe(null);
    expect(carried).toBeGreaterThan(150);
  });

  it('painting alone, every footprint but the first is the carry', () => {
    let bad = null;
    for (let s = 0; s < 20 && !bad; s++) {
      const r = runRecorded(7000 + s * 13, 8, { alone: true });
      if (!r.equal || r.stored !== r.storedUnknown || r.carried === 0) bad = `run ${s}: ${JSON.stringify(r)}`;
    }
    expect(bad).toBe(null);
  });

  it('control: a recording leaving out every footprint (the other painter\'s strokes too) diverges', () => {
    let diverged = 0;
    for (let s = 0; s < 10; s++) if (!runRecorded(5000 + s * 11, 6, { carryAll: true }).equal) diverged++;
    expect(diverged).toBeGreaterThan(0);
  });
});

// ── a numbered operation arriving while a local stroke is drawn ──────────────

function midStroke(bPts, aPts, cancel = false) {
  const a = painter('a'), b = painter('b');
  const host = new InMemoryHost(a.sync, b.sync);
  const sA = { tool: PaintTool.BRUSH, size: 8, opacity: 100, color: 0xff0000, clean: true, pts: aPts, p0: 1 };
  const sB = { tool: PaintTool.BRUSH, size: 8, opacity: 100, color: 0x0000ff, clean: true, pts: bPts, p0: 1 };
  const bOp = paint(b, sB);
  setup(sA, a);
  a.device.setBrushSize(sA.tool, sA.size);
  a.device.beginStroke(aPts[0][0], aPts[0][1], 1, 'pen');
  a.device.moveStroke(aPts[1][0], aPts[1][1], 1);
  bOp.seq = ++host.seq;
  const appliedNow = a.sync.applyNumbered(bOp);
  b.sync.applyNumbered(bOp);
  aPts.slice(2).forEach(([x, y]) => a.device.moveStroke(x, y, 1));
  if (cancel) a.device.cancelStroke(); else a.device.endStroke();
  const aOp = a.done.shift();
  host.sequence(aOp);
  return { appliedNow, equal: equalDocs(a, b) && equalDocs(a, reference([bOp, aOp])) };
}

describe('a numbered stroke arriving during a local stroke', () => {
  it('overlapping what the local stroke already painted: waits for its end, then converges', () => {
    const r = midStroke([[0, 16], [40, 16]], [[2, 18], [30, 18], [60, 40]]);
    expect(r.appliedNow).toBe(false);
    expect(r.equal).toBe(true);
  });

  it('overlapping, and the local stroke then cancelled (a pinch): the cancel leaves the numbered stroke in place', () => {
    const r = midStroke([[0, 16], [40, 16]], [[2, 18], [30, 18], [60, 40]], true);
    expect(r.appliedNow).toBe(false);
    expect(r.equal).toBe(true);
  });

  it('elsewhere: applied at once, and the local stroke later crossing it still converges', () => {
    const r = midStroke([[50, 40], [60, 44]], [[2, 4], [10, 4], [56, 42]]);
    expect(r.appliedNow).toBe(true);
    expect(r.equal).toBe(true);
  });
});

// ── per-person undo ──────────────────────────────────────────────────────────

function undoScenario() {
  const a = painter('a'), b = painter('b');
  const host = new InMemoryHost(a.sync, b.sync);
  const line = (y, color, x0 = 0) => ({ tool: PaintTool.BRUSH, size: 10, opacity: 100, color, clean: true,
                                       pts: [[x0, y], [x0 + 50, y + 4]], p0: 1 });
  const a1 = paint(a, line(16, 0xff0000)); host.sequence(a1);
  const b1 = paint(b, line(18, 0x0000ff, 4)); host.sequence(b1);      // over a1
  const a2 = paint(a, line(30, 0x00ff00)); host.sequence(a2);
  return { a, b, host, a1, b1, a2 };
}

describe('per-person undo and redo (canonical log)', () => {
  it('undo my stroke from under theirs: both sides equal the document without it', () => {
    const { a, b, host, a1, b1, a2 } = undoScenario();
    expect(equalDocs(reference([b1, a2]), reference([a1, b1, a2]))).toBe(false);   // the undo has something to remove
    expect(a.sync.undoTarget()).toBe(a2.id);
    host.sequence({ kind: 'undo', id: a.sync.nextId(), target: a1.id });
    expect(equalDocs(a, b)).toBe(true);
    expect(equalDocs(a, reference([b1, a2]))).toBe(true);
    expect(a.sync.undoTarget()).toBe(a2.id);
  });

  it('redo puts it back: both sides equal the document with it', () => {
    const { a, b, host, a1, b1, a2 } = undoScenario();
    host.sequence({ kind: 'undo', id: a.sync.nextId(), target: a1.id });
    host.sequence({ kind: 'redo', id: a.sync.nextId(), target: a1.id });
    expect(equalDocs(a, b)).toBe(true);
    expect(equalDocs(a, reference([a1, b1, a2]))).toBe(true);
  });

  it('nobody can undo another person\'s operation', () => {
    const { a, b, host, a1, b1, a2 } = undoScenario();
    host.sequence({ kind: 'undo', id: b.sync.nextId(), target: a1.id });
    expect(equalDocs(a, reference([a1, b1, a2]))).toBe(true);
    expect(equalDocs(b, reference([a1, b1, a2]))).toBe(true);
  });

  it('undo while the other person has a tentative stroke over the same tiles still converges', () => {
    const { a, b, host, a1, b1, a2 } = undoScenario();
    const b2 = paint(b, { tool: PaintTool.BRUSH, size: 12, opacity: 100, color: 0x00ffff, clean: true, pts: [[0, 14], [50, 20]], p0: 1 });
    host.sequence({ kind: 'undo', id: a.sync.nextId(), target: a1.id });
    host.sequence(b2);
    expect(equalDocs(a, b)).toBe(true);
    expect(equalDocs(a, reference([b1, a2, b2]))).toBe(true);
  });

  it('the log keeps the last LOG_SIZE operations; older ones cannot be undone', () => {
    const a = painter('a'), b = painter('b');
    const host = new InMemoryHost(a.sync, b.sync);
    let first = null;
    for (let i = 0; i < LOG_SIZE + 2; i++) {
      const op = paint(a, { tool: PaintTool.PENCIL, size: 1, opacity: 100, color: i * 999, pts: [[i % W, 1], [i % W, 3]], p0: 1 });
      if (!first) first = op;
      host.sequence(op);
    }
    expect(a.sync.log.length).toBe(LOG_SIZE);
    expect(a.sync.canRedo(first.id)).toBe(false);
    host.sequence({ kind: 'undo', id: a.sync.nextId(), target: first.id });   // not in the log: ignored
    expect(equalDocs(a, b)).toBe(true);
  });

  it('a mark (a recording starts) empties every log: nothing before it can be undone', () => {
    const { a, b, host, a1, b1, a2 } = undoScenario();
    host.sequence({ kind: 'mark', id: a.sync.nextId() });
    expect(a.sync.log.length).toBe(0);
    expect(b.sync.log.length).toBe(0);
    expect(a.sync.undoTarget()).toBe(null);
    host.sequence({ kind: 'undo', id: a.sync.nextId(), target: a2.id });      // before the mark: ignored
    expect(equalDocs(a, b)).toBe(true);
    expect(equalDocs(a, reference([a1, b1, a2]))).toBe(true);
  });
});

// ── layer actions ────────────────────────────────────────────────────────────

describe('a stroke whose layer is deleted before it is numbered', () => {
  it('is dropped on both sides, its author is told, and undoing the delete keeps the canvases equal', () => {
    const a = painter('a'), b = painter('b');
    const host = new InMemoryHost(a.sync, b.sync);
    let dropped = 0;
    a.sync.onDropped = () => dropped++;
    const s = { tool: PaintTool.BRUSH, size: 8, opacity: 100, color: 0xff00ff, clean: true, layer: 1, pts: [[5, 5], [30, 20]], p0: 1 };
    const aOp = paint(a, s);
    const del = { kind: 'layer', action: 'delete', layerId: 8, id: b.sync.nextId() };
    host.sequence(del);
    host.sequence(aOp);
    expect(dropped).toBe(1);
    expect(a.doc.layers.length).toBe(1);
    expect(equalDocs({ layers: a.doc.layers }, { layers: b.doc.layers })).toBe(true);
    host.sequence({ kind: 'undo', id: b.sync.nextId(), target: del.id });
    expect(a.doc.layers.length).toBe(2);
    expect(equalDocs(a, b)).toBe(true);
  });
});

// ── controls (must diverge) ──────────────────────────────────────────────────

function applyRemote(p, ctx, op) {
  ctx.aaBuffer.fill(0);
  p.device.remoteBegin(ctx, op.state, p.layers[0]);
  p.device.remoteEvents(ctx, op.events);
  if (op.cancelled) p.device.remoteCancel(ctx); else p.device.remoteEnd(ctx, op.endDab);
}

describe('sync controls (must diverge)', () => {
  it('control: arrival order, no journal — diverges on tile overlap', () => {
    let diverged = false;
    for (let s = 0; s < 200 && !diverged; s++) {
      const rnd = prng(1000 + s * 7);
      const a = painter('a'), b = painter('b');
      a.sync.detach(); b.sync.detach();
      const ca = a.device.createStrokeContext(a.device.maxBrushSize), cb = b.device.createStrokeContext(b.device.maxBrushSize);
      const as = randomStrokes(prng(rnd()), 8), bs = randomStrokes(prng(rnd()), 8);
      for (let k = 0; k < 8 && !diverged; k++) {
        as[k].layer = bs[k].layer = 0;
        const aOp = paint(a, as[k]), bOp = paint(b, bs[k]);
        applyRemote(b, cb, aOp); applyRemote(a, ca, bOp);
        diverged = !equalDocs(a, b);
      }
    }
    expect(diverged).toBe(true);
  });

  it('control: applying a numbered stroke mid-stroke without deferral diverges', () => {
    const a = painter('a'), b = painter('b');
    const sB = { tool: PaintTool.BRUSH, size: 8, opacity: 100, color: 0x0000ff, clean: true, pts: [[0, 16], [40, 16]], p0: 1 };
    const bOp = paint(b, sB);
    setup({ ...sB, color: 0xff0000 }, a);
    a.device.setBrushSize(PaintTool.BRUSH, 8);
    a.device.beginStroke(2, 18, 1, 'pen');
    a.device.moveStroke(30, 18, 1);
    applyRemote(a, a.device.createStrokeContext(a.device.maxBrushSize), bOp);   // bypasses the sequencer
    a.device.moveStroke(60, 40, 1);
    a.device.endStroke();
    const aOp = a.done.shift();
    expect(equalDocs(a, reference([bOp, aOp]))).toBe(false);
  });
});

// ── wire format ──────────────────────────────────────────────────────────────

describe('wire format', () => {
  it('round-trips tiles and the brush footprint exactly', () => {
    const a = painter('a');
    const op = paint(a, { tool: PaintTool.BRUSH, size: 9, opacity: 100, color: 0x123456, pts: [[3, 3], [40, 30]], p0: 0.7 });
    const back = unwire(JSON.parse(JSON.stringify(wire(op))));
    expect([...back.tiles]).toEqual([...op.tiles]);
    expect(back.state.brushFootprint).toEqual(op.state.brushFootprint);
    expect(back.events).toEqual(op.events);
  });
});

// ── TileJournal ──────────────────────────────────────────────────────────────

describe('TileJournal unit', () => {
  it('captures a tile before its first write only', () => {
    const buf = new Uint32Array(64 * 64).fill(0xdeadbeef);
    const j = new TileJournal(64, 64);
    j.touch(buf, 0, 0, 32, 32, 'a:0');
    buf.fill(0xfeedface);
    j.touch(buf, 0, 0, 32, 32, 'a:0');
    j.restore(buf);
    expect(buf[0]).toBe(0xdeadbeef);
  });

  it('take removes only that operation\'s entries and returns its before-images', () => {
    const buf = new Uint32Array(64 * 64).fill(0xaaaa);
    const j = new TileJournal(64, 64);
    j.touch(buf, 0, 0, 32, 32, 'a:0');
    buf.fill(0xbbbb);
    j.touch(buf, 32, 0, 64, 32, 'b:0');
    const taken = j.take('a:0');
    expect(taken.length).toBe(1);
    expect(taken[0].px[0]).toBe(0xaaaa);
    expect(j.size).toBe(1);
  });
});

// ── the access op and reject ───────────────────────────────────────────────

describe('access op and reject', () => {
  const sq = (y, color, x0 = 0) => ({ tool: PaintTool.BRUSH, size: 10, opacity: 100, color, clean: true,
                                      pts: [[x0, y], [x0 + 50, y + 4]], p0: 1 });

  it('an access op is numbered as a no-op log entry on every device and cannot be undone', () => {
    const { a, b, host, a1, b1, a2 } = undoScenario();
    const h0 = hashOf(a);
    const acc = { kind: 'access', id: a.sync.nextId(), level: 'ro' };
    host.sequence(acc);
    expect(hashOf(a)).toBe(h0);
    expect(a.sync.log.length).toBe(4);
    expect(b.sync.log.length).toBe(4);
    expect(a.sync.log[3]).toMatchObject({ op: acc, effect: null, undone: false });
    expect(a.sync.undoTarget()).toBe(a2.id);            // skips its own access op
    host.sequence({ kind: 'undo', id: a.sync.nextId(), target: acc.id });
    expect(a.sync.log[3].undone).toBe(false);
    host.sequence({ kind: 'undo', id: a.sync.nextId(), target: a1.id });   // from under the access entry
    expect(equalDocs(a, b)).toBe(true);
    expect(equalDocs(a, reference([b1, a2]))).toBe(true);
  });

  it('reject removes a tentative stroke from under the others and from under a numbered one', () => {
    const a = painter('a'), b = painter('b');
    const host = new InMemoryHost(a.sync, b.sync);
    const a1 = paint(a, sq(10, 0xff0000));
    const a2 = paint(a, sq(14, 0x00ff00, 6));           // over a1
    const b1 = paint(b, sq(12, 0x0000ff, 3));
    host.sequence(b1);
    expect(a.sync.reject(a1.id)).toBe(true);
    expect(a.sync.pending.map(p => p.id)).toEqual([a2.id]);
    host.sequence(a2);
    expect(equalDocs(a, b)).toBe(true);
    expect(equalDocs(a, reference([b1, a2]))).toBe(true);
    expect(a.sync.reject('a:999')).toBe(false);         // not pending: nothing to do
  });

  it('reject during a local stroke waits for its end, in order with the deferred numbered ops', () => {
    const a = painter('a'), b = painter('b');
    const host = new InMemoryHost(a.sync, b.sync);
    const a1 = paint(a, sq(16, 0xff0000));
    const bOp = paint(b, sq(18, 0x0000ff, 2));
    setup(sq(20, 0x00ffff), a);
    a.device.setBrushSize(PaintTool.BRUSH, 10);
    a.device.beginStroke(0, 20, 1, 'pen');
    a.device.moveStroke(30, 20, 1);
    bOp.seq = ++host.seq;
    expect(a.sync.applyNumbered(bOp)).toBe(false);      // overlaps the stroke being drawn: deferred
    b.sync.applyNumbered(bOp);
    expect(a.sync.reject(a1.id)).toBe(false);           // deferred too
    expect(a.sync.clean).toBe(false);
    a.device.moveStroke(60, 30, 1);
    a.device.endStroke();
    const a2 = a.done.shift();
    expect(a.sync.pending.map(p => p.id)).toEqual([a2.id]);
    host.sequence(a2);
    expect(a.sync.clean).toBe(true);
    expect(equalDocs(a, b)).toBe(true);
    expect(equalDocs(a, reference([bOp, a2]))).toBe(true);
  });

  it('control: a dropped stroke left in place (no reject) diverges', () => {
    const a = painter('a'), b = painter('b');
    const host = new InMemoryHost(a.sync, b.sync);
    paint(a, sq(10, 0xff0000));
    const b1 = paint(b, sq(12, 0x0000ff, 3));
    host.sequence(b1);
    expect(equalDocs(a, reference([b1]))).toBe(false);
  });
});
