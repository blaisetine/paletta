import { describe, it, expect } from 'vitest';
import * as utils from '../js/utils.js';

function refHsx(h, s, v, isL) {
  s /= 100; v /= 100;
  const c = isL ? (1 - Math.abs(2 * v - 1)) * s : v * s;
  const hp = (h % 360) / 60, x = c * (1 - Math.abs((hp % 2) - 1)), m = isL ? v - c / 2 : v - c;
  const t = [[c, x, 0], [x, c, 0], [0, c, x], [0, x, c], [x, 0, c], [c, 0, x]][Math.floor(hp) % 6];
  return t.map((k) => Math.round((k + m) * 255));
}
const unpack = (p) => [(p >> 16) & 0xff, (p >> 8) & 0xff, p & 0xff];

describe('color conversions (C7, C8)', () => {
  for (const isL of [false, true]) {
    it(`${isL ? 'hsl2rgb' : 'hsv2rgb'} matches the reference within 1 level`, () => {
      const bad = [];
      for (let h = 0; h < 360; h++) for (let s = 0; s <= 100; s += 5) for (let v = 0; v <= 100; v += 5) {
        const got = unpack(isL ? utils.hsl2rgb({ h, s, l: v }) : utils.hsv2rgb({ h, s, v })), ref = refHsx(h, s, v, isL);
        if (got.some((g, i) => Math.abs(g - ref[i]) > 1)) bad.push({ h, s, v, got, ref });
      }
      expect(bad.slice(0, 3)).toEqual([]);
    });
  }
  it('cmyk2rgb', () => {
    expect([utils.cmyk2rgb({ c: 0, m: 0, y: 0, k: 0 }), utils.cmyk2rgb({ c: 0, m: 0, y: 0, k: 100 }), utils.cmyk2rgb({ c: 100, m: 0, y: 0, k: 0 })])
      .toEqual([0xffffff, 0, 0x00ffff]);
  });
  it('fmod', () => { expect([utils.fmod(5, 3), utils.fmod(-1, 3)]).toEqual([2, 2]); });
  it.each([['rgb(1, 2, 3)', '#010203'], ['rgba(1,2,3,0.5)', '#010203'], ['hsl(90, 50%, 50%)', '#80bf40'],
           ['hsla(0, 100%, 50%, 0.3)', '#ff0000'], ['hsl(120,100,25)', '#008000']])('csscolor2hex(%s)', (css, hex) => {
    expect(utils.csscolor2hex(css)).toBe(hex);
  });
  it('image-import premultiply formula equals round(c*a/255) for every c, a', () => {
    for (let c = 0; c < 256; c++) for (let a = 0; a < 256; a++) {
      if (((c * a * 257 + 0x8080) >>> 16) !== Math.round((c * a) / 255)) throw new Error(`c=${c} a=${a}`);
    }
  });
});
