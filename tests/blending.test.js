// Blending in brush widths (rendering/blending.js): the engine-exact exp2, the slider's spread, and the
// presets keeping their look at their own size.
import { describe, it, expect } from 'vitest';
import { exp2, halfWidths, blendWeights } from '../js/rendering/blending.js';
import { PRESETS } from '../js/tools/presets.js';
import { PaintTool } from '../js/tools/paintTools.js';

// the half-distance, in px, of a per-pixel weight t
const halfPx = (t) => Math.log(0.5) / Math.log(1 - t);

describe('blending in brush widths', () => {
  it('exp2 gives these exact values (the same bits in every engine), within a unit in the last place of 2^x', () => {
    // fixed results: an engine whose arithmetic differed would fail here, not in a replay
    expect([0.5, -0.5, 0.1, -4.8, -0.03125, 3.7].map(exp2)).toEqual(
      [1.414213562373095, 0.7071067811865475, 1.0717734625362931, 0.03589682359365735, 0.9785720620877001, 12.99603834169977]);
    expect([0, 1, -1, 5, -32].map(exp2)).toEqual([1, 2, 0.5, 32, 2 ** -32]);
    for (let x = -40; x <= 40; x += 0.0137) expect(Math.abs(exp2(x) / 2 ** x - 1), `${x}`).toBeLessThan(3e-16);
  });

  it('each 10 points of the slider halve the half-distance: each part of it blends its own way', () => {
    const at = [10, 30, 50, 70, 90].map((p) => halfPx(blendWeights(p, 64)[24]) / 24);    // widths, a 24 px brush
    expect(at.map((h) => +h.toFixed(3))).toEqual([16, 4, 1, 0.25, 0.063]);
    expect([10, 30, 50, 70, 90].map(halfWidths)).toEqual([16, 4, 1, 0.25, 0.0625]);
    expect(blendWeights(0, 64).every((w) => w === 0)).toBe(true);                            // 0 picks up nothing
  });

  it('the half-distance is the same number of widths at every size', () => {
    const w = blendWeights(48, 192);
    for (const s of [1, 3, 24, 64, 192]) expect(halfPx(w[s]) / s, `${s}`).toBeCloseTo(halfWidths(48), 9);
  });

  it('each brush preset picks up, at its own size, within 2 % of the weight it had (Blending a percent per pixel)', () => {
    const before = { round: 1638 / 65536, flat: 1638 / 65536, filbert: 1638 / 65536, dry: 1638 / 65536, blender: 16384 / 65536, detail: 0 };
    for (const p of PRESETS[PaintTool.BRUSH]) {
      const t = blendWeights(p.values.blending, 64)[p.values.size];
      if (before[p.id] === 0) expect(t, p.id).toBe(0);
      else expect(Math.abs(t / before[p.id] - 1), `${p.id} ${t}`).toBeLessThan(0.02);
    }
  });
});
