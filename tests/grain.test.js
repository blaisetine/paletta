// The paper grain (rendering/grain.js) and the textured rasterizers that use it (presets phase 2: grain and
// soft edge): the tile is the same bytes everywhere and fixed to the canvas, grain and edge at 0 are the
// plain dab bit for bit, and grainy and soft dabs paint what they should.
import { describe, it, expect } from 'vitest';
import fs from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { grainTile, grainFill, grainRows, GRAIN_SIDE, GRAIN_STAGGER } from '../js/rendering/grain.js';
import { PaintTool } from '../js/tools/paintTools.js';
import { Device } from '../js/device.js';
import { makeDevice } from './helpers.js';
import { CASES, battery, fnv } from './strokeBattery.js';

const BRUSH = PaintTool.BRUSH, PENCIL = PaintTool.PENCIL;
const GOLDEN = JSON.parse(fs.readFileSync(path.join(path.dirname(fileURLToPath(import.meta.url)), 'fixtures', 'strokeGolden.json'), 'utf8'));

// the grain height under canvas pixel (x, y), as the rasterizers index the tile
const heightAt = (x, y) => grainTile()[((y & 255) << 8) | ((x + (y >> 8) * GRAIN_STAGGER) & 255)];

describe('the grain tile', () => {
  it('is the same bytes on every engine and run: pinned, and made with integer maths only', () => {
    const t = grainTile();
    expect([t.length, GRAIN_SIDE]).toEqual([65536, 256]);
    expect(fnv(t)).toBe('e34092c3');
    expect(grainTile()).toBe(t);                                         // made once
    const src = fs.readFileSync(path.join(path.dirname(fileURLToPath(import.meta.url)), '..', 'js', 'rendering', 'grain.js'), 'utf8')
      .replace(/\/\/.*$/gm, '');
    expect(src).not.toMatch(/Math\.(sin|cos|tan|atan2?|pow|exp|log|random)\b/);
  });

  it('holds every height 0–255 equally often, so a threshold t covers t / 256 of the paper', () => {
    const counts = new Array(256).fill(0);
    for (const v of grainTile()) counts[v]++;
    expect(counts.every((c) => c === 256)).toBe(true);
  });

  it('is a fine tooth: neighbours are alike but not the same, and the paper has no large flat patches', () => {
    const t = grainTile();
    let dx = 0, far = 0;
    for (let y = 0; y < 256; y++) for (let x = 0; x < 256; x++) {
      dx += Math.abs(t[x + y * 256] - t[((x + 1) & 255) + y * 256]);
      far += Math.abs(t[x + y * 256] - t[((x + 37) & 255) + ((y + 91) & 255) * 256]);
    }
    expect(dx / 65536).toBeGreaterThan(10);                              // not smooth: a tooth
    expect(dx / 65536).toBeLessThan(0.75 * far / 65536);                 // but correlated nearby
  });
});

describe('the grain tables', () => {
  it('the fill level: for graphite the exact integer root ⌊√(2·o)⌋, for paint o in 256ths, for every Q15 opacity', () => {
    for (let o = 0; o <= 32768; o++) {
      const t = grainFill(o, false);
      expect(t * t <= 2 * o && (t + 1) * (t + 1) > 2 * o, `o ${o}`).toBe(true);
      expect(grainFill(o, true)).toBe(Math.round(o / 128));
    }
    expect([grainFill(0, false), grainFill(32768, false), grainFill(0, true), grainFill(32768, true)]).toEqual([0, 256, 0, 256]);
  });

  for (const paint of [false, true]) {
    it(`${paint ? 'paint' : 'graphite'}: fill nothing at no opacity, everything at full; more pressure fills more; the lowest heights (the tooth's peaks) first`, () => {
    for (const amount of [25, 50, 100]) {
      const rows = grainRows(amount, paint);
      expect(rows.length).toBe(257 * 256);
      for (let g = 0; g < 256; g++) {
        expect(rows[g]).toBe(0);
        expect(rows[256 * 256 + g]).toBe(Math.round(amount * 32768 / 100));
        for (let t = 1; t <= 256; t++) expect(rows[t * 256 + g]).toBeGreaterThanOrEqual(rows[(t - 1) * 256 + g]);
        if (g) for (let t = 0; t <= 256; t++) expect(rows[t * 256 + g]).toBeLessThanOrEqual(rows[t * 256 + g - 1]);
      }
    }
    expect(grainRows(50, paint)).toBe(grainRows(50, paint));             // made once per amount
    });

    it(`${paint ? 'paint' : 'graphite'}: keep the stroke's tone: over the paper a dab lays its opacity on average, however much grain`, () => {
      for (const amount of [25, 50, 100]) {
        const rows = grainRows(amount, paint);
        for (let o = 1024; o <= 32768; o += 1024) {
          const base = o - Math.round(o * amount / 100), row = grainFill(o, paint) * 256;
          let sum = 0;
          for (let g = 0; g < 256; g++) sum += base + rows[row + g];
          expect(Math.abs(sum / 256 - o) / 32768, `amount ${amount}, o ${o}`).toBeLessThan(0.01);
        }
      }
    });
  }

  it('paint covers the tooth it reaches fully; graphite lays a grey there as light as the touch', () => {
    const o = 0x2000, paint = grainRows(100, true), graphite = grainRows(100, false);
    expect(Math.max(...paint.subarray(grainFill(o, true) * 256, grainFill(o, true) * 256 + 256))).toBe(32768);
    expect(Math.max(...graphite.subarray(grainFill(o, false) * 256, grainFill(o, false) * 256 + 256))).toBe(16384);   // √¼
  });
});

// One pencil dab of `size` at (cx, cy) (canvas px) on a blank layer, with the pencil's grain and edge.
function pencilDab(texture, size, cx, cy, opacity = 0x8000) {
  const { device, layer } = makeDevice(1, 96, 96);
  device.setGrain(PENCIL, texture[0]); device.setEdge(PENCIL, texture[1]);
  device.setPencilColor(0x000000);
  device.setPaintTool(PENCIL);
  device.recorder.begin(layer);
  device.__draw(Math.round(cx * 65536), Math.round(cy * 65536), size, opacity);
  return { device, alpha: (x, y) => layer.colorBuffer[x + y * 96] >>> 24, px: layer.colorBuffer };
}

describe('grainy and soft dabs', () => {
  it('the grain is fixed to the canvas, not to the brush: two dabs anywhere lay the same tone on the pixels both cover fully', () => {
    const o = 0x3000;
    const a = pencilDab([100, 0], 40, 40, 44, o), b = pencilDab([100, 0], 40, 53.5, 50.25, o);
    const rows = grainRows(100, false), base = o - o, row = grainFill(o, false) * 256;
    let both = 0, alike = 0, varied = new Set();
    for (let y = 42; y < 54; y++) for (let x = 44; x < 52; x++) {          // fully inside both
      both++;
      if (a.alpha(x, y) === b.alpha(x, y)) alike++;
      // and it is the grain's formula at the canvas pixel: base + rows[fill + height(x, y)], fully covered
      expect(a.device.aaBuffer[x + y * 96]).toBe(((base + rows[row + heightAt(x, y)]) * 255 * 257 + 257) >>> 16);
      varied.add(a.alpha(x, y));
    }
    expect(alike).toBe(both);
    expect(varied.size).toBeGreaterThan(20);                             // and it is a grain, not a flat tone
  });

  it('a light touch catches the tooth\'s peaks only, faintly; pressure fills more of it, darker', () => {
    const stats = [0x0400, 0x2000, 0x5000, 0x8000].map((o) => {
      const { alpha } = pencilDab([100, 0], 50, 48, 48, o);
      let empty = 0, sum = 0, max = 0;
      for (let y = 32; y < 64; y++) for (let x = 32; x < 64; x++) { const a = alpha(x, y); if (a === 0) empty++; sum += a; max = Math.max(max, a); }
      return { empty: empty / 1024, mean: sum / 1024 / 255, max: max / 255, o: o / 0x8000 };       // well inside the disc
    });
    expect(stats[0].empty).toBeGreaterThan(0.5);                         // mostly bare paper
    expect(stats[0].max).toBeLessThan(0.25);                             // what it catches is light
    for (let i = 1; i < stats.length; i++) {
      expect(stats[i].empty).toBeLessThanOrEqual(stats[i - 1].empty);
      expect(stats[i].mean).toBeGreaterThan(stats[i - 1].mean);
      expect(stats[i].max).toBeGreaterThan(stats[i - 1].max);
    }
    expect(stats[1].empty).toBeLessThan(stats[0].empty);
    for (const s of stats) expect(Math.abs(s.mean - s.o), JSON.stringify(s)).toBeLessThan(0.04);   // the tone is the opacity's
    expect([stats[3].empty, stats[3].mean]).toEqual([0, 1]);             // full opacity fills it all
  });

  it('a soft edge is full at the core and fades smoothly to nothing at the rim, concentric with the dab', () => {
    const { alpha } = pencilDab([0, 0], 40, 48, 48);                     // hard: the plain disc
    const soft = pencilDab([0, 50], 40, 48, 48);
    // the disc of radius 20 is centred on pixel 47's centre (a dab at x covers [x - 20.5, x + 19.5])
    expect([alpha(47, 47), soft.alpha(47, 47), soft.alpha(47 + 9, 47)]).toEqual([255, 255, 255]);   // the core: half the radius
    let prev = 256;
    for (let x = 47; x < 70; x++) {                                      // outwards along a row
      const a = soft.alpha(x, 47);
      expect(a).toBeLessThanOrEqual(prev);
      expect(a).toBeLessThanOrEqual(alpha(x, 47));
      prev = a;
    }
    expect(soft.alpha(57, 47)).toBe(255);                                // the core's rim
    expect(soft.alpha(59, 47)).toBeGreaterThan(230);                     // then fading, smoothly
    expect(soft.alpha(59, 47)).toBeLessThan(255);
    expect([soft.alpha(67, 47), alpha(66, 47)]).toEqual([0, 255]);       // nothing at the rim the hard disc fills
    expect(soft.alpha(66, 47)).toBeLessThan(16);
    for (let y = 20; y < 75; y++) for (let x = 20; x < 75; x++) {
      expect(soft.alpha(x, y), `${x},${y}`).toBe(soft.alpha(94 - x, y));                 // mirror images: concentric
      expect(soft.alpha(x, y), `${x},${y}`).toBe(soft.alpha(y, x));
    }
  });

  it('a dab of 1 or 2 px keeps its soft edge wherever it falls: about half the paint of a hard one, never none', () => {
    // a fully soft edge fades from the centre to the rim, so it keeps half the disc's paint (the integral of
    // 1 - smoothstep over the squared radius); taken at pixel centres only, a 1 px dab between them had none
    const total = (texture, size, cx, cy) => {
      const { px } = pencilDab(texture, size, cx, cy);                 // full opacity
      let sum = 0;
      for (const v of px) sum += v >>> 24;
      return sum;
    };
    for (const size of [1, 2]) {
      for (const f of [0, 0.25, 0.5, 0.75]) for (const g of [0, 0.5]) {
        const hard = total([0, 0], size, 40 + f, 40 + g), soft = total([0, 100], size, 40 + f, 40 + g);
        const half = total([0, 50], size, 40 + f, 40 + g);
        const at = `size ${size} at +${f},+${g}`;
        expect(soft / hard, at).toBeGreaterThan(0.4);
        expect(soft / hard, at).toBeLessThan(0.65);
        expect(half, at).toBeGreaterThan(soft);
        expect(half, at).toBeLessThan(hard);
      }
    }
  });

  it('the dry brush leaves the tooth\'s valleys bare at a light touch, and fills them at full opacity', () => {
    const bare = (opacity) => {
      const { device, layer } = makeDevice(1, 96, 96);
      device.setGrain(BRUSH, 100); device.setEdge(BRUSH, 0);
      device.setBrushColor(0x2050a0);
      device.setPaintTool(BRUSH); device.setBrushSize(BRUSH, 30); device.opacity = opacity;
      device.beginStroke(20, 48, 0, 'mouse');
      for (let x = 22; x <= 76; x += 2) device.moveStroke(x, 48, 0);
      device.endStroke();
      let empty = 0;
      for (let y = 40; y < 56; y++) for (let x = 30; x < 66; x++) if ((layer.colorBuffer[x + y * 96] >>> 24) === 0) empty++;
      return empty / (16 * 36);
    };
    const light = bare(40), full = bare(100);
    expect(light).toBeGreaterThan(0.3);
    expect(light).toBeLessThan(0.8);
    expect(full).toBe(0);
  });
});

describe('grain and edge at 0 are the plain dab, bit for bit', () => {
  // The textured rasterizers made to run with grain 0 and a hard edge, against the goldens of the plain ones.
  const forced = (d) => {
    d.__useTool = function (tool, texture) {
      Device.prototype.__useTool.call(this, tool, texture);
      if (tool === BRUSH || tool === PENCIL) {
        this.texture = { grain: 0, edge: 0 };
        this.__draw = tool === BRUSH ? this.__drawBrushTextured : this.__drawGraphite;
      }
    };
  };
  // (on Smooth: a surface's tooth is grain the forced rasterizer would drop)
  for (const c of CASES.filter((c) => !c.texture && !c.tip && !c.surface && (c.tool === BRUSH || c.tool === PENCIL))) {
    it(`${c.key}: the textured rasterizer at 0 matches every stroke of the plain one's golden`, () => {
      let used = 0;
      const hashes = battery(makeDevice, c.tool, c.dpr, (d) => {
        d.dabSpacing = false;
        if (c.mixing) d.setMixing(c.mixing);
        forced(d);
        const draw = c.tool === BRUSH ? 'drawBrushTextured' : 'drawGraphite';
        const orig = d['__' + draw];
        d['__' + draw] = function () { used++; return orig.apply(this, arguments); };
      }, c.ground);
      expect(used).toBeGreaterThan(1000);
      expect(hashes.findIndex((h, i) => h !== GOLDEN[c.key][i]), 'first differing stroke').toBe(-1);
    });
  }

  it('a preset with neither (Round, Detail) keeps the plain rasterizer: the device picks it at 0', () => {
    const { device } = makeDevice(1, 32, 32);
    device.setGrain(BRUSH, 0); device.setEdge(BRUSH, 0);
    device.setPaintTool(BRUSH);
    expect(device.__draw).toBe(Device.prototype.__drawBrush);
    device.setGrain(PENCIL, 0); device.setEdge(PENCIL, 0);
    device.setPaintTool(PENCIL);
    expect(device.__draw).toBe(Device.prototype.__drawPencil);
  });
});
