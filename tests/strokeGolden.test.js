// Stroke goldens: a hash of the layer after each of a fixed set of random strokes, recorded from the
// rasterizers before Phase 3.1. Run with UPDATE_GOLDEN=1 to rewrite tests/fixtures/strokeGolden.json
// (only when an output change is intended).
import { describe, it, expect } from 'vitest';
import fs from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { PaintTool } from '../js/tools/paintTools.js';
import { makeDevice, stroke } from './helpers.js';
import { W, H, STROKES, CASES, runCase } from './strokeBattery.js';

const FIXTURE = path.join(path.dirname(fileURLToPath(import.meta.url)), 'fixtures', 'strokeGolden.json');

describe('stroke goldens', () => {
  const golden = fs.existsSync(FIXTURE) ? JSON.parse(fs.readFileSync(FIXTURE, 'utf8')) : {};
  if (process.env.UPDATE_GOLDEN) {
    it('rewrites the fixture', () => {
      const out = {};
      for (const c of CASES) out[c.key] = runCase(makeDevice, c);
      fs.writeFileSync(FIXTURE, JSON.stringify(out, null, 0) + '\n');
    });
    return;
  }
  for (const c of CASES) {
    it(`${c.key}: every stroke matches`, () => {
      expect(golden[c.key], 'fixture present').toBeDefined();
      const hashes = runCase(makeDevice, c);   // spacing is compared below
      const first = hashes.findIndex((h, i) => h !== golden[c.key][i]);
      expect(first, `first differing stroke`).toBe(-1);
    });
  }
});

// Spaced pencil and eraser dabs against 1 px steps: two devices take the same strokes; after each
// stroke the layers are compared, then the spaced one is reset to the reference. `texture` is the
// pencil's [grain, edge]; `pressure(ramp, p0)` the pen pressure per sample. Returns the statistics for
// constant pressure and for ramps.
function spacingStats(tool, dpr, texture, pressureOf, seed) {
  const rnd = (n) => { seed = (seed * 1103515245 + 12345) & 0x7fffffff; return (seed >>> 8) % n; };
  const ref = makeDevice(dpr, W, H), spaced = makeDevice(dpr, W, H);
  ref.device.dabSpacing = false;
  for (const { device } of [ref, spaced]) { device.setGrain(PaintTool.PENCIL, texture[0]); device.setEdge(PaintTool.PENCIL, texture[1]); }
  const stats = [0, 1].map(() => ({ painted: 0, deltas: [], areaRef: 0, areaSpaced: 0 }));          // [constant, ramp]
  for (let k = 0; k < 2 * STROKES; k++) {
    ref.layer.colorBuffer.fill(0xff3060c0); spaced.layer.colorBuffer.fill(0xff3060c0);
    const color = rnd(0x1000000), opacity = rnd(4) === 0 ? 1 + rnd(100) : 100, size = 1 + rnd(64);
    const n = 2 + rnd(8), pts = [];
    let x = rnd(W), y = rnd(H);
    for (let i = 0; i < n; i++) { pts.push([x + rnd(100) / 100, y + rnd(100) / 100]); x += rnd(61) - 30; y += rnd(61) - 30; }
    const ramp = k & 1, p0 = (1 + rnd(100)) / 100;
    const pressure = pressureOf(ramp, p0);
    for (const { device } of [ref, spaced]) {
      device.setBrushColor(color); device.setPaintTool(tool); device.opacity = opacity;
      stroke(device, tool, size, pts, pressure);
    }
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
  return stats.map(({ painted, deltas, areaRef, areaSpaced }) => {
    deltas.sort((u, v) => u - v);
    return { painted, area: Math.abs(areaSpaced - areaRef) / areaRef, differing: deltas.length, max: deltas.length ? deltas[deltas.length - 1] : 0,
             mean: deltas.reduce((u, v) => u + v, 0) / painted, p99: deltas[Math.floor(deltas.length * 0.99)] || 0 };
  });
}

describe('pencil and eraser spacing (3.1)', () => {
  for (const tool of [PaintTool.PENCIL, PaintTool.ERASER]) {
    for (const dpr of [1, 2]) {
      it(`${tool === PaintTool.PENCIL ? 'pencil' : 'eraser'}@${dpr}: rims only: constant pressure within 1/4 pixel, ramps within 1/2, both 1 LSB on average`, () => {
        // the plain pencil: no grain, a hard edge
        const [c, r] = spacingStats(tool, dpr, [0, 0], (ramp, p0) => (ramp ? (i) => Math.min(1, p0 + i * 0.07) : () => 0.5), 31 * (tool + 1) + dpr);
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

// Graphite (pencil presets with grain, and Side's soft edge) keeps spacing exact enough: the grain is fixed to
// the canvas, so at one opacity it scales every dab alike; light pressure keeps the tooth partly filled.
describe('graphite spacing (presets phase 2)', () => {
  for (const [name, texture] of [['grain', [100, 0]], ['grain and soft edge', [100, 50]]]) {
    for (const dpr of [1, 2]) {
      it(`${name}@${dpr}`, () => {
        const [c, r] = spacingStats(PaintTool.PENCIL, dpr, texture, (ramp, p0) => (ramp ? (i) => Math.min(1, p0 * 0.4 + i * 0.02) : () => 0.1),
                                    977 + texture[1] + dpr);
        console.log(`graphite spacing ${name}@${dpr}: constant ${JSON.stringify(c)} ramp ${JSON.stringify(r)}`);
        // the plain pencil's bounds: rims only (a grain fixed to the brush would differ everywhere)
        expect(c.max).toBeLessThanOrEqual(64);
        expect(c.p99).toBeLessThanOrEqual(48);
        expect(c.mean).toBeLessThanOrEqual(1);
        expect(r.max).toBeLessThanOrEqual(128);
        expect(r.mean).toBeLessThanOrEqual(1);
        expect(Math.max(c.area, r.area)).toBeLessThanOrEqual(0.005);
      });
    }
  }
});
