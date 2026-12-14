import { describe, it, expect } from 'vitest';
import { BlendOps, BlendMode } from '../js/rendering/blendOps.js';

const ops = new BlendOps(); ops.init();
const names = Object.keys(BlendMode).filter((k) => k !== 'MAXVALUE');
const B = {
  NORMAL: (s) => s, MULTIPLY: (s, d) => s * d, SCREEN: (s, d) => s + d - s * d, OVERLAY: (s, d) => B.HARDLIGHT(d, s),
  DARKEN: Math.min, LIGHTEN: Math.max,
  COLORDODGE: (s, d) => (d === 0 ? 0 : s === 1 ? 1 : Math.min(1, d / (1 - s))),
  COLORBURN: (s, d) => (d === 1 ? 1 : s === 0 ? 0 : 1 - Math.min(1, (1 - d) / s)),
  HARDLIGHT: (s, d) => (s <= 0.5 ? d * 2 * s : B.SCREEN(2 * s - 1, d)),
  SOFTLIGHT: (s, d) => { if (s <= 0.5) return d - (1 - 2 * s) * d * (1 - d); const D = d <= 0.25 ? ((16 * d - 12) * d + 4) * d : Math.sqrt(d); return d + (2 * s - 1) * (D - d); },
  DIFFERENCE: (s, d) => Math.abs(s - d), EXCLUDE: (s, d) => s + d - 2 * s * d,
};
// W3C compositing on the same 8-bit premultiplied inputs, in float
export function reference(mode, src, dst, O) {
  const sA = (src[3] / 255) * O, dA = dst[3] / 255, out = [0, 0, 0, 0];
  for (let i = 0; i < 3; i++) {
    const sc = src[3] ? src[i] / src[3] : 0, dc = dst[3] ? dst[i] / dst[3] : 0;
    out[i] = Math.round(Math.min(1, Math.max(0, (1 - dA) * (src[i] / 255) * O + (1 - sA) * (dst[i] / 255) + sA * dA * B[mode](sc, dc))) * 255);
  }
  out[3] = Math.round((sA + dA * (1 - sA)) * 255);
  return out;
}
const pack = (c) => ((c[3] << 24) | (c[2] << 16) | (c[1] << 8) | c[0]) >>> 0;
const unpack = (p) => [p & 0xff, (p >>> 8) & 0xff, (p >>> 16) & 0xff, p >>> 24];
const run = (fn, src, dst, O16) => { const o = new Uint32Array(1); fn(o, new Uint32Array([pack(dst)]), new Uint32Array([pack(src)]), O16, 1, 0, 0, 1, 1); return unpack(o[0]); };

describe('blend and merge kernels (C1-C6)', () => {
  for (const kind of ['blend', 'merge']) for (const mode of names) {
    it(`${kind} ${mode}: within 1 LSB of W3C and valid premultiplied`, () => {
      const fn = kind === 'blend' ? ops.getBlendFunction(BlendMode[mode]) : ops.getMergeFunction(BlendMode[mode]);
      let seed = 12345; const rnd = (n) => { seed = (seed * 1103515245 + 12345) & 0x7fffffff; return seed % n; };
      const randPremul = (opaque) => { const a = opaque ? 255 : [0, 255, rnd(256)][rnd(3)]; return [rnd(a + 1), rnd(a + 1), rnd(a + 1), a]; };
      let maxErr = 0, invalid = 0, worst = null;
      for (let t = 0; t < 20000; t++) {
        const src = randPremul(false), dst = randPremul(kind === 'blend'), Of = [1, 0.5, rnd(101) / 100][rnd(3)];
        const O16 = Math.floor((Math.round(Of * 100) * 0x10000 + 50) / 100);
        const got = run(fn, src, dst, O16), exp = reference(mode, src, dst, O16 / 0x10000);
        if (kind === 'blend') exp[3] = 255;
        if (got[0] > got[3] || got[1] > got[3] || got[2] > got[3]) invalid++;
        const e = Math.max(...got.map((g, i) => Math.abs(g - exp[i])));
        if (e > maxErr) { maxErr = e; worst = { src, dst, O16, got, exp }; }
      }
      expect(maxErr, JSON.stringify(worst)).toBeLessThanOrEqual(1);
      expect(invalid).toBe(0);
    });
  }
  it('a transparent layer pixel leaves the background unchanged in all modes', () => {
    for (const mode of names) expect(run(ops.getBlendFunction(BlendMode[mode]), [0, 0, 0, 0], [128, 128, 128, 255], 0x10000)).toEqual([128, 128, 128, 255]);
  });
  it('merging 50% white onto an empty layer gives premultiplied [128,128,128,128]', () => {
    expect(run(ops.getMergeFunction(BlendMode.NORMAL), [128, 128, 128, 128], [0, 0, 0, 0], 0x10000)).toEqual([128, 128, 128, 128]);
  });
});

describe('kernel rewrite (1.5) against the Phase 0 kernels', async () => {
  const { BlendOps: Phase0 } = await import('./fixtures/blendOps.phase0.js');
  const old = new Phase0(); old.init();
  const N = 50000;
  let seed = 4242; const rnd = (k) => { seed = (seed * 1103515245 + 12345) & 0x7fffffff; return seed % k; };
  const premul = (a) => ((a << 24) | (rnd(a + 1) << 16) | (rnd(a + 1) << 8) | rnd(a + 1)) >>> 0;
  const src = new Uint32Array(N), opaque = new Uint32Array(N), any = new Uint32Array(N);
  for (let i = 0; i < N; i++) { src[i] = premul([0, 255, rnd(256)][rnd(3)]); opaque[i] = premul(255); any[i] = premul([0, 255, rnd(256)][rnd(3)]); }
  const runAll = (fn, dst, O) => { const out = new Uint32Array(N); fn(out, dst, src, O, N, 0, 0, N, 1); return out; };
  const exact = [['blend', 'NORMAL'], ['blend', 'MULTIPLY'], ['blend', 'SCREEN'], ['blend', 'DARKEN'], ['blend', 'LIGHTEN'], ['blend', 'EXCLUDE'],
                 ['merge', 'NORMAL'], ['merge', 'MULTIPLY'], ['merge', 'DARKEN'], ['merge', 'LIGHTEN'], ['merge', 'EXCLUDE']];
  it.each(exact)('%s %s is bit-exact', (kind, mode) => {
    const get = (o) => (kind === 'blend' ? o.getBlendFunction(BlendMode[mode]) : o.getMergeFunction(BlendMode[mode]));
    const dst = kind === 'blend' ? opaque : any;
    for (const O of [0x10000, 0x8000, 0x199a, 0xe666]) {
      const a = runAll(get(old), dst, O), b = runAll(get(ops), dst, O);
      expect(a.every((v, i) => v === b[i]), `opacity ${O}`).toBe(true);
    }
  });
  it('transparent source pixels give exactly the destination in every mode (blend: opaque destination)', () => {
    const zero = new Uint32Array(N);
    for (const mode of names) for (const [get, dst] of [[(o) => o.getBlendFunction(BlendMode[mode]), opaque], [(o) => o.getMergeFunction(BlendMode[mode]), any]]) {
      const out = new Uint32Array(N); get(ops)(out, dst, zero, 0x10000, N, 0, 0, N, 1);
      expect(out.every((v, i) => v === dst[i]), mode).toBe(true);
    }
  });
});
