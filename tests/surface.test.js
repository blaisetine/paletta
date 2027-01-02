// Painting surfaces (rendering/surface.js, grain.js, relief.js): each surface's tooth is the same bytes
// everywhere and seamless across its bands; its relief lights the display only, never past a channel, and the
// eyedropper sees through it; the paint brushes catch the surface's base tooth, the knife and the eraser never.
import { describe, it, expect, vi } from 'vitest';
import fs from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { SURFACES, DEFAULT_PAPER, isPaper } from '../js/rendering/surface.js';
import { grainTile, grainStagger, surfaceHeights, grainRows, grainFill } from '../js/rendering/grain.js';
import { reliefTable, newLight, reliefLight, lightRect, surfaceRelief } from '../js/rendering/relief.js';
import { PaintTool } from '../js/tools/paintTools.js';
import { Device } from '../js/device.js';
import { PaintDocument } from '../js/document.js';
import { makeDevice, stroke } from './helpers.js';
import { fnv } from './strokeBattery.js';

const BRUSH = PaintTool.BRUSH, PENCIL = PaintTool.PENCIL, ERASER = PaintTool.ERASER, KNIFE = PaintTool.KNIFE;
const NEW = SURFACES.filter((s) => s.id !== 'smooth');
const PINNED = { smooth: 'e34092c3', canvas: 'd6559d95', linen: '7539dc9d', coldpress: '43ba958d' };
const src = (file) => fs.readFileSync(path.join(path.dirname(fileURLToPath(import.meta.url)), '..', 'js', 'rendering', file), 'utf8')
  .replace(/\/\/.*$/gm, '');

// the grain height under canvas pixel (x, y), as the rasterizers and the relief index the tile
const heightAt = (id, x, y) => grainTile(id)[((y & 255) << 8) | ((x + (y >> 8) * grainStagger(id)) & 255)];

describe('the surfaces\' grain tiles', () => {
  it('are the same bytes on every engine and run: pinned, and made with integer maths only', () => {
    expect(SURFACES.map((s) => s.id)).toEqual(Object.keys(PINNED));
    for (const s of SURFACES) {
      const t = grainTile(s.id);
      expect(t.length).toBe(65536);
      expect(fnv(t), s.id).toBe(PINNED[s.id]);
      expect(grainTile(s.id)).toBe(t);                                     // made once
    }
    expect(grainTile()).toBe(grainTile('smooth'));                         // Smooth: the original paper grain
    for (const file of ['grain.js', 'surface.js']) expect(src(file)).not.toMatch(/Math\.(sin|cos|tan|atan2?|pow|exp|log|random|hypot)\b/);
  });

  it('hold every height 0–255 equally often, from heights within the ranks\' 24 bits', () => {
    for (const s of SURFACES) {
      const counts = new Array(256).fill(0);
      for (const v of grainTile(s.id)) counts[v]++;
      expect(counts.every((c) => c === 256), s.id).toBe(true);
      const raw = surfaceHeights(s.id);
      expect(raw.every((v) => v >= 0 && v < 1 << 24), s.id).toBe(true);
    }
  });

  it('Smooth keeps its 97 px stagger; the others wrap sheared at 96 px and show no seam between bands', () => {
    expect(SURFACES.map((s) => [s.id, grainStagger(s.id)])).toEqual([['smooth', 97], ['canvas', 96], ['linen', 96], ['coldpress', 96]]);
    // the mean height step from a row to the next across a band's edge (rows 255 to 256, 511 to 512), against
    // the mean step between rows inside a band: alike when the surface continues across the edge
    const seam = (id) => {
      let across = 0, inside = 0, n = 0;
      for (let x = 0; x < 1024; x++) {
        for (const y of [255, 511]) across += Math.abs(heightAt(id, x, y) - heightAt(id, x, y + 1));
        for (const y of [100, 400]) inside += Math.abs(heightAt(id, x, y) - heightAt(id, x, y + 1));
        n += 2;
      }
      return (across / n) / (inside / n);
    };
    for (const s of NEW) expect(seam(s.id), s.id).toBeLessThan(1.25);
    // the check sees a seam where there is one: Smooth's tile wraps plainly and its bands shift by 97 px
    expect(seam('smooth')).toBeGreaterThan(1.25);
  });

  // The brush's dab leans on both to leave a pixel as it is (Device.__dabTextured's interior).
  it('a paint brush\'s grain rises with the fill level and falls with the tooth\'s rank, at every amount', () => {
    for (let amount = 0; amount <= 100; amount++) {
      const rows = grainRows(amount, true);
      for (let t = 0; t < rows.length / 256; t++) for (let g = 0; g < 256; g++) {
        const v = rows[t * 256 + g];
        if ((t > 0 && v < rows[(t - 1) * 256 + g]) || (g > 0 && v > rows[t * 256 + g - 1])) {
          throw new Error(`amount ${amount}: fill ${t}, rank ${g}`);
        }
      }
    }
  });

  it('a painting\'s paper is a known surface and a whole texture percent; a new painting is on Canvas at 50 %', () => {
    expect(DEFAULT_PAPER).toEqual({ surface: 'canvas', texture: 50 });
    for (const p of [DEFAULT_PAPER, { surface: 'smooth', texture: 0 }, { surface: 'linen', texture: 100 }]) expect(isPaper(p)).toBe(true);
    for (const p of [null, 'canvas', {}, { surface: 'rough', texture: 50 }, { surface: 'toString', texture: 50 },
                     { surface: 'canvas', texture: 50.5 }, { surface: 'canvas', texture: 101 }, { surface: 'canvas' }]) {
      expect(isPaper(p), JSON.stringify(p)).toBe(false);
    }
  });
});

// A flat colour `c` (grey, or A|B|G|R when above 255) over the whole tile, lit by `surface` at `texture` on paper
// `bg`: the tile's pixels.
function litTile(surface, texture, c, bg = 0xff010203) {
  const light = newLight(), px = new Uint32Array(65536);
  reliefLight(surface, texture, bg, light);
  px.fill(c > 255 ? c : (0xff000000 | c * 0x10101) >>> 0);
  lightRect(px, 256, 0, 0, 256, 256, light, grainStagger(surface));
  return px;
}

describe('the relief', () => {
  it('none on Smooth or at texture 0', () => {
    expect(reliefTable('smooth', 100, 0xffffffff)).toBe(null);
    for (const s of NEW) expect(reliefTable(s.id, 0, 0xffffffff)).toBe(null);
    expect(surfaceRelief('smooth').every((v) => v === 0)).toBe(true);
  });

  it('never takes a channel past 255 or below 0, nor into its neighbour: a grey stays a grey, alpha is kept', () => {
    for (const s of NEW) for (const texture of [1, 37, 50, 100]) {
      for (let c = 0; c < 256; c += 5) {
        const px = litTile(s.id, texture, c);
        for (let i = 0; i < px.length; i++) {
          const p = px[i], r = p & 0xff;
          if ((p >>> 24) !== 0xff || ((p >>> 8) & 0xff) !== r || ((p >>> 16) & 0xff) !== r) {
            throw new Error(`${s.id} @${texture}: grey ${c} lit to ${p.toString(16)} at ${i}`);
          }
        }
      }
    }
  });

  it('lights each channel by its own tone, the same way for a colour, a grey and the paper\'s colour', () => {
    const chan = (px, i, k) => (px[i] >>> (8 * k)) & 0xff;
    for (const s of NEW) {
      for (const [r, g, b] of [[20, 128, 250], [255, 0, 77], [200, 201, 199]]) {
        const colour = (0xff000000 | (b << 16) | (g << 8) | r) >>> 0;
        const lit = litTile(s.id, 50, colour), asPaper = litTile(s.id, 50, colour, colour);
        const greys = [r, g, b].map((c) => litTile(s.id, 50, c));
        for (let i = 0; i < 65536; i++) {
          for (let k = 0; k < 3; k++) {
            if (chan(lit, i, k) !== chan(greys[k], i, 0)) throw new Error(`${s.id}: ${colour.toString(16)} channel ${k} at ${i}`);
          }
        }
        expect(asPaper.every((v, i) => v === lit[i]), s.id).toBe(true);
      }
    }
  });

  // §13.3: a flat colour keeps its tone within a code wherever the light has room both ways; the bare white
  // paper keeps its shadowed valleys, a little darker (its colour is the lit peaks'), and black its lit peaks.
  // The texture's strength at each tone, the mean change, is that of lifting the lights by d · (255 − c) / 2
  // and multiplying the shadows by 1 + d.
  it('keeps the tone of a flat colour through the mid tones, darkens white a little, shows the texture as strong', () => {
    for (const s of NEW) {
      const rel = surfaceRelief(s.id), spread = [];
      for (const texture of [50, 100]) {
        const shift = (c) => { let sum = 0; for (const p of litTile(s.id, texture, c)) sum += p & 0xff; return sum / 65536 - c; };
        for (let c = 48; c < 208; c++) {
          expect(Math.abs(shift(c)), `${s.id} @${texture}, grey ${c}`).toBeLessThan(1);
        }
        const white = shift(255), black = shift(0);
        expect(white, `${s.id} @${texture}`).toBeLessThan(-8 * texture / 50);
        expect(white, `${s.id} @${texture}`).toBeGreaterThan(-11 * texture / 50);
        expect(black, `${s.id} @${texture}`).toBeGreaterThan(3 * texture / 50);
        for (const c of [0, 64, 128, 192, 255]) {
          let want = 0, swing = 0, sq = 0;
          for (const v of rel) { const d = v * texture / 12800; want += d < 0 ? -c * d : d * (255 - c) / 2; }
          const px = litTile(s.id, texture, c);
          for (const p of px) { const v = (p & 0xff) - c; swing += Math.abs(v); sq += v * v; }
          expect(Math.abs(swing - want) / 65536, `${s.id} @${texture}, grey ${c}`).toBeLessThan(0.15);
          if (c === 128) spread.push(Math.sqrt(sq / 65536));
        }
      }
      expect(spread[0], s.id).toBeGreaterThan(3);                          // visible at 50 %
      expect(spread[1], s.id).toBeGreaterThan(spread[0] * 1.6);
    }
  });
});

// A device on Canvas at texture 100, W2×H2 (5×5 lighting tiles, the last row short), one layer of opaque noise
// with a transparent pixel in 5, at `zoom`; `view` maps the window's points to the canvas (default: it all shows).
const W2 = 160, H2 = 130;
function scene(zoom, view, lighting = true) {
  const made = makeDevice(1, W2, H2);
  made.doc.setPaper({ surface: 'canvas', texture: 100 }, made.device.bgColor);
  let seed = 7;
  const px = made.layer.colorBuffer;
  for (let i = 0; i < px.length; i++) {
    seed = (seed * 1103515245 + 12345) & 0x7fffffff;
    px[i] = i % 5 ? (0xff000000 | (seed >>> 7)) >>> 0 : 0;
  }
  made.device.cvTransform = { ...made.device.cvTransform, s: zoom };
  if (view) made.device.toCanvasCoords = view;
  made.device.setDisplayLighting(lighting);
  return made;
}
// The display `made` should show when settled: its composite (a twin's, unlit), lit as its zoom and paper say.
function settled(made) {
  const twin = scene(1, undefined, false);
  twin.doc.setPaper(made.doc.paper, made.doc.bgColor);
  twin.device.present(0, 0, W2, H2);
  const px = twin.device.displayBuffer.slice(), table = reliefTable(made.doc.paper.surface, made.device.__reliefTexture(), made.doc.bgColor);
  if (table) lightRect(px, W2, 0, 0, W2, H2, table, grainStagger(made.doc.paper.surface));
  return { raw: twin.device.displayBuffer.slice(), lit: px };
}
// Whether the display shows `want` over the pixel rect [x0, x1) × [y0, y1).
const shows = (d, want, x0, y0, x1, y1) => {
  for (let y = y0; y < y1; y++) for (let x = x0; x < x1; x++) if (d.displayBuffer[x + y * W2] !== want[x + y * W2]) return false;
  return true;
};
// the window shows canvas x 70–100, y 40–70: its tiles are columns 2–3, rows 1–2
const PART = (x, y) => ({ x: 70 + (x / 1024) * 30, y: 40 + (y / 768) * 30 });
const PART_TILES = [2 + 1 * 5, 3 + 1 * 5, 2 + 2 * 5, 3 + 2 * 5];

describe('the display\'s lighting, in turn', () => {
  it('fades with the zoom: full at 50 % (in device pixels a canvas pixel) and more, none at 12.5 % and less', () => {
    const at = (zoom) => scene(zoom).device.__reliefTexture();
    expect([1, 0.5, 0.3125, 0.125, 0.1].map(at)).toEqual([100, 100, 50, 0, 0]);
    const far = scene(0.1), { raw } = settled(far);
    far.device.present(0, 0, W2, H2); far.device.settleDisplay();
    expect(far.device.displayBuffer).toEqual(raw);                                   // the paint, unlit
  });

  it('below 50 %, a whole present shows the composite at once and lights it in idle slices; settleDisplay finishes it', () => {
    vi.useFakeTimers();
    try {
      const m = scene(0.3), want = settled(m);
      m.device.present(0, 0, W2, H2);
      expect(m.device.displayBuffer).toEqual(want.raw);
      vi.runAllTimers();
      expect(m.device.displayBuffer).toEqual(want.lit);
      const n = scene(0.3);
      n.device.present(0, 0, W2, H2);
      n.device.settleDisplay();
      expect(n.device.displayBuffer).toEqual(want.lit);
      vi.runAllTimers();                                                              // nothing lit twice
      expect(n.device.displayBuffer).toEqual(want.lit);
      // the export's canvas is the lit picture
      const e = scene(0.3);
      e.device.present(0, 0, W2, H2);
      e.device.getCanvas();
      expect(e.device.displayBuffer).toEqual(want.lit);
    } finally {
      vi.useRealTimers();
    }
  });

  it('at 50 % or more, what is on the screen is lit at once; the rest waits, and below 50 % the screen\'s tiles go first', () => {
    vi.useFakeTimers();
    try {
      const m = scene(1, PART), want = settled(m);
      m.device.present(0, 0, W2, H2);
      expect(shows(m.device, want.lit, 64, 32, 128, 96)).toBe(true);
      expect(shows(m.device, want.raw, 0, 0, 32, 32)).toBe(true);
      m.device.settleDisplay();
      expect(m.device.displayBuffer).toEqual(want.lit);
      const far = scene(0.3, PART), s = far.device.__lighting(false);
      far.device.present(0, 0, W2, H2);
      expect(Array.from(s.queue.subarray(0, 4))).toEqual(PART_TILES);
      expect(s.tail).toBe(25);
    } finally {
      vi.useRealTimers();
    }
  });

  it('a composite over waiting tiles settles them first, and lights no pixel twice; the eyedropper reads the paint there', () => {
    vi.useFakeTimers();
    try {
      const m = scene(0.3), want = settled(m);
      m.device.present(0, 0, W2, H2);
      m.device.present(40, 40, 90, 75);                                              // a stroke's rect
      expect(shows(m.device, want.lit, 32, 32, 96, 96)).toBe(true);
      expect(shows(m.device, want.raw, 0, 0, 32, 32)).toBe(true);
      const p = want.raw[150 + 120 * W2];
      expect(m.device.getPixelColor(150, 120)).toBe(((p & 0xff) << 16) | (p & 0xff00) | ((p >>> 16) & 0xff));
      m.device.settleDisplay();
      expect(m.device.displayBuffer).toEqual(want.lit);
    } finally {
      vi.useRealTimers();
    }
  });

  it('a back buffer made again while tiles wait to be lit composites them again too', () => {
    vi.useFakeTimers();
    try {
      const m = scene(0.3);
      m.device.present(0, 0, W2, H2);
      m.doc.setPaper(m.doc.paper, 0xff203040);                                        // a new paper colour
      m.device.present(0, 0, 8, 8);
      m.device.settleDisplay();
      expect(m.device.displayBuffer).toEqual(settled(m).lit);
    } finally {
      vi.useRealTimers();
    }
  });

  it('relight composites again only what it lights at once; the other tiles keep what they show until settled', () => {
    vi.useFakeTimers();
    try {
      const m = scene(1, PART), old = settled(m).lit;
      m.device.present(0, 0, W2, H2); m.device.settleDisplay();
      m.doc.setPaper({ surface: 'canvas', texture: 40 }, m.doc.bgColor);
      const want = settled(m);
      m.device.relight();
      expect(shows(m.device, want.lit, 64, 32, 128, 96)).toBe(true);
      expect(shows(m.device, old, 0, 0, 32, 32)).toBe(true);
      vi.runAllTimers();
      expect(m.device.displayBuffer).toEqual(want.lit);
      // zoomed out: nothing changes at once; settled, the new lighting; the texture at 0, the paint
      const far = scene(0.3), before = settled(far).lit;
      far.device.present(0, 0, W2, H2); far.device.settleDisplay();
      far.doc.setPaper({ surface: 'linen', texture: 70 }, far.doc.bgColor);
      far.device.relight();
      expect(far.device.displayBuffer).toEqual(before);
      far.device.settleDisplay();
      expect(far.device.displayBuffer).toEqual(settled(far).lit);
      far.doc.setPaper({ surface: 'linen', texture: 0 }, far.doc.bgColor);
      far.device.relight(); far.device.settleDisplay();
      expect(far.device.displayBuffer).toEqual(settled(far).raw);
    } finally {
      vi.useRealTimers();
    }
  });

  it('an image has the relief at full strength, a thumbnail none, whatever the zoom; the video, the screen\'s', () => {
    const made = [], create = document.createElement;
    document.createElement = (tag) => {
      const e = create(tag), ctx = e.getContext('2d');
      ctx.putImageData = (img) => { e.pixels = new Uint32Array(img.data.buffer).slice(); };
      made.push(e);
      return e;
    };
    try {
      const far = scene(0.3);
      far.device.present(0, 0, W2, H2);
      const full = scene(1), { lit } = settled(full), { raw } = settled(far);
      const image = far.device.getPicture(), thumb = far.device.getPicture(16);
      expect(made.length).toBe(2);
      expect(image.pixels).toEqual(lit);                                              // texture 100, not 47
      expect(thumb.pixels).toEqual(raw);                                              // a tenth: no relief
      expect(far.device.getCanvas()).toBe(far.device.canvas);                         // the screen's, settled
      expect(far.device.displayBuffer).toEqual(settled(far).lit);
      // what the display shows already: its own canvas
      full.device.present(0, 0, W2, H2);
      expect(full.device.getPicture()).toBe(full.device.canvas);
      expect(made.length).toBe(2);
    } finally {
      document.createElement = create;
    }
  });

  it('a relight cut short goes on from where it stopped, not from the screen\'s top again', () => {
    vi.useFakeTimers();
    try {
      const m = scene(0.3), s = m.device.__lighting(false);
      m.device.present(0, 0, W2, H2); m.device.settleDisplay();
      m.device.relight();
      s.head = 12;                                                                    // a slice lit tiles 0–11
      m.device.relight();
      expect(Array.from(s.queue.subarray(0, 6))).toEqual([10, 11, 12, 13, 14, 15]);     // from row 2
      expect(s.tail).toBe(25);
    } finally {
      vi.useRealTimers();
    }
  });
});

// A device on `paper` with one layer of `fill`, presented.
function onPaper(paper, fill, W = 64, H = 48) {
  const made = makeDevice(1, W, H);
  made.doc.setPaper(paper, made.device.bgColor);
  if (fill !== undefined) made.layer.colorBuffer.fill(fill);
  made.device.present(0, 0, W, H);
  return made;
}

describe('the relief on the display', () => {
  it('lights the display only: the layers and the back buffer stay the paint; a present never lights twice', () => {
    const lit = onPaper({ surface: 'canvas', texture: 100 }, 0xff4080c0), flat = onPaper({ surface: 'canvas', texture: 0 }, 0xff4080c0);
    expect(lit.layer.colorBuffer.every((v) => v === 0xff4080c0)).toBe(true);
    expect(flat.device.displayBuffer.every((v) => v === 0xff4080c0)).toBe(true);                // texture 0: the paint
    const shown = lit.device.displayBuffer.slice();
    expect(new Set(shown).size).toBeGreaterThan(20);
    lit.device.present(0, 0, 64, 48);
    lit.device.present(8, 8, 40, 30);
    expect(lit.device.displayBuffer).toEqual(shown);
    // the texture changes the display, not a pixel of the painting
    lit.doc.setPaper({ surface: 'canvas', texture: 30 }, lit.device.bgColor);
    lit.device.present(0, 0, 64, 48);
    expect(lit.layer.colorBuffer.every((v) => v === 0xff4080c0)).toBe(true);
    expect(lit.device.displayBuffer).not.toEqual(shown);
    // a new paper colour shows under transparent paint, through the back buffer
    const bare = onPaper({ surface: 'smooth', texture: 0 });
    bare.doc.setPaper({ surface: 'smooth', texture: 0 }, 0xff203040);
    bare.device.present(0, 0, 64, 48);
    expect(bare.device.displayBuffer.every((v) => v === 0xff203040)).toBe(true);
  });

  it('the eyedropper takes the paint, not its lit colour, and leaves the display as it was', () => {
    const { device } = onPaper({ surface: 'coldpress', texture: 100 }, 0xff4080c0);
    const shown = device.displayBuffer.slice();
    let lit = 0;
    for (let y = 0; y < 48; y += 3) for (let x = 0; x < 64; x += 3) {
      expect(device.getPixelColor(x + 0.5, y + 0.25)).toBe(0xc08040);      // 0xRRGGBB of A|B|G|R 0xff4080c0
      // the known-bad reading, the display (what the canvas shows), is the lit colour
      const p = shown[x + y * 64];
      if ((((p & 0xff) << 16) | (p & 0xff00) | ((p >>> 16) & 0xff)) !== 0xc08040) lit++;
    }
    expect(lit).toBeGreaterThan(100);
    expect(device.displayBuffer).toEqual(shown);
    expect(device.getPixelColor(-1, 3)).toBe(0);
    expect(device.getPixelColor(64, 3)).toBe(0);
  });
});

// The layer after the same few strokes of `tool` (at a light pen pressure, from a stated opacity), on `surface`,
// with `grain` set.
function paint(surface, tool, grain, tip = 0, opacity = 60, pressure = 0.35, pointer = 'pen') {
  const { device, layer, doc } = makeDevice(1, 96, 64);
  doc.setPaper({ surface, texture: 50 }, device.bgColor);
  layer.colorBuffer.fill(0xff3060c0);
  if (grain !== undefined) device.setGrain(tool, grain);
  if (tip) device.setTip(tool, tip);
  device.setBrushColor(0x20a040); device.setPencilColor(0x202020); device.setPaintTool(tool); device.opacity = opacity;
  for (let k = 0; k < 4; k++) stroke(device, tool, 14 + 4 * k, [[6, 8 + 12 * k], [40, 14 + 12 * k], [90, 10 + 12 * k]], () => pressure, pointer);
  return { device, pixels: layer.colorBuffer.slice() };
}
const same = (a, b) => a.length === b.length && a.every((v, i) => v === b[i]);

describe('the surface\'s tooth', () => {
  it('a paint brush catches at least the surface\'s base tooth, through the grain formula: max(its grain, the tooth)', () => {
    for (const s of NEW) {
      const round = paint(s.id, BRUSH, 0).pixels;
      expect(same(round, paint(s.id, BRUSH, s.tooth).pixels), s.id).toBe(true);           // grain 0 paints with the tooth
      expect(same(round, paint(s.id, BRUSH, s.tooth - 5).pixels), s.id).toBe(true);       // and less than it too
      expect(same(round, paint('smooth', BRUSH, 0).pixels), s.id).toBe(false);           // it shows, at a light touch
      expect(same(paint(s.id, BRUSH, 100).pixels, paint(s.id, BRUSH, 100).pixels)).toBe(true);
      expect(same(paint(s.id, BRUSH, 60).pixels, paint(s.id, BRUSH, s.tooth).pixels), s.id).toBe(false);   // more grain: its own
      expect(same(paint(s.id, BRUSH, 0, 1).pixels, paint(s.id, BRUSH, s.tooth, 1).pixels), s.id).toBe(true); // a Flat too
    }
    // and the tooth is the surface's grain: Canvas's tile, not Smooth's
    expect(same(paint('canvas', BRUSH, 20).pixels, paint('smooth', BRUSH, 20).pixels)).toBe(false);
  });

  // The tooth follows the pen's pressure (§13.1): the fill level is the opacity times the depth, from the peaks at
  // the lightest touch to the whole tooth at full pressure; a mouse or a finger is full pressure.
  it('a brush at 100 % opacity fills the whole tooth at full pressure, and without pressure (mouse): as on Smooth', () => {
    for (const s of NEW) {
      for (const [pressure, pointer] of [[1, 'pen'], [0.5, 'mouse'], [0.5, 'touch']]) {
        const at = `${s.id}, ${pointer} at ${pressure}`;
        expect(same(paint(s.id, BRUSH, 0, 0, 100, pressure, pointer).pixels, paint('smooth', BRUSH, 0, 0, 100, pressure, pointer).pixels), at).toBe(true);
        expect(same(paint(s.id, BRUSH, 0, 1, 100, pressure, pointer).pixels, paint('smooth', BRUSH, 0, 1, 100, pressure, pointer).pixels), at).toBe(true);
      }
    }
  });

  it('a lighter touch of the pen catches the tooth\'s peaks only, and so lays less; the valleys take the rest of the tooth\'s share', () => {
    const stats = [0.1, 0.35].map((pressure) => {                                // pen forces: the curve's 0.2 and 0.7
      const { device, layer, doc } = makeDevice(1, 96, 64);
      doc.setPaper({ surface: 'canvas', texture: 50 }, device.bgColor);
      layer.colorBuffer.fill(0);                                                // bare: the alpha is what the dab laid
      device.setGrain(BRUSH, 0); device.setBrushColor(0x20a040); device.setPaintTool(BRUSH); device.opacity = 100;
      device.setPressureSize(BRUSH, 0);                                         // the same size at any pressure
      stroke(device, BRUSH, 24, [[10, 32], [86, 32]], () => pressure);
      let full = 0, n = 0, sum = 0, min = 255;
      for (let y = 26; y < 38; y++) for (let x = 30; x < 66; x++) {             // well inside the stroke
        const a = layer.colorBuffer[x + y * 96] >>> 24;
        n++; if (a === 255) full++;
        sum += a; min = Math.min(min, a);
      }
      return { full: full / n, mean: sum / n / 255, min };
    });
    const [light, firm] = stats;
    expect(light.full).toBeGreaterThan(0.1);                                    // its peaks take the paint whole
    expect(light.full).toBeLessThan(0.6);                                       // the valleys do not
    expect(light.min).toBe(Math.round(255 * 0.8));                              // they keep the 80 % the 20 % tooth leaves
    expect(firm.full).toBeGreaterThan(light.full + 0.15);                       // pressing harder fills more of it
    expect(light.mean).toBeLessThan(firm.mean);                                 // and so lays more
    expect(firm.mean).toBeLessThan(1);
  });

  it('the depth: full without pressure; from the peaks (a quarter of the tooth) at the lightest touch to all of it, linear in the curve\'s output', () => {
    const { device } = makeDevice(1, 32, 32);
    device.strokePen = false;
    expect([0, 0.5, 1].map((f) => device.calcDepth(f))).toEqual([0x8000, 0x8000, 0x8000]);
    device.strokePen = true;
    expect([0, 0.5, 1].map((f) => device.calcDepth(f))).toEqual([0x2000, 0x5000, 0x8000]);
  });

  it('on Smooth, and for the pencils (they never catch a surface\'s tooth), the depth changes nothing', () => {
    const dab = (surface, tool, depth) => {
      const { device, layer, doc } = makeDevice(1, 64, 64);
      doc.setPaper({ surface, texture: 50 }, device.bgColor);
      layer.colorBuffer.fill(0xff3060c0);
      device.setGrain(tool, 100); device.setPaintTool(tool); device.setBrushSize(tool, 30);
      device.recorder.begin(layer);
      device.__draw(32 << 16, 32 << 16, 30, 0x5000, depth);
      return layer.colorBuffer;
    };
    expect(same(dab('smooth', BRUSH, 0x2000), dab('smooth', BRUSH, 0x8000))).toBe(true);
    expect(same(dab('canvas', PENCIL, 0x2000), dab('canvas', PENCIL, 0x8000))).toBe(true);
    expect(same(dab('canvas', BRUSH, 0x2000), dab('canvas', BRUSH, 0x8000))).toBe(false);          // a paint brush on Canvas
  });

  it('on Smooth, a paint brush without grain keeps the plain rasterizer; on a textured surface it takes the textured one', () => {
    const { device, doc } = makeDevice(1, 32, 32);
    device.setGrain(BRUSH, 0); device.setEdge(BRUSH, 0); device.setPaintTool(BRUSH);
    expect(device.__draw).toBe(Device.prototype.__drawBrush);
    doc.setPaper({ surface: 'canvas', texture: 50 }, device.bgColor);                  // the surface changes: the brush follows
    expect(device.__draw).toBe(Device.prototype.__drawBrushTextured);
    expect(device.texture).toEqual({ grain: 0, edge: 0, tip: 0, tooth: 20, surface: 'canvas' });
    doc.setPaper({ surface: 'canvas', texture: 80 }, device.bgColor);                  // the texture does not
    expect(device.texture.tooth).toBe(20);
    doc.setPaper({ surface: 'smooth', texture: 80 }, device.bgColor);
    expect(device.__draw).toBe(Device.prototype.__drawBrush);
    // the pencil keeps its own grain (none here: the plain pencil), the knife and the eraser never have any
    doc.setPaper({ surface: 'canvas', texture: 50 }, device.bgColor);
    device.setGrain(PENCIL, 0); device.setEdge(PENCIL, 0); device.setPaintTool(PENCIL);
    expect(device.__draw).toBe(Device.prototype.__drawPencil);
    device.setPaintTool(KNIFE);
    expect([device.__draw, device.texture]).toEqual([Device.prototype.__drawKnife, null]);
    device.setPaintTool(ERASER);
    expect([device.__draw, device.texture]).toEqual([Device.prototype.__erase, null]);
  });

  // The pickup's contact (R1): the brush takes up paint where it touches the tooth, in proportion to how much it
  // lays there (the grain's term over the opacity); a valley it skips gives it nothing.
  it('a dry brush picks up nothing from the paint under it where it lays nothing', () => {
    const SIZE = 24, OPACITY = 40;
    const dab = (fill) => {
      const { device, layer, doc } = makeDevice(1, 96, 64);
      doc.setPaper({ surface: 'canvas', texture: 50 }, device.bgColor);
      layer.colorBuffer.fill(fill);
      device.setGrain(BRUSH, 100); device.setBrushColor(0x20a040); device.setPaintTool(BRUSH); device.opacity = OPACITY;
      device.setBrushSize(BRUSH, SIZE);
      const dabs = [], own = Device.prototype.__dabTextured;
      let cells = null;
      device.__dabTextured = function (...a) {
        dabs.push(a);
        own.apply(this, a);
        cells = cells || this.cbrushBufferP.slice();                                 // the footprint after the first
      };
      device.beginStroke(48, 32, 0.3, 'pen');
      device.moveStroke(50, 32, 0.3);
      expect(dabs.length).toBeGreaterThan(0);
      return { device, first: dabs[0], cells };
    };
    // the same first dab over the paint, and over nothing (no alpha: nothing to pick up)
    const over = dab(0xff3060c0), bare = dab(0);
    expect(over.first).toEqual(bare.first);
    const [cx, cy, size, opacity, depth] = over.first, w = size + 1, stride = over.device.maxBrushSize + 1;
    expect(opacity).toBeLessThan(0x8000);
    const x0 = (cx - (w << 15)) >> 16, y0 = (cy - (w << 15)) >> 16;
    // base: 0 at grain 100; the fill level, the opacity at the pen's depth
    const rows = grainRows(100, true), row = grainFill((opacity * depth + 0x4000) >> 15, true) * 256;
    let skipped = 0, took = 0;
    for (let y = 0; y < w; y++) for (let x = 0; x < w; x++) {
      const i = (x + y * stride) * 3, grain = rows[row + heightAt('canvas', x0 + x, y0 + y)];
      const same = [0, 1, 2].every((k) => over.cells[i + k] === bare.cells[i + k]);
      if (grain === 0) {
        expect(same, `cell ${x},${y}`).toBe(true);
        skipped++;
      } else if (!same) {
        took++;
      }
    }
    expect(skipped).toBeGreaterThan(50);                                              // a dry brush: many valleys
    expect(took).toBeGreaterThan(20);                                                 // and it picks up on the peaks
  });

  it('the knife and the eraser paint the same on every surface', () => {
    for (const tool of [KNIFE, ERASER]) {
      const smooth = paint('smooth', tool).pixels;
      for (const s of NEW) expect(same(paint(s.id, tool).pixels, smooth), `${tool} on ${s.id}`).toBe(true);
    }
  });

  it('is the document\'s, not the painter\'s: a stroke\'s state carries the brush\'s own grain, and a replay on the same surface matches', () => {
    const a = makeDevice(1, 96, 64), b = makeDevice(1, 96, 64);
    for (const m of [a, b]) { m.doc.setPaper({ surface: 'canvas', texture: 50 }, m.device.bgColor); m.layer.colorBuffer.fill(0xff3060c0); }
    const strokes = [];
    a.device.strokeSink = {
      cur: null,
      begin(state) { this.cur = { state, events: [] }; },
      events(ev) { this.cur.events.push(...ev); },
      end(endDab) { this.cur.endDab = endDab; strokes.push(this.cur); },
      cancel() {},
    };
    a.device.setGrain(BRUSH, 0); a.device.setBrushColor(0x20a040); a.device.setPaintTool(BRUSH);
    stroke(a.device, BRUSH, 20, [[6, 20], [50, 30], [90, 24]], () => 0.3);
    stroke(a.device, BRUSH, 16, [[4, 50], [30, 44], [60, 56], [92, 48]], (i) => 0.1 + 0.3 * i);     // the depth ramps
    expect(strokes.length).toBe(2);
    expect(strokes[0].state.grain).toBe(0);                                             // not the tooth
    const ctx = b.device.createStrokeContext(b.device.maxBrushSize);
    for (const s of strokes) b.device.replayStroke(ctx, { state: s.state, layer: b.layer, events: s.events, endDab: s.endDab });
    expect(same(b.layer.colorBuffer, a.layer.colorBuffer)).toBe(true);
    expect(same(a.layer.colorBuffer, paint('smooth', BRUSH, 0).pixels)).toBe(false);
  });
});

describe('the document\'s paper', () => {
  it('reset takes it; setPaper says what changed, once each, and nothing when nothing did', () => {
    const doc = new PaintDocument(), seen = [];
    doc.on('paper', (e) => seen.push(e.what));
    doc.reset(4, 4, 0xffffffff, { surface: 'linen', texture: 30 });
    expect([doc.paper, seen]).toEqual([{ surface: 'linen', texture: 30 }, []]);
    doc.setPaper({ surface: 'linen', texture: 30 }, 0xffffffff);
    doc.setPaper({ surface: 'canvas', texture: 30 }, 0xffffffff);
    doc.setPaper({ surface: 'canvas', texture: 60 }, 0xff000000);
    expect(seen).toEqual(['surface', 'texture', 'color']);
    expect([doc.paper, doc.bgColor >>> 0]).toEqual([{ surface: 'canvas', texture: 60 }, 0xff000000]);
  });
});
