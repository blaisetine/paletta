// The computed brush masks equal 16×16-sample disc coverage (the unit tests' Canvas2D stand-in, which
// the stroke goldens were recorded with) for every brush size a DPR-3 screen can use.
import { describe, it, expect } from 'vitest';
import fs from 'node:fs';
import { discMask, tipMask, tipHalves, tipAngle, Tip, TIP_SHAPES, TIP_ANGLES, TIP_DOWN, TIP_COS, TIP_SIN } from '../js/rendering/brushMask.js';
import { fake2DContext } from './setup/globals.js';

function sampled(size) {
  const w = size + 2, r = size / 2, ctx = fake2DContext();
  ctx.arc(r + 1, r + 1, r, 0, 2 * Math.PI);
  const px = ctx.getImageData(0, 0, w, w).data, out = new Uint8Array(w * w);
  for (let i = 0; i < out.length; i++) out[i] = px[i * 4 + 3];
  return out;
}

describe('brush masks', () => {
  it('equal sampled disc coverage for sizes 1–192', () => {
    const bad = [];
    for (let size = 1; size <= 192; size++) {
      const a = discMask(size), b = sampled(size);
      if (a.length !== b.length || a.some((v, i) => v !== b[i])) bad.push(size);
    }
    expect(bad).toEqual([]);
  });

  it('are round, full inside and empty in the corners', () => {
    const m = discMask(20), w = 22;
    expect(m[11 + 11 * w]).toBe(255);
    expect(m[0]).toBe(0);
    expect(m[1 + 11 * w]).toBeGreaterThan(0);          // the rim, half covered
    expect(m[1 + 11 * w]).toBeLessThan(255);
  });
});

describe('shaped tip masks (presets phase 3)', () => {
  const sum = (m) => m.reduce((a, v) => a + v, 0) / 255;

  it('a flat is a rectangle with square corners; a filbert an oval with rounded ends', () => {
    const size = 20, w = 22, flat = tipMask(Tip.FLAT, size, 0), filbert = tipMask(Tip.FILBERT, size, 0);
    // angle 0: the stroke runs along x, so the tip is 20 px across (y) and 6 (flat) or 11 (filbert) along x
    expect(flat[8 + 1 * w]).toBe(255);                   // its corner pixel, [-3, -2] × [-10, -9] from the centre: full
    expect(flat[13 + 20 * w]).toBe(255);                 // and the opposite one
    expect(flat[7 + 11 * w]).toBe(0);                    // beyond its thickness
    expect(filbert[6 + 1 * w]).toBe(0);                  // an oval leaves its box's corners empty: [-5, -4] × [-10, -9]
    expect(filbert[10 + 1 * w]).toBeGreaterThan(200);    // but its end's middle is full
    expect(Math.abs(sum(flat) - 20 * 6)).toBeLessThan(0.5);
    expect(Math.abs(sum(filbert) - Math.PI * 10 * 5.5) / (Math.PI * 10 * 5.5)).toBeLessThan(0.01);
  });

  it('keep their area at every angle, are symmetric under a half turn, and a quarter turn is the transpose', () => {
    for (const tip of [Tip.FLAT, Tip.FILBERT, Tip.SIDE]) {
      for (const size of [5, 24, 61]) {
        const { a, b } = tipHalves(tip, size), area = TIP_SHAPES[tip].rect ? 4 * a * b : Math.PI * a * b;
        const m0 = tipMask(tip, size, 0), m32 = tipMask(tip, size, 32), w = size + 2;
        for (let k = 0; k < TIP_ANGLES; k += 3) {
          const m = tipMask(tip, size, k);
          expect(Math.abs(sum(m) - area) / area, `tip ${tip} size ${size} angle ${k}`).toBeLessThan(size < 10 ? 0.06 : 0.02);
          for (let i = 0; i < m.length; i++) if (m[i] !== m[m.length - 1 - i]) throw new Error(`half turn: tip ${tip} size ${size} angle ${k}`);
        }
        for (let y = 0; y < w; y++) for (let x = 0; x < w; x++) {
          if (m0[x + y * w] !== m32[y + x * w]) throw new Error(`transpose: tip ${tip} size ${size} at ${x},${y}`);
        }
      }
    }
  });

  it('are the same bytes every time, and their source uses no transcendental functions', () => {
    expect(Array.from(tipMask(Tip.FLAT, 33, 7))).toEqual(Array.from(tipMask(Tip.FLAT, 33, 7)));
    const src = fs.readFileSync(new URL('../js/rendering/brushMask.js', import.meta.url), 'utf8').replace(/\/\/.*$/gm, '');
    expect(src).not.toMatch(/Math\.(sin|cos|tan|atan|atan2|pow|exp|log|random)\b/);
  });

  it('the nearest angle of an axis (a doubled angle): along x, down, the diagonals', () => {
    const axis = (dx, dy) => { const d2 = dx * dx + dy * dy; return tipAngle((dx * dx - dy * dy) / d2, 2 * dx * dy / d2); };
    expect(axis(1, 0)).toBe(0);
    expect(axis(-1, 0)).toBe(0);                          // the opposite direction is the same axis
    expect(axis(0, 1)).toBe(TIP_DOWN);
    expect(axis(1, 1)).toBe(16);
    expect(axis(-1, 1)).toBe(48);
    expect(axis(1, -1)).toBe(48);
    expect(TIP_COS[16]).toBe(TIP_SIN[16]);
  });
});
