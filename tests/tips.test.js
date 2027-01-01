// Shaped tips (presets phase 3): a flat, a filbert and the pencil's side turn with the stroke. Their marks
// have square (flat) or rounded (filbert) ends across the stroke in every direction, the first dab already
// lies along it, pressure still widens them, and a brush without a tip paints as before (the goldens).
import { describe, it, expect } from 'vitest';
import { PaintTool } from '../js/tools/paintTools.js';
import { Tip } from '../js/rendering/brushMask.js';
import { Presets } from '../js/tools/presets.js';
import { makeDevice, stroke } from './helpers.js';

const W = 200, H = 200, GROUND = 0xffffffff;

// One stroke of `tip` on a white layer; returns the painted pixels.
function paint(tip, pts, { tool = PaintTool.BRUSH, size = 20, pressure = () => 0, edge = 0, pointer = 'mouse' } = {}) {
  const { device, layer } = makeDevice(1, W, H);
  layer.colorBuffer.fill(GROUND);
  device.setBlending(0);
  device.setBrushColor(0x203080); device.setPencilColor(0x203080);
  device.setGrain(tool, 0); device.setEdge(tool, edge); device.setTip(tool, tip);
  device.setPressureSize(tool, 100);
  device.setPaintTool(tool); device.opacity = 100;
  stroke(device, tool, size, pts, pressure, pointer);
  return { device, layer, px: layer.colorBuffer };
}

// the pixels at least half covered (their red is 0x20 where the brush covers them, 0xff where it does not)
const painted = (px) => { const out = []; for (let i = 0; i < px.length; i++) if ((px[i] & 0xff) < 0x90) out.push([i % W + 0.5, Math.floor(i / W) + 0.5]); return out; };

// The extents of the painted pixels along the stroke direction (t, from its start) and across it (n).
function extents(px, x0, y0, dx, dy) {
  const l = Math.hypot(dx, dy), ux = dx / l, uy = dy / l;
  let t0 = Infinity, t1 = -Infinity, n0 = Infinity, n1 = -Infinity;
  for (const [x, y] of painted(px)) {
    const t = (x - x0) * ux + (y - y0) * uy, n = -(x - x0) * uy + (y - y0) * ux;
    t0 = Math.min(t0, t); t1 = Math.max(t1, t); n0 = Math.min(n0, n); n1 = Math.max(n1, n);
  }
  return { t0, t1, n0, n1 };
}

describe('shaped tips', () => {
  it('a flat stroke has square ends: its first column is as tall as the band; a round one\'s is short', () => {
    const line = [[40, 100], [80, 100], [120, 100], [160, 100]];
    const columnHeight = (px, x) => { let n = 0; for (let y = 0; y < H; y++) if ((px[x + y * W] & 0xff) < 0x90) n++; return n; };
    const first = (px) => { for (let x = 0; x < W; x++) for (let y = 0; y < H; y++) if (px[x + y * W] !== GROUND) return x; return -1; };
    const flat = paint(Tip.FLAT, line).px, round = paint(Tip.ROUND, line).px, filbert = paint(Tip.FILBERT, line).px;
    expect(columnHeight(flat, first(flat) + 1)).toBeGreaterThanOrEqual(18);
    expect(columnHeight(round, first(round) + 1)).toBeLessThan(10);
    // the filbert's end is rounded: short at the very end, the full band a few px in
    const f = first(filbert), ends = [1, 2, 3, 7].map((d) => columnHeight(filbert, f + d));
    expect(ends[0]).toBeLessThan(14);
    expect(ends[3]).toBeGreaterThanOrEqual(18);
    expect(ends[0]).toBeLessThanOrEqual(ends[1]);
    expect(ends[1]).toBeLessThanOrEqual(ends[2]);
  });

  it('in 8 directions the flat band is its size across and its thickness longer than the stroke, from the very first dab', () => {
    for (let k = 0; k < 8; k++) {
      const a = k * Math.PI / 4, dx = Math.cos(a), dy = Math.sin(a), x0 = 100 - dx * 40, y0 = 100 - dy * 40;
      const pts = [0, 1, 2, 3, 4].map((i) => [x0 + dx * 20 * i, y0 + dy * 20 * i]);
      const e = extents(paint(Tip.FLAT, pts).px, x0, y0, dx, dy);
      // 20 px across; 6 px thick: the band starts and ends 3 px beyond the stroke's ends (a dab across the
      // stroke from the first: one lying another way would stick out further)
      expect(e.n1 - e.n0, `direction ${k}: across`).toBeGreaterThan(18.5);
      expect(e.n1 - e.n0, `direction ${k}: across`).toBeLessThan(21);
      expect(e.t0, `direction ${k}: start`).toBeGreaterThan(-4);
      expect(e.t1, `direction ${k}: end`).toBeLessThan(80 + 4);
    }
  });

  it('follows a curve: across a half circle the band keeps its size', () => {
    const pts = [];
    for (let i = 0; i <= 30; i++) { const a = Math.PI * i / 30; pts.push([100 - 60 * Math.cos(a), 140 - 60 * Math.sin(a)]); }
    const px = paint(Tip.FLAT, pts).px;
    // every painted pixel lies within the band 50–70 px from the centre (a flat lying the wrong way would
    // reach 10 px further), and the band is painted all round
    let outside = 0, ring = 0;
    for (const [x, y] of painted(px)) {
      const r = Math.hypot(x - 100, y - 140);
      if (y < 137 && (r < 49 || r > 71)) outside++;
      if (y < 137) ring++;
    }
    expect(outside).toBe(0);
    expect(ring).toBeGreaterThan(Math.PI * 60 * 20 * 0.9);
  });

  it('a tap leaves one dab lying across a downward stroke; a move too short to steer the tip leaves just that dab', () => {
    const tap = paint(Tip.FLAT, [[100, 100], [100, 100]]).px;
    const e = extents(tap, 100, 100, 0, 1);
    expect(e.n1 - e.n0).toBeGreaterThan(19);            // 20 px wide (across a downward stroke: along x)
    expect(e.t1 - e.t0).toBeLessThan(8);                 // and about 6 px tall
    expect(Array.from(paint(Tip.FLAT, [[100, 100], [101, 100]]).px)).toEqual(Array.from(tap));
  });

  it('its paint turns with it: along a curve, a blending flat fades evenly, with no streaks of paint it never laid', () => {
    const pts = [];
    for (let i = 0; i <= 40; i++) { const a = Math.PI * i / 40; pts.push([100 - 60 * Math.cos(a), 140 - 60 * Math.sin(a)]); }
    const { device, layer } = makeDevice(1, W, H);
    layer.colorBuffer.fill(GROUND);
    device.setBlending(66);                                // about 10 % per pixel for this 20 px brush
    device.setBrushColor(0x203080);
    device.setTip(PaintTool.BRUSH, Tip.FLAT); device.setPaintTool(PaintTool.BRUSH); device.opacity = 100;
    stroke(device, PaintTool.BRUSH, 20, [[20, 20], [60, 20], [100, 25]], () => 0, 'mouse');     // the brush rests at an angle
    stroke(device, PaintTool.BRUSH, 20, pts, () => 0, 'mouse');
    // the last third of the half circle: the paint has faded towards the white; the reload's (or the first
    // stroke's) paint would show as dark streaks
    let darkest = 255;
    for (let y = 60; y < 137; y++) for (let x = 125; x < W; x++) {
      const p = layer.colorBuffer[x + y * W];
      if (p !== GROUND && Math.hypot(x + 0.5 - 100, y + 0.5 - 140) > 51 && Math.hypot(x + 0.5 - 100, y + 0.5 - 140) < 69) darkest = Math.min(darkest, p & 0xff);
    }
    expect(darkest).toBeGreaterThan(0xc0);
  });

  it('pressure still widens it', () => {
    const line = [[30, 100], [60, 100], [90, 100], [120, 100], [150, 100], [170, 100]];
    const px = paint(Tip.FLAT, line, { size: 12, pressure: (i) => i / 5, pointer: 'pen' }).px;
    const height = (x) => { let n = 0; for (let y = 0; y < H; y++) if (px[x + y * W] !== GROUND) n++; return n; };
    expect(height(40)).toBeLessThan(height(160) - 6);
    expect(height(160)).toBeGreaterThanOrEqual(22);
  });

  it('the pencil\'s side lies across the stroke too, soft-edged', () => {
    const px = paint(Tip.SIDE, [[40, 60], [100, 120], [160, 180]], { tool: PaintTool.PENCIL, size: 24, edge: 50 }).px;
    const e = extents(px, 40, 60, 1, 1);
    expect(e.n1 - e.n0).toBeGreaterThan(16);             // 24 px, its outer half fading
    expect(e.t0).toBeGreaterThan(-5);                    // 24 × 0.35 thick
  });

  it('is deterministic, and a stroke\'s footprint is back at its resting angle when it ends', () => {
    const pts = [[30, 30], [90, 50], [120, 110], [170, 160]];
    const a = paint(Tip.FLAT, pts), b = paint(Tip.FLAT, pts);
    expect(Array.from(a.px)).toEqual(Array.from(b.px));
    expect(a.device.prevCoords.tip.last).toBe(null);
  });

  it('the Flat, Filbert and Side presets give the device their tips; the others are round', () => {
    const { device } = makeDevice(1, W, H);
    const presets = new Presets({ device });
    presets.select(PaintTool.BRUSH, 'flat');
    expect(device.getTip(PaintTool.BRUSH)).toBe(Tip.FLAT);
    presets.select(PaintTool.BRUSH, 'filbert');
    expect(device.getTip(PaintTool.BRUSH)).toBe(Tip.FILBERT);
    presets.select(PaintTool.BRUSH, 'dry');
    expect(device.getTip(PaintTool.BRUSH)).toBe(Tip.ROUND);
    presets.select(PaintTool.PENCIL, 'side');
    expect(device.getTip(PaintTool.PENCIL)).toBe(Tip.SIDE);
    presets.select(PaintTool.PENCIL, 'hb');
    expect(device.getTip(PaintTool.PENCIL)).toBe(Tip.ROUND);
    presets.select(PaintTool.BRUSH, 'flat');
    expect(presets.isModified(PaintTool.BRUSH)).toBe(false);     // the tip is the preset's, not an edit
  });
});
