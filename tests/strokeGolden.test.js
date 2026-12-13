// Stroke goldens: a hash of the layer after each of a fixed set of random strokes, recorded from the
// rasterizers before Phase 3.1. Run with UPDATE_GOLDEN=1 to rewrite tests/fixtures/strokeGolden.json
// (only when an output change is intended).
import { describe, it, expect } from 'vitest';
import fs from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { PaintTool } from '../js/paintTools.js';
import { makeDevice, stroke } from './helpers.js';

const FIXTURE = path.join(path.dirname(fileURLToPath(import.meta.url)), 'fixtures', 'strokeGolden.json');
const W = 160, H = 120, STROKES = 75;

function fnv(pixels) {
  let h = 0x811c9dc5;
  for (let i = 0; i < pixels.length; i++) h = Math.imul(h ^ pixels[i], 0x01000193) >>> 0;
  return h.toString(16).padStart(8, '0');
}

// Strokes of 1–64 (×dpr) px that wander across and off the canvas, with constant, ramping or random
// pressure (pressure changes size and opacity within a stroke), colour changes and brush cleaning.
export function battery(tool, dpr, setup, ground) {
  let seed = 7919 * (tool + 1) + dpr * 101;
  const rnd = (n) => { seed = (seed * 1103515245 + 12345) & 0x7fffffff; return (seed >>> 8) % n; };   // the low bits of this LCG cycle fast
  const { device, layer } = makeDevice(dpr, W, H);
  if (setup) setup(device);
  device.setPaintTool(tool);                                   // each tool has its own opacity: set this one's
  device.opacity = 100;
  layer.colorBuffer.fill(0xff3060c0);                          // an opaque ground for the brush to pick up
  if (ground) ground(layer.colorBuffer);
  const hashes = [];
  for (let k = 0; k < STROKES; k++) {
    if (tool === PaintTool.ERASER) layer.colorBuffer.fill(0xff3060c0);   // else the layer is soon all erased
    if (rnd(3) === 0) device.setBrushColor(rnd(0x1000000));
    if (rnd(5) === 0) device.cleanBrush();
    device.opacity = rnd(4) === 0 ? 1 + rnd(100) : 100;
    const n = 1 + rnd(10), pts = [];
    let x = rnd(W + 60) - 30, y = rnd(H + 60) - 30;
    for (let i = 0; i < n; i++) {
      pts.push([x + rnd(100) / 100, y + rnd(100) / 100]);
      if (rnd(4)) { x += rnd(41) - 20; y += rnd(41) - 20; }    // some samples repeat the position
    }
    const mode = rnd(3), p0 = (1 + rnd(100)) / 100;
    const pressure = mode === 0 ? () => 0.5 : mode === 1 ? (i) => Math.min(1, p0 + i * 0.07) : () => (1 + rnd(100)) / 100;
    const size = 1 + rnd(64);
    if (rnd(8) === 0) {                                          // a cancelled stroke first: it must leave no trace
      device.setPaintTool(tool); device.setBrushSize(tool, size);
      device.beginStroke(pts[0][0] + 7, pts[0][1] - 5, 0.5);
      for (const [px, py] of pts) device.moveStroke(px - 3, py + 9, 0.5);
      device.cancelStroke();
    }
    stroke(device, tool, size, pts, pressure);
    hashes.push(fnv(layer.colorBuffer));
  }
  return hashes;
}

const CASES = [];
for (const [tool, name] of [[PaintTool.BRUSH, 'brush'], [PaintTool.PENCIL, 'pencil'], [PaintTool.ERASER, 'eraser']]) {
  for (const dpr of [1, 2]) CASES.push({ key: `${name}@${dpr}`, tool, dpr });
}
for (const dpr of [1, 2]) CASES.push({ key: `brushLight@${dpr}`, tool: PaintTool.BRUSH, dpr, mixing: 'light' });   // brush@ is Paint, the default
// the knife only moves paint, so it needs a varied ground: vertical stripes of colour and of blank canvas
const STRIPES = [0xff1e14dc, 0xff00d7ff, 0xffc83c1e, 0, 0x80406080];
const stripes = (px) => { for (let i = 0; i < px.length; i++) px[i] = STRIPES[Math.floor((i % W) / 20) % STRIPES.length]; };
for (const dpr of [1, 2]) CASES.push({ key: `knife@${dpr}`, tool: PaintTool.KNIFE, dpr, ground: stripes });

describe('stroke goldens', () => {
  const golden = fs.existsSync(FIXTURE) ? JSON.parse(fs.readFileSync(FIXTURE, 'utf8')) : {};
  if (process.env.UPDATE_GOLDEN) {
    it('rewrites the fixture', () => {
      const out = {};
      for (const c of CASES) out[c.key] = battery(c.tool, c.dpr, (d) => { d.dabSpacing = false; if (c.mixing) d.setMixing(c.mixing); }, c.ground);
      fs.writeFileSync(FIXTURE, JSON.stringify(out, null, 0) + '\n');
    });
    return;
  }
  for (const c of CASES) {
    it(`${c.key}: every stroke matches`, () => {
      expect(golden[c.key], 'fixture present').toBeDefined();
      const hashes = battery(c.tool, c.dpr, (d) => { d.dabSpacing = false; if (c.mixing) d.setMixing(c.mixing); }, c.ground);   // spacing is compared below
      const first = hashes.findIndex((h, i) => h !== golden[c.key][i]);
      expect(first, `first differing stroke`).toBe(-1);
    });
  }
});

// Spaced pencil and eraser dabs against 1 px steps: two devices take the same strokes; after each
// stroke the layers are compared, then the spaced one is reset to the reference.
describe('pencil and eraser spacing (3.1)', () => {
  for (const tool of [PaintTool.PENCIL, PaintTool.ERASER]) {
    for (const dpr of [1, 2]) {
      it(`${tool === PaintTool.PENCIL ? 'pencil' : 'eraser'}@${dpr}: rims only: constant pressure within 1/4 pixel, ramps within 1/2, both 1 LSB on average`, () => {
        let seed = 31 * (tool + 1) + dpr;
        const rnd = (n) => { seed = (seed * 1103515245 + 12345) & 0x7fffffff; return (seed >>> 8) % n; };
        const ref = makeDevice(dpr, W, H), spaced = makeDevice(dpr, W, H);
        ref.device.dabSpacing = false;
        const stats = [0, 1].map(() => ({ painted: 0, deltas: [], areaRef: 0, areaSpaced: 0 }));          // [constant, ramp]
        for (let k = 0; k < 2 * STROKES; k++) {
          ref.layer.colorBuffer.fill(0xff3060c0); spaced.layer.colorBuffer.fill(0xff3060c0);
          const color = rnd(0x1000000), opacity = rnd(4) === 0 ? 1 + rnd(100) : 100, size = 1 + rnd(64);
          const n = 2 + rnd(8), pts = [];
          let x = rnd(W), y = rnd(H);
          for (let i = 0; i < n; i++) { pts.push([x + rnd(100) / 100, y + rnd(100) / 100]); x += rnd(61) - 30; y += rnd(61) - 30; }
          const ramp = k & 1, p0 = (1 + rnd(100)) / 100;
          const pressure = ramp ? (i) => Math.min(1, p0 + i * 0.07) : () => 0.5;
          for (const { device } of [ref, spaced]) { device.setBrushColor(color); device.setPaintTool(tool); device.opacity = opacity; stroke(device, tool, size, pts, pressure); }
          const a = ref.layer.colorBuffer, b = spaced.layer.colorBuffer, st = stats[ramp];
          for (let i = 0; i < a.length; i++) {
            if (a[i] === 0xff3060c0 && b[i] === 0xff3060c0) continue;
            st.painted++;
            if (a[i] !== 0xff3060c0) st.areaRef++;
            if (b[i] !== 0xff3060c0) st.areaSpaced++;
            let d = 0;
            for (let s = 0; s < 32; s += 8) d = Math.max(d, Math.abs(((a[i] >>> s) & 0xff) - ((b[i] >>> s) & 0xff)));
            if (d) st.deltas.push(d);
          }
        }
        const [c, r] = stats.map(({ painted, deltas, areaRef, areaSpaced }) => {
          deltas.sort((u, v) => u - v);
          return { painted, area: Math.abs(areaSpaced - areaRef) / areaRef, differing: deltas.length, max: deltas.length ? deltas[deltas.length - 1] : 0,
                   mean: deltas.reduce((u, v) => u + v, 0) / painted, p99: deltas[Math.floor(deltas.length * 0.99)] || 0 };
        });
        console.log(`spacing ${tool}@${dpr}: constant ${JSON.stringify(c)} ramp ${JSON.stringify(r)}`);
        // Differences are confined to anti-aliased rims: the scallop between spaced dabs (<= 1/8 px)
        // and the sub-pixel resampling of the dab mask move a rim pixel by at most a quarter of its
        // coverage; under pressure ramps, an integer size step (half a pixel of radius) can also land
        // up to one spacing later.
        expect(c.max).toBeLessThanOrEqual(64);
        expect(c.p99).toBeLessThanOrEqual(48);
        expect(c.mean).toBeLessThanOrEqual(1);
        expect(r.max).toBeLessThanOrEqual(128);
        expect(r.mean).toBeLessThanOrEqual(1);
        expect(Math.max(c.area, r.area)).toBeLessThanOrEqual(0.005);   // painted area within 0.5%
      });
    }
  }
});
