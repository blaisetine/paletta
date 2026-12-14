// The computed brush masks equal 16×16-sample disc coverage (the unit tests' Canvas2D stand-in, which
// the stroke goldens were recorded with) for every brush size a DPR-3 screen can use.
import { describe, it, expect } from 'vitest';
import { discMask } from '../js/rendering/brushMask.js';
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
