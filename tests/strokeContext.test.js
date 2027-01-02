// Painter contexts and stroke events (collaborative painting, step S1): a stroke captured from one
// device replays on another to the same pixels and the same brush state; another painter's stroke can
// stream in while the local painter paints, without either disturbing the other; and the write hook
// sees every tile before a stroke changes it.
import { describe, it, expect } from 'vitest';
import { PaintTool } from '../js/tools/paintTools.js';
import { makeDevice, stroke } from './helpers.js';
import { StrokeEvent } from '../js/device.js';
import { Tip } from '../js/rendering/brushMask.js';

const W = 160, H = 120;
const TOOLS = [PaintTool.BRUSH, PaintTool.PENCIL, PaintTool.ERASER, PaintTool.KNIFE];
const GROUND = (px) => { for (let i = 0; i < px.length; i++) px[i] = [0xff1e14dc, 0xff00d7ff, 0xffc83c1e, 0, 0x80406080][Math.floor((i % W) / 20) % 5]; };

function captureSink() {
  return {
    strokes: [], cur: null,
    begin(state) { this.cur = { state, events: [], endDab: null, cancelled: false }; },
    events(ev) { this.cur.events.push(...ev); },
    end(endDab) { this.cur.endDab = endDab; this.strokes.push(this.cur); this.cur = null; },
    cancel() { this.cur.cancelled = true; this.strokes.push(this.cur); this.cur = null; },
  };
}

// Random strokes with every tool, pen pressure, colour and tool changes, cleaning and cancels.
function randomStrokes(seed, n) {
  const rnd = (k) => { seed = (seed * 1103515245 + 12345) & 0x7fffffff; return (seed >>> 8) % k; };
  const out = [];
  for (let k = 0; k < n; k++) {
    const pts = [];
    let x = rnd(W + 40) - 20, y = rnd(H + 40) - 20;
    for (let i = 0, m = 1 + rnd(9); i < m; i++) { pts.push([x + rnd(100) / 100, y + rnd(100) / 100]); x += rnd(41) - 20; y += rnd(41) - 20; }
    out.push({ tool: TOOLS[rnd(4)], size: 1 + rnd(48), opacity: rnd(3) ? 100 : 1 + rnd(100), color: rnd(3) === 0 ? rnd(0x1000000) : -1,
               clean: rnd(6) === 0, cancel: rnd(9) === 0, light: rnd(5) === 0, pts, p0: (1 + rnd(100)) / 100, ramp: rnd(2) });
  }
  return out;
}

function paint(device, s) {
  if (s.color >= 0) device.setBrushColor(s.color);
  if (s.clean) device.cleanBrush();
  device.setMixing(s.light ? 'light' : 'paint');
  device.setPaintTool(s.tool);
  device.opacity = s.opacity;
  const pressure = s.ramp ? (i) => Math.min(1, s.p0 + i * 0.07) : () => s.p0;
  if (s.cancel) {
    device.setBrushSize(s.tool, s.size);
    device.beginStroke(s.pts[0][0], s.pts[0][1], pressure(0), 'pen');
    s.pts.slice(1).forEach(([x, y], i) => device.moveStroke(x, y, pressure(i + 1)));
    device.cancelStroke();
  } else {
    stroke(device, s.tool, s.size, s.pts, pressure);
  }
}

const same = (a, b) => a.length === b.length && a.every((v, i) => v === b[i]);
const sameBrush = (a, b) => a.cbrushSize === b.cbrushSize && same(a.footprint, b.footprint);

function addLayer(made, index) {
  const layer = { colorBuffer: new Uint32Array(W * H), opacity: 0x10000, visible: true, locked: false,
                  blend: made.blendOps.getBlendFunction(0) };
  made.doc.insertLayer(index, layer);
  return layer;
}

describe('stroke capture and replay', () => {
  for (const dpr of [1, 2]) {
    for (const spacing of [true, false]) {
      it(`replays to identical pixels and brush state (dpr ${dpr}, spacing ${spacing})`, () => {
        const a = makeDevice(dpr, W, H), b = makeDevice(1, W, H);       // the replaying screen's own DPR does not matter
        a.device.dabSpacing = spacing;
        GROUND(a.layer.colorBuffer); GROUND(b.layer.colorBuffer);
        const sink = captureSink();
        a.device.strokeSink = sink;
        const ctx = b.device.createStrokeContext(a.device.maxBrushSize);
        b.device.importBrushState(ctx, a.device.exportBrushState(a.device.localContext));
        let bad = -1, clean = 0;
        randomStrokes(17 + dpr * 3 + (spacing ? 1 : 0), 120).forEach((s, k) => {
          paint(a.device, s);
          const got = sink.strokes.shift();
          if (!got.state.brushFootprint) clean++;
          b.device.remoteBegin(ctx, got.state, b.layer);
          b.device.remoteEvents(ctx, got.events);
          if (got.cancelled) b.device.remoteCancel(ctx); else b.device.remoteEnd(ctx, got.endDab);
          if (bad < 0 && (!same(a.layer.colorBuffer, b.layer.colorBuffer) ||
                          !sameBrush(a.device.exportBrushState(a.device.localContext), b.device.exportBrushState(ctx)))) bad = k;
        });
        expect(bad, 'first stroke that differs').toBe(-1);
        expect(clean, 'strokes begun with a brush to clean (no footprint sent)').toBeGreaterThan(10);
      });
    }
  }

  it('the pencil draws in its own grey whatever the brush colour; its grey, set before or during a stroke, replays exactly', () => {
    const a = makeDevice(1, W, H), b = makeDevice(1, W, H);
    GROUND(a.layer.colorBuffer); GROUND(b.layer.colorBuffer);
    const sink = captureSink();
    a.device.strokeSink = sink;
    const ctx = b.device.createStrokeContext(a.device.maxBrushSize);
    const replay = () => {
      const got = sink.strokes.shift();
      b.device.remoteBegin(ctx, got.state, b.layer);
      b.device.remoteEvents(ctx, got.events);
      b.device.remoteEnd(ctx, got.endDab);
      return got;
    };
    a.device.setBrushColor(0xff0000);
    a.device.setPencilColor(0x36373b);
    a.device.opacity = 100;
    stroke(a.device, PaintTool.PENCIL, 12, [[10, 30], [70, 30]], () => 0.5);
    expect(a.layer.colorBuffer[40 + 30 * W]).toBe(0xff3b3736);       // ABGR: the grey, not the red
    expect(replay().state.pencilColor).toBe(0x3b3736);
    a.device.setPaintTool(PaintTool.PENCIL); a.device.setBrushSize(PaintTool.PENCIL, 12);
    a.device.beginStroke(10, 80, 0.5, 'pen');
    a.device.moveStroke(60, 80, 0.5);
    a.device.setPencilColor(0x76787e);                                 // another pencil picked mid-stroke
    a.device.moveStroke(120, 80, 0.5);
    a.device.endStroke();
    expect(a.layer.colorBuffer[30 + 80 * W]).toBe(0xff3b3736);
    expect(a.layer.colorBuffer[110 + 80 * W]).toBe(0xff7e7876);
    const got = replay();
    const tags = [];
    for (let i = 0; i < got.events.length;) { tags.push(got.events[i]); i += got.events[i] === StrokeEvent.CLEAN ? 2 : got.events[i] === StrokeEvent.STATE ? 9 : 5; }
    expect(tags).toEqual([StrokeEvent.SAMPLE, StrokeEvent.SAMPLE, StrokeEvent.STATE, StrokeEvent.SAMPLE]);
    expect(got.events.slice(-14, -5)).toEqual([StrokeEvent.STATE, PaintTool.PENCIL, a.device.brushColor, 0, a.device.blending, 0x7e7876,
                                               50, 0, 0]);  // the HB pencil's grain, edge and (round) tip
    expect(same(a.layer.colorBuffer, b.layer.colorBuffer)).toBe(true);
  });

  it('grain and soft edges (presets phase 2) replay exactly: the stroke state and STATE events carry them, changes mid-stroke included', () => {
    for (const dpr of [1, 2]) {
      const a = makeDevice(dpr, W, H), b = makeDevice(1, W, H);
      GROUND(a.layer.colorBuffer); GROUND(b.layer.colorBuffer);
      const sink = captureSink();
      a.device.strokeSink = sink;
      const ctx = b.device.createStrokeContext(a.device.maxBrushSize);
      let seed = 4049 + dpr;
      const rnd = (k) => { seed = (seed * 1103515245 + 12345) & 0x7fffffff; return (seed >>> 8) % k; };
      const LEVELS = [0, 25, 50, 75, 100];
      let bad = -1, textured = 0, midway = 0;
      for (let k = 0; k < 90; k++) {
        const d = a.device, tool = [PaintTool.BRUSH, PaintTool.PENCIL, PaintTool.KNIFE][rnd(3)];
        for (const t of [PaintTool.BRUSH, PaintTool.PENCIL]) { d.setGrain(t, LEVELS[rnd(5)]); d.setEdge(t, rnd(2) ? 0 : LEVELS[rnd(5)]); }
        if (rnd(3) === 0) d.setBrushColor(rnd(0x1000000));
        d.setPaintTool(tool); d.setBrushSize(tool, 2 + rnd(40)); d.opacity = 20 + rnd(81);
        const p0 = rnd(60) / 100, pts = [];
        let x = rnd(W), y = rnd(H);
        for (let i = 0, m = 3 + rnd(6); i < m; i++) { pts.push([x, y]); x += rnd(41) - 20; y += rnd(41) - 20; }
        const atBegin = tool === PaintTool.KNIFE ? [0, 0] : [d.getGrain(tool), d.getEdge(tool)];
        d.beginStroke(pts[0][0], pts[0][1], p0, 'pen');
        pts.slice(1).forEach(([px, py], i) => {
          if (i === 1 && rnd(2)) {                                            // a change mid-stroke: grain, edge or tool
            const what = rnd(3), other = tool === PaintTool.BRUSH ? PaintTool.PENCIL : PaintTool.BRUSH;
            if (what === 0) d.setGrain(d.paintTool, LEVELS[rnd(5)]);
            else if (what === 1) d.setEdge(d.paintTool, LEVELS[rnd(5)]);
            else d.setPaintTool(other);
            midway++;
          }
          d.moveStroke(px, py, Math.min(1, p0 + i * 0.05));
        });
        d.endStroke();
        const got = sink.strokes.shift();
        expect([got.state.grain, got.state.edge]).toEqual(atBegin);
        if (got.state.grain || got.state.edge) textured++;
        b.device.replayStroke(ctx, { state: got.state, layer: b.layer, events: got.events, endDab: got.endDab });
        if (bad < 0 && !same(a.layer.colorBuffer, b.layer.colorBuffer)) bad = k;
      }
      expect(bad, `dpr ${dpr}: first stroke that differs`).toBe(-1);
      expect(textured).toBeGreaterThan(30);
      expect(midway).toBeGreaterThan(20);
    }
  });

  it('shaped tips (presets phase 3) replay exactly: the stroke state and STATE events carry the tip, the tip turns the same, changes mid-stroke included', () => {
    for (const dpr of [1, 2]) {
      const a = makeDevice(dpr, W, H), b = makeDevice(1, W, H);
      GROUND(a.layer.colorBuffer); GROUND(b.layer.colorBuffer);
      const sink = captureSink();
      a.device.strokeSink = sink;
      const ctx = b.device.createStrokeContext(a.device.maxBrushSize);
      let seed = 7121 + dpr;
      const rnd = (k) => { seed = (seed * 1103515245 + 12345) & 0x7fffffff; return (seed >>> 8) % k; };
      const TIPS = [Tip.ROUND, Tip.FLAT, Tip.FILBERT, Tip.SIDE];
      let bad = -1, shaped = 0, midway = 0;
      for (let k = 0; k < 90; k++) {
        const d = a.device, tool = [PaintTool.BRUSH, PaintTool.BRUSH, PaintTool.PENCIL, PaintTool.KNIFE][rnd(4)];
        for (const t of [PaintTool.BRUSH, PaintTool.PENCIL]) { d.setTip(t, TIPS[rnd(4)]); d.setGrain(t, rnd(3) ? 0 : 50); d.setEdge(t, rnd(2) ? 0 : 25); }
        if (rnd(3) === 0) d.setBrushColor(rnd(0x1000000));
        if (rnd(4) === 0) d.setBlending(rnd(30));
        d.setPaintTool(tool); d.setBrushSize(tool, 2 + rnd(40)); d.opacity = 20 + rnd(81);
        const p0 = rnd(60) / 100, pts = [];
        let x = rnd(W), y = rnd(H);
        for (let i = 0, m = 3 + rnd(8); i < m; i++) { pts.push([x + rnd(100) / 100, y + rnd(100) / 100]); if (rnd(5)) { x += rnd(41) - 20; y += rnd(41) - 20; } }
        const atBegin = tool === PaintTool.KNIFE ? 0 : d.getTip(tool);
        d.beginStroke(pts[0][0], pts[0][1], p0, 'pen');
        pts.slice(1).forEach(([px, py], i) => {
          if (i === 2 && rnd(3) === 0) {                                      // another tip picked mid-stroke
            d.setTip(d.paintTool, TIPS[rnd(4)]);
            midway++;
          }
          d.moveStroke(px, py, Math.min(1, p0 + i * 0.05));
        });
        if (rnd(8) === 0) d.cancelStroke(); else d.endStroke();
        const got = sink.strokes.shift();
        expect(got.state.tip).toBe(atBegin);
        if (got.state.tip) shaped++;
        if (got.cancelled) {
          b.device.remoteBegin(ctx, got.state, b.layer);
          b.device.remoteEvents(ctx, got.events);
          b.device.remoteCancel(ctx);
        } else {
          b.device.replayStroke(ctx, { state: got.state, layer: b.layer, events: got.events, endDab: got.endDab });
        }
        if (bad < 0 && !same(a.layer.colorBuffer, b.layer.colorBuffer)) bad = k;
        // and the brush that carries to the next stroke (its footprint back at the tip's resting angle)
        const fa = a.device.exportBrushState(a.device.localContext), fb = b.device.exportBrushState(ctx);
        if (bad < 0 && (fa.cbrushSize !== fb.cbrushSize || !same(fa.footprint, fb.footprint))) bad = 1000 + k;
      }
      expect(bad, `dpr ${dpr}: first stroke that differs`).toBe(-1);
      expect(shaped).toBeGreaterThan(30);
      expect(midway).toBeGreaterThan(10);
    }
  });

  it('a stroke writes its per-stroke record (aaBuffer) only in the tiles it marks: clearing those clears it all', () => {
    const a = makeDevice(2, W, H), b = makeDevice(1, W, H);
    GROUND(a.layer.colorBuffer); GROUND(b.layer.colorBuffer);
    const sink = captureSink();
    a.device.strokeSink = sink;
    const ctx = b.device.createStrokeContext(a.device.maxBrushSize);
    let written = 0;
    randomStrokes(4242, 150).forEach((s, k) => {
      paint(a.device, s);
      const got = sink.strokes.shift();
      b.device.remoteBegin(ctx, got.state, b.layer);
      b.device.remoteEvents(ctx, got.events);
      if (got.cancelled) b.device.remoteCancel(ctx); else b.device.remoteEnd(ctx, got.endDab);
      if (ctx.aaBuffer.some(v => v !== 0)) written++;
      ctx.recorder.clearLast(ctx.aaBuffer);
      expect(ctx.aaBuffer.findIndex(v => v !== 0), `stroke ${k}`).toBe(-1);
    });
    expect(written).toBeGreaterThan(100);
  });

  it('emits a sample per pointer sample, cleaning and mid-stroke colour changes', () => {
    const a = makeDevice(1, W, H), sink = captureSink();
    a.device.strokeSink = sink;
    a.device.cleanBrush();
    a.device.setPaintTool(PaintTool.PENCIL);
    a.device.setPaintTool(PaintTool.BRUSH);
    a.device.setBrushSize(PaintTool.BRUSH, 10);
    a.device.beginStroke(10, 10, 0.5, 'pen');
    a.device.moveStroke(20, 10, 0.5);
    a.device.setBrushColor(0x00ff00);
    a.device.moveStroke(30, 10, 0.5);
    a.device.endStroke();
    const ev = sink.strokes[0].events;
    const ops = [];
    for (let i = 0; i < ev.length;) { ops.push(ev[i]); i += ev[i] === StrokeEvent.CLEAN ? 2 : ev[i] === StrokeEvent.STATE ? 9 : 5; }
    // a colour change cleans the brush to the new colour at the next sample
    expect(ops).toEqual([StrokeEvent.CLEAN, StrokeEvent.SAMPLE, StrokeEvent.SAMPLE, StrokeEvent.STATE, StrokeEvent.CLEAN, StrokeEvent.SAMPLE]);
    expect(sink.strokes[0].endDab).toBe(true);
  });

  it('a brush cleaned at its first sample sends no footprint; a brush carrying paint sends it', () => {
    const a = makeDevice(1, W, H), sink = captureSink();
    GROUND(a.layer.colorBuffer);
    a.device.strokeSink = sink;
    a.device.setBrushColor(0x2040c0);                     // a new colour: cleaned at the first sample
    stroke(a.device, PaintTool.BRUSH, 16, [[10, 60], [80, 60]], () => 0.5);
    stroke(a.device, PaintTool.BRUSH, 16, [[90, 60], [150, 60]], () => 0.5);      // the same paint, carried
    a.device.cleanBrush();
    stroke(a.device, PaintTool.BRUSH, 16, [[10, 90], [80, 90]], () => 0.5);
    a.device.cleanBrush();                                // pending for the brush: the pencil does not clean it
    stroke(a.device, PaintTool.PENCIL, 4, [[10, 20], [80, 20]], () => 0.5);
    const fp = sink.strokes.map(s => s.state.brushFootprint);
    expect(fp[0]).toBe(null);
    expect(fp[1]).toBeInstanceOf(Float32Array);
    expect(fp[1].some(v => v !== fp[1][0])).toBe(true);  // it carries what the first stroke picked up
    expect(fp[2]).toBe(null);
    expect(fp[3]).toBeInstanceOf(Float32Array);
  });
});

describe('two painters at once', () => {
  it('a stroke streaming in on another layer leaves the local stroke as it would be alone, and the other way round', () => {
    // A: the other painter, alone. C: the local painter, alone. B: both at once, interleaved.
    const a = makeDevice(2, W, H), c = makeDevice(1, W, H), b = makeDevice(1, W, H);
    for (const m of [a, b, c]) GROUND(m.layer.colorBuffer);
    const bTop = addLayer(b, 1);
    GROUND(bTop.colorBuffer);
    const sink = captureSink();
    a.device.strokeSink = sink;
    const ctx = b.device.createStrokeContext(a.device.maxBrushSize);
    b.device.importBrushState(ctx, a.device.exportBrushState(a.device.localContext));
    const theirs = randomStrokes(5, 40), mine = randomStrokes(9, 40);
    let bad = -1;
    for (let k = 0; k < 40; k++) {
      paint(a.device, theirs[k]);
      const got = sink.strokes.shift();
      paint(c.device, mine[k]);
      // B: the local stroke's samples alternate with chunks of the other painter's events
      const s = mine[k];
      if (s.color >= 0) b.device.setBrushColor(s.color);           // as paint() does for C
      if (s.clean) b.device.cleanBrush();
      b.device.setMixing(s.light ? 'light' : 'paint'); b.device.setPaintTool(s.tool); b.device.opacity = s.opacity;
      b.device.setBrushSize(s.tool, s.size);
      const pressure = s.ramp ? (i) => Math.min(1, s.p0 + i * 0.07) : () => s.p0;
      b.device.remoteBegin(ctx, got.state, bTop);
      b.device.beginStroke(s.pts[0][0], s.pts[0][1], pressure(0), 'pen');
      const chunks = [];
      for (let i = 0; i < got.events.length;) { const n = got.events[i] === StrokeEvent.CLEAN ? 2 : 5; chunks.push(got.events.slice(i, i + n)); i += n; }
      const steps = Math.max(chunks.length, s.pts.length);
      for (let i = 0; i < steps; i++) {
        if (i < chunks.length) b.device.remoteEvents(ctx, chunks[i]);
        if (i + 1 < s.pts.length) b.device.moveStroke(s.pts[i + 1][0], s.pts[i + 1][1], pressure(i + 1));
      }
      if (s.cancel) b.device.cancelStroke(); else b.device.endStroke();
      if (got.cancelled) b.device.remoteCancel(ctx); else b.device.remoteEnd(ctx, got.endDab);
      if (bad < 0 && (!same(b.layer.colorBuffer, c.layer.colorBuffer) || !same(bTop.colorBuffer, a.layer.colorBuffer))) bad = k;
    }
    expect(bad, 'first stroke pair that differs').toBe(-1);
  });

  it('another painter on a layer below the active one keeps the cached composite below it current', () => {
    const a = makeDevice(1, W, H), b = makeDevice(1, W, H);
    const top = addLayer(b, 1);
    b.doc.setActiveLayer(top);
    b.device.present(0, 0, W, H);
    const sink = captureSink();
    a.device.strokeSink = sink;
    const ctx = b.device.createStrokeContext(a.device.maxBrushSize);
    let stale = 0;
    for (const s of randomStrokes(3, 12)) {
      paint(a.device, s);
      const got = sink.strokes.shift();
      b.device.remoteBegin(ctx, got.state, b.layer);
      b.device.remoteEvents(ctx, got.events);
      // mid-stroke (a stroke's end invalidates the cache anyway): what the screen shows below the active layer
      if (b.device.backBufferValid) {
        const cached = b.device.backBuffer.slice();
        b.device.updateBackBuffer();
        if (!same(cached, b.device.backBuffer)) stale++;
      }
      if (got.cancelled) b.device.remoteCancel(ctx); else b.device.remoteEnd(ctx, got.endDab);
    }
    expect(stale, 'strokes that left the cached composite stale').toBe(0);
  });
});

describe('write hook', () => {
  it('sees every tile before a stroke first writes it: restoring what it saw undoes the stroke exactly', () => {
    const m = makeDevice(2, W, H);
    GROUND(m.layer.colorBuffer);
    let saved = null;
    m.device.writeHook = (layer, x0, y0, x1, y1) => {
      for (let ty = y0 >> 5; ty <= (y1 - 1) >> 5; ty++) for (let tx = x0 >> 5; tx <= (x1 - 1) >> 5; tx++) {
        const key = tx + ty * 64;
        if (saved.has(key)) continue;
        const tile = [];
        for (let y = ty * 32; y < Math.min(ty * 32 + 32, H); y++) tile.push(layer.colorBuffer.slice(y * W + tx * 32, y * W + Math.min(tx * 32 + 32, W)));
        saved.set(key, { tx, ty, tile });
      }
    };
    let bad = -1;
    randomStrokes(23, 150).forEach((s, k) => {
      if (s.cancel) return;
      saved = new Map();
      const before = m.layer.colorBuffer.slice();
      paint(m.device, s);
      for (const { tx, ty, tile } of saved.values()) tile.forEach((row, r) => m.layer.colorBuffer.set(row, (ty * 32 + r) * W + tx * 32));
      if (bad < 0 && !same(before, m.layer.colorBuffer)) bad = k;
    });
    expect(bad, 'first stroke not undone').toBe(-1);
  });
});
