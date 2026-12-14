import { describe, it, expect } from 'vitest';
import { BlendOps } from '../js/rendering/blendOps.js';
import { composite } from '../js/rendering/composite.js';
import { computeOccupancy } from '../js/tileUndo.js';
import { PaintTool } from '../js/tools/paintTools.js';
import { setupPanel, stroke } from './helpers.js';

const ops = new BlendOps(); ops.init();

describe('tile-skipping compositor (1.5)', () => {
  it('equals blending every layer over the whole rect, for sparse layers, any rect, in place or not', () => {
    let seed = 31; const rnd = (n) => { seed = (seed * 1103515245 + 12345) & 0x7fffffff; return seed % n; };
    const W = 150, H = 110;
    const premul = (a) => ((a << 24) | (rnd(a + 1) << 16) | (rnd(a + 1) << 8) | rnd(a + 1)) >>> 0;
    for (let t = 0; t < 150; t++) {
      const layers = [];
      for (let l = 0, n = 1 + rnd(4); l < n; l++) {
        const buf = new Uint32Array(W * H);
        for (let k = 0, blobs = rnd(5); k < blobs; k++) {               // a few opaque-ish blobs, rest transparent
          const bx = rnd(W), by = rnd(H), bw = 1 + rnd(40), bh = 1 + rnd(40);
          for (let y = by; y < Math.min(H, by + bh); y++) for (let x = bx; x < Math.min(W, bx + bw); x++) buf[x + y * W] = premul(rnd(256));
        }
        const mode = rnd(12);
        layers.push({ colorBuffer: buf, tiles: computeOccupancy(buf, W, H), visible: rnd(5) > 0, opacity: [0, 0x10000, rnd(0x10001)][rnd(3)], blend: ops.getBlendFunction(mode) });
      }
      const base = new Uint32Array(W * H).map(() => premul(255));
      const x0 = rnd(W), y0 = rnd(H), x1 = x0 + 1 + rnd(W - x0), y1 = y0 + 1 + rnd(H - y0);
      // reference: every visible layer over the whole rect, no skipping
      const ref = base.slice();
      for (const l of layers) if (l.visible && l.opacity > 0) l.blend(ref, ref, l.colorBuffer, l.opacity, W, x0, y0, x1, y1);
      const inPlace = rnd(2) === 0;
      const out = inPlace ? base.slice() : new Uint32Array(W * H).fill(0xdeadbeef);
      composite(layers, 0, layers.length, out, inPlace ? out : base, W, x0, y0, x1, y1);
      let bad = -1;
      for (let y = y0; y < y1 && bad < 0; y++) for (let x = x0; x < x1; x++) if (out[x + y * W] !== ref[x + y * W]) { bad = x + y * W; break; }
      expect(bad, `case ${t}`).toBe(-1);
    }
  });

  // CPU-bound by design (random strokes, undo, redo, merge); 5 s is too tight on a loaded machine
  it('occupancy stays conservative across strokes, undo, redo and merge', () => {
    const W = 160, H = 120;
    const s = setupPanel(3, W, H);
    const { lp, history, device, doc } = s;
    let seed = 5; const rnd = (n) => { seed = (seed * 1103515245 + 12345) & 0x7fffffff; return seed % n; };
    device.toCanvasCoords = (x, y) => ({ x, y });
    device.initPaintTools();
    Object.assign(globalThis.app, { cleanBrushTool: { isDirty() {} }, colorPicker: {} });
    device.opacity = 100;
    const check = () => {
      for (const l of doc.layers) {
        const tilesX = (W + 31) >> 5;
        for (let i = 0; i < W * H; i++) if (l.colorBuffer[i] !== 0) expect(l.tiles[((i % W) >> 5) + (((i / W) | 0) >> 5) * tilesX]).toBe(1);
      }
    };
    const tools = [PaintTool.PENCIL, PaintTool.BRUSH, PaintTool.ERASER];
    for (let k = 0; k < 40; k++) {
      const r = rnd(10);
      if (r < 6) {
        lp.setActiveLayer(rnd(lp.layers.length));
        device.brushColor = rnd(0xffffff);
        const x = rnd(W), y = rnd(H);
        stroke(device, tools[rnd(3)], 1 + rnd(30), [[x, y], [x + rnd(60) - 30, y + rnd(60) - 30]]);
      } else if (r < 8) history.prev();
      else if (r < 9) history.next();
      else if (lp.activeLayerIndex > 0) lp.mergeLayer(lp.activeLayerIndex);
      check();
      // and the display equals a composite that ignores occupancy
      device.present(0, 0, W, H);
      const ref = new Uint32Array(W * H).fill(doc.bgColor);
      for (const l of doc.layers) if (l.visible && l.opacity > 0) l.blend(ref, ref, l.colorBuffer, l.opacity, W, 0, 0, W, H);
      expect(device.displayBuffer.every((v, i) => v === ref[i]), `step ${k}`).toBe(true);
    }
  }, 30000);
});
