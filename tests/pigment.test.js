import { describe, it, expect } from 'vitest';
import { mixPaint, mixLight, mixPaintF, mixLightF, toCode, MIN_REFLECTANCE, __test } from '../js/rendering/pigment.js';
import * as tables from '../js/rendering/pigmentTables.js';
import { computeTables } from '../scripts/pigment-tables.mjs';

const pack = ([r, g, b]) => (b << 16) | (g << 8) | r;
const unpack = (c) => [c & 255, (c >> 8) & 255, (c >> 16) & 255];
const hue = ([r, g, b]) => {
  const max = Math.max(r, g, b), min = Math.min(r, g, b), d = max - min;
  if (!d) return NaN;
  const h = max === r ? ((g - b) / d) % 6 : max === g ? (b - r) / d + 2 : (r - g) / d + 4;
  return (h * 60 + 360) % 360;
};
let seed = 12345;
const rnd = (n) => { seed = (seed * 1103515245 + 12345) & 0x7fffffff; return (seed >>> 7) % n; };

describe('pigment tables (3.3)', () => {
  it('the committed tables are what the generator solves (to 1e-9)', () => {
    const fresh = computeTables();
    const close = (a, b) => a.length === b.length && Array.from(a).every((v, i) => Math.abs(v - b[i]) < 1e-9);
    expect(fresh.T.every((row, c) => close(row, tables.T[c]))).toBe(true);
    for (const k of Object.keys(fresh.BASIS)) expect(close(fresh.BASIS[k], tables.BASIS[k]), k).toBe(true);
    expect(close(fresh.SRGB_TO_LINEAR, tables.SRGB_TO_LINEAR) && close(fresh.LINEAR_THRESHOLDS, tables.LINEAR_THRESHOLDS)).toBe(true);
  });

  it('each basis spectrum lies in (0,1) and is exactly its primary; white maps to (1,1,1)', () => {
    const target = { cyan: [0, 1, 1], magenta: [1, 0, 1], yellow: [1, 1, 0], red: [1, 0, 0], green: [0, 1, 0], blue: [0, 0, 1] };
    const project = (R) => tables.T.map((row) => row.reduce((a, v, i) => a + v * R[i], 0));
    for (const [k, rgb] of Object.entries(target)) {
      const R = tables.BASIS[k];
      expect(Array.from(R).every((v) => v > 0 && v < 1), k).toBe(true);
      expect(project(R).every((v, c) => Math.abs(v - rgb[c]) < 1e-9), k).toBe(true);
    }
    expect(project(new Array(tables.BANDS).fill(1)).every((v) => Math.abs(v - 1) < 1e-12)).toBe(true);
  });

  it('8-bit codes round-trip through the linear table; toCode rounds exactly at every threshold', () => {
    for (let c = 0; c < 256; c++) expect(toCode(tables.SRGB_TO_LINEAR[c])).toBe(c);
    const TH = tables.LINEAR_THRESHOLDS;
    const ref = (v) => { let c = 0; while (c < 255 && !(v <= TH[c])) c++; return c; };
    const probes = [-1, -0, 0, 1, 2, 1 - 1e-16];
    for (const t of TH) probes.push(t, t * (1 - 1e-15), t * (1 + 1e-15), t - 1e-12, t + 1e-12);
    for (let i = 0; i < 20000; i++) probes.push(rnd(1 << 30) / (1 << 30));
    expect(probes.filter((v) => toCode(v) !== ref(v))).toEqual([]);
  });
});

describe('pigment mixing (3.3)', () => {
  it('a colour seen through its own spectrum comes back exactly (greys, primaries, 100k random)', () => {
    const { paintModel } = __test;
    const back = (c) => { paintModel.prepare(c, c); paintModel.at(0); return pack([0, 1, 2].map((k) => toCode(__test.point[k]))); };
    const colours = [];
    for (let g = 0; g < 256; g++) colours.push(pack([g, g, g]));
    for (let i = 0; i < 8; i++) colours.push(pack([(i & 1) * 255, ((i >> 1) & 1) * 255, ((i >> 2) & 1) * 255]));
    for (let i = 0; i < 100000; i++) colours.push(rnd(0x1000000));
    const wrong = colours.filter((c) => back(c) !== c);
    expect(wrong.length, `first: ${wrong[0] && unpack(wrong[0])}`).toBe(0);
    for (const t of [1638 / 65536, 0.5]) for (const c of colours.slice(0, 1000)) {
      expect(mixPaint(c, c, t)).toBe(c);
      expect(mixLight(c, c, t)).toBe(c);
    }
  });

  it('paint: colours that share a K/S cache slot still mix by the pickup weight (no jump to the target)', () => {
    // each of these shares white's slot in the 4096-entry K/S cache; a 2.5% pickup used to return white
    const white = 0xffffff;
    for (const a of [0xd7d3e6, 0xe4c5e9, 0xc9c6ea, 0xdfdffc]) {
      const got = unpack(mixPaint(a, white, 1638 / 65536)), from = unpack(a);
      for (let k = 0; k < 3; k++) {
        expect(got[k], a.toString(16)).toBeGreaterThanOrEqual(from[k]);
        expect(got[k] - from[k], a.toString(16)).toBeLessThanOrEqual(Math.ceil((255 - from[k]) * 0.05));
      }
    }
  });

  it('paint: yellow + blue is green, red + yellow is orange, red + blue is a dark purple', () => {
    const yb = unpack(mixPaint(pack([255, 255, 0]), pack([0, 0, 255]), 0.5));
    expect(hue(yb)).toBeGreaterThanOrEqual(90); expect(hue(yb)).toBeLessThanOrEqual(180);
    expect(yb[1]).toBeGreaterThan(Math.max(yb[0], yb[2]));
    const ry = unpack(mixPaint(pack([255, 0, 0]), pack([255, 255, 0]), 0.5));
    expect(hue(ry)).toBeGreaterThanOrEqual(20); expect(hue(ry)).toBeLessThanOrEqual(45);
    const rb = unpack(mixPaint(pack([255, 0, 0]), pack([0, 0, 255]), 0.5));
    expect(Math.max(...rb)).toBeLessThan(128);
    expect(hue(rb) > 270 || hue(rb) < 15).toBe(true);
  });

  it('black to white: a grey ramp, monotonic, half-way at mid grey (pins MIN_REFLECTANCE)', () => {
    expect(MIN_REFLECTANCE).toBe(1e-4);
    for (const mix of [mixPaint, mixLight]) {
      const ramp = [0.1, 0.25, 0.5, 0.75, 0.9].map((t) => unpack(mix(0x000000, 0xffffff, t)));
      expect(ramp.every(([r, g, b]) => Math.abs(r - g) <= 1 && Math.abs(g - b) <= 1)).toBe(true);
      expect(ramp.every((c, i) => i === 0 || c[1] > ramp[i - 1][1])).toBe(true);
      expect(Math.abs(ramp[2][1] - 128)).toBeLessThanOrEqual(2);
    }
  });

  it('light on the grey axis is the old gamma lerp, within 1 LSB', () => {
    for (let i = 0; i < 2000; i++) {
      const a = rnd(256), b = rnd(256), t = [1638 / 65536, 0.5, rnd(1000) / 1000][i % 3];
      const got = unpack(mixLight(pack([a, a, a]), pack([b, b, b]), t))[0];
      expect(Math.abs(got - (a + (b - a) * t)), `${a} ${b} ${t}`).toBeLessThanOrEqual(1);
    }
  });

  it('a pickup of weight t moves the colour t of the way, in 8-bit code distance', () => {
    for (const mix of [mixPaint, mixLight]) for (let i = 0; i < 3000; i++) {
      const a = rnd(0x1000000), b = rnd(0x1000000), t = i % 2 ? 1638 / 65536 : 0.5;
      const [ar, ag, ab] = unpack(a), [br, bg, bb] = unpack(b), [cr, cg, cb] = unpack(mix(a, b, t));
      const D = Math.hypot(br - ar, bg - ag, bb - ab), d = Math.hypot(cr - ar, cg - ag, cb - ab);
      expect(Math.abs(d - t * D), `${unpack(a)} ${unpack(b)} ${t}`).toBeLessThanOrEqual(0.001 * D + 1);
    }
  });

  it('unrounded mixes: the rounded result is the packed mix; a colour mixed with itself is itself', () => {
    const out = new Float64Array(3);
    for (const [mix, mixF] of [[mixPaint, mixPaintF], [mixLight, mixLightF]]) {
      for (let i = 0; i < 3000; i++) {
        const a = rnd(0x1000000), b = rnd(0x1000000), t = i % 2 ? 1638 / 65536 : 0.5;
        mixF(a, b, t, out);
        const c = unpack(mix(a, b, t));
        for (let k = 0; k < 3; k++) expect(Math.abs(out[k] - c[k]), `${unpack(a)} ${unpack(b)} ${t}`).toBeLessThanOrEqual(1);
        mixF(a, a, t, out);
        expect(Array.from(out)).toEqual(unpack(a));
      }
    }
  });

  it('unrounded mixes: repeated small pickups reach the target (8-bit ones stall 20+ codes short)', () => {
    const out = new Float64Array(3);
    for (const mixF of [mixPaintF, mixLightF]) {
      let c = [255, 0x90, 0x90];
      for (let n = 0; n < 400; n++) {
        const r = c.map(Math.round);
        mixF((r[2] << 16) | (r[1] << 8) | r[0], 0xffffff, 1638 / 65536, out);
        c = c.map((v, k) => out[k] + (v - r[k]) * (1 - 1638 / 65536));
      }
      expect(Math.round(c[1]), mixF.name).toBeGreaterThanOrEqual(254);
    }
    let packed = 0x9090ff;
    for (let n = 0; n < 400; n++) packed = mixLight(packed, 0xffffff, 1638 / 65536);
    expect(unpack(packed)[1]).toBeLessThan(240);              // the stall the brush state works around
  });

  it('the brush fades over as many pickups as before, light over dark and dark over light (B2)', () => {
    const steps = (mix, from, to) => {
      let c = from;
      for (let n = 1; n < 1000; n++) { c = mix(c, to, 1638 / 65536); if (Math.abs(unpack(c)[1] - unpack(from)[1]) >= 127.5) return n; }
      return Infinity;
    };
    // the old gamma lerp: half-way after 27 pickups in either direction on the grey axis
    for (const mix of [mixPaint, mixLight]) {
      for (const [from, to] of [[0x000000, 0xffffff], [0xffffff, 0x000000]]) {
        const n = steps(mix, from, to);
        expect(n, `${mix.name} ${from.toString(16)}`).toBeGreaterThanOrEqual(20);
        expect(n, `${mix.name} ${from.toString(16)}`).toBeLessThanOrEqual(36);
      }
    }
  });
});
