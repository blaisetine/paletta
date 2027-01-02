import { describe, it, expect } from 'vitest';
import { PaintTool } from '../js/tools/paintTools.js';
import { makeDevice, stroke, stencilBits } from './helpers.js';

describe('brush stroke start', () => {
  it('a stroke starting where the previous one ended paints as if it started anywhere else', () => {
    const run = (forget) => {
      const { device, layer } = makeDevice(1, 64, 64);
      device.brushColor = 0x0000ff; device.opacity = 100;
      stroke(device, PaintTool.BRUSH, 12, [[30, 30], [30, 30]]);
      if (forget) { device.last_x = 0; device.last_y = 60; device.last_frac = 0; }   // as if it ended far away
      stroke(device, PaintTool.BRUSH, 12, [[30, 30], [30, 30]]);
      return { pixels: new Uint32Array(layer.colorBuffer), bits: stencilBits(device) };
    };
    const a = run(false), b = run(true);
    expect(a.bits).toBe(0);
    expect(a.pixels.every((v, i) => v === b.pixels[i])).toBe(true);
  });
});

describe('repeated taps', () => {
  const W = 96, H = 64;
  const tap = (device, pressure, pointer) => stroke(device, PaintTool.BRUSH, 24, [[48, 32], [48.5, 32]], () => pressure, pointer);
  const centre = (layer) => layer.colorBuffer[48 + 32 * W];

  it('pen taps at 100% opacity lay the same solid colour each time, at light or firm pressure', () => {
    for (const pressure of [0.2, 0.5, 1]) {
      const { device, layer } = makeDevice(1, W, H);
      device.setBrushColor(0x3366cc); device.cleanBrush(); device.opacity = 100;
      tap(device, pressure, 'pen');
      const first = centre(layer);
      tap(device, pressure, 'pen');
      expect([first >>> 24, centre(layer)]).toEqual([255, first]);
    }
  });

  it('the first touch of a stroke over other paint takes up no more than the rest of the stroke', () => {
    const { device, layer } = makeDevice(1, W, H);
    layer.colorBuffer.fill(0xffffffff);                                   // opaque white paint
    device.setBrushColor(0x3366cc); device.cleanBrush(); device.opacity = 100;
    tap(device, 1, 'mouse');
    const v = centre(layer), rgb = [v & 0xff, (v >> 8) & 0xff, (v >> 16) & 0xff];
    // at the stroke's 2.5% pickup the brush colour (51, 102, 204) moves a few codes toward white;
    // the old 50% first-dab pickup laid (138, 191, 241)
    expect(rgb.every((c, i) => Math.abs(c - [51, 102, 204][i]) <= 12)).toBe(true);
  });
});

describe('smearing', () => {
  // a red block (x < 100) on white; a clean white brush drags from inside the red out across the white
  const smear = (mixing, size) => {
    const W = 400, H = 60;
    const { device, layer } = makeDevice(1, W, H);
    device.setMixing(mixing);
    device.setBlending(48 + 10 * Math.log2(size / 24));     // about 2.5 % per pixel at either size
    for (let y = 0; y < H; y++) for (let x = 0; x < W; x++) layer.colorBuffer[x + y * W] = x < 100 ? 0xff0000ff : 0xffffffff;
    device.setBrushColor(0xffffff); device.cleanBrush(); device.opacity = 100;
    const pts = []; for (let x = 60; x <= 380; x += 4) pts.push([x, 30]);
    stroke(device, PaintTool.BRUSH, size, pts, null, 'mouse');
    return { device, g: (x) => (layer.colorBuffer[x + 30 * W] >> 8) & 0xff };
  };

  it('the brush carries the red out and then clears to the canvas white (no stuck tint)', () => {
    for (const mixing of ['paint', 'light']) for (const size of [24, 48]) {
      const { g } = smear(mixing, size);
      expect(g(130), `${mixing} ${size}`).toBeLessThan(220);      // red carried past the block
      expect(g(370), `${mixing} ${size}`).toBeGreaterThanOrEqual(254);
    }
  });

  it('a cancelled stroke puts the unrounded brush state back exactly', () => {
    const { device } = smear('paint', 24);
    const before = [Float32Array.from(device.cbrushBuffer), Float32Array.from(device.cbrushBufferP)];
    device.setPaintTool(PaintTool.BRUSH);
    device.beginStroke(30, 30, 0.5);                                      // across the red: the state changes
    for (let x = 34; x < 160; x += 4) device.moveStroke(x, 30, 0.5);
    device.cancelStroke();
    expect(device.cbrushBuffer.every((v, i) => Object.is(v, before[0][i]))).toBe(true);
    expect(device.cbrushBufferP.every((v, i) => Object.is(v, before[1][i]))).toBe(true);
  });
});

describe('blending', () => {
  // a yellow brush dragged from blank canvas into an opaque blue band (x >= 100)
  const intoBlue = (percent) => {
    const W = 300, H = 40;
    const { device, layer } = makeDevice(1, W, H);
    device.setBlending(percent);
    for (let y = 0; y < H; y++) for (let x = 100; x < W; x++) layer.colorBuffer[x + y * W] = 0xffc83c1e;   // (30, 60, 200)
    device.setBrushColor(0xffdd00); device.cleanBrush(); device.opacity = 100;
    const pts = []; for (let x = 20; x <= 280; x += 4) pts.push([x, 20]);
    stroke(device, PaintTool.BRUSH, 24, pts, null, 'mouse');
    return (x) => { const c = layer.colorBuffer[x + 20 * W]; return [c & 255, (c >> 8) & 255, (c >> 16) & 255]; };
  };

  it('Off: the brush lays its own colour over other paint', () => {
    const at = intoBlue(0);
    for (const x of [120, 200, 270]) expect(at(x), `x ${x}`).toEqual([0xff, 0xdd, 0x00]);
  });

  it('a higher setting takes on the paint it crosses sooner', () => {
    // how far into the band the brush stays nearer its yellow than the band's blue
    const dist = (c, d) => Math.hypot(c[0] - d[0], c[1] - d[1], c[2] - d[2]);
    const reach = (percent) => { const at = intoBlue(percent); let x = 100; while (x < 290 && dist(at(x), [255, 221, 0]) < dist(at(x), [30, 60, 200])) x++; return x - 100; };
    const low = reach(48), medium = reach(70), high = reach(90);
    expect(low, `${low} ${medium} ${high}`).toBeGreaterThan(medium);
    expect(medium, `${low} ${medium} ${high}`).toBeGreaterThan(high);
    expect(high).toBeGreaterThan(0);
  });

  it('the default is the Round brush\'s 48; a value is kept within 0 to 100', () => {
    const { device } = makeDevice(1, 8, 8);
    expect(device.blending).toBe(48);
    device.setBlending(400);
    expect(device.blending).toBe(100);
    device.setBlending(-3);
    expect([device.blending, device.blendWeights.every((w) => w === 0)]).toEqual([0, true]);
  });

  // a clean yellow brush of `size` (CSS px) dragged across a flat blue at `dpr`, mixing like paint or light; how
  // far into the blue (device px) the painted colour is still nearer the yellow, and the brush's width in device px
  const halfWay = (percent, size, dpr, mixing) => {
    const s = Math.ceil(size * dpr), W = 60 + 24 * s, H = 2 * s + 8, y0 = H >> 1, band = 20 + s;
    const { device, layer } = makeDevice(dpr, W, H);
    device.setMixing(mixing); device.setBlending(percent);
    for (let y = 0; y < H; y++) for (let x = band; x < W; x++) layer.colorBuffer[x + y * W] = 0xffff0000;   // (0, 0, 255)
    device.setBrushColor(0xffff00); device.cleanBrush(); device.opacity = 100;
    const pts = []; for (let x = 4; x <= W - 4; x += 1) pts.push([x, y0]);
    stroke(device, PaintTool.BRUSH, size, pts, null, 'mouse');
    let x = band;
    while (x < W - 4 && (layer.colorBuffer[x + y0 * W] & 255) > 127) x++;
    return { px: x - band, s };
  };

  it('the half-way distance is the same number of brush widths at any size and screen density', () => {
    // long enough that the front edge's first pixels do not count; the widest brushes move about a code per pixel
    for (const mixing of ['paint', 'light']) for (const percent of [30, 40]) {
      const runs = [];
      for (const dpr of [1, 2]) for (const size of [8, 24, 64]) runs.push(halfWay(percent, size, dpr, mixing));
      // in widths from where the brush's front meets the blue: the same, within a device pixel or 2 % of the distance
      const widths = runs.map((r) => (r.px + r.s / 2) / r.s), mid = (Math.max(...widths) + Math.min(...widths)) / 2;
      runs.forEach((r, i) => expect(Math.abs(widths[i] - mid) * r.s, `${mixing} ${percent}: ${widths.map((w) => w.toFixed(3))}`)
        .toBeLessThanOrEqual(Math.max(1, 0.02 * r.px)));
    }
  });
});

describe('tile-diff undo (1.3)', () => {
  const W = 200, H = 150;
  const tools = [PaintTool.PENCIL, PaintTool.BRUSH, PaintTool.ERASER];
  const randomStroke = (rnd) => {
    const n = 2 + rnd(12), pts = [];
    let x = rnd(W + 80) - 40, y = rnd(H + 80) - 40;           // may start and wander off the canvas
    for (let i = 0; i < n; i++) { pts.push([x, y]); x += rnd(61) - 30; y += rnd(61) - 30; }
    return pts;
  };

  it('random strokes: every changed pixel is in a recorded tile; undo/redo walk is exact', () => {
    let seed = 2024; const rnd = (n) => { seed = (seed * 1103515245 + 12345) & 0x7fffffff; return seed % n; };
    const { device, history, layer } = makeDevice(1, W, H);
    device.opacity = 100;
    const states = [new Uint32Array(layer.colorBuffer)];
    for (let k = 0; k < 60; k++) {
      device.brushColor = rnd(0xffffff);
      const before = new Uint32Array(layer.colorBuffer), index = history.index;
      stroke(device, tools[rnd(3)], 1 + rnd(48), randomStroke(rnd), () => (1 + rnd(100)) / 100);
      expect(stencilBits(device)).toBe(0);
      if (history.index === index) {                         // nothing recorded: nothing may have changed
        expect(layer.colorBuffer.every((v, i) => v === before[i])).toBe(true);
        continue;
      }
      expect(history.index).toBe(index + 1);
      const rec = history.changes[history.index - 1].data;
      const inTile = new Uint8Array(W * H);
      for (const t of rec.tiles) for (let y = t.y; y < t.y + t.h; y++) for (let x = t.x; x < t.x + t.w; x++) inTile[x + y * W] = 1;
      for (let i = 0; i < W * H; i++) if (layer.colorBuffer[i] !== before[i]) expect(inTile[i], `stroke ${k} pixel ${i}`).toBe(1);
      states.push(new Uint32Array(layer.colorBuffer));
    }
    const eqs = (a) => layer.colorBuffer.every((v, i) => v === a[i]);
    for (let k = states.length - 1; k > 0; k--) { history.prev(); expect(eqs(states[k - 1])).toBe(true); }
    for (let k = 1; k < states.length; k++) { history.next(); expect(eqs(states[k])).toBe(true); }
    for (let k = states.length - 1; k > 0; k--) { history.prev(); expect(eqs(states[k - 1])).toBe(true); }
  });

  it('a cancelled stroke leaves no trace: cancel then stroke equals the stroke alone', () => {
    for (const tool of tools) {
      const run = (withCancel) => {
        const { device, history, layer } = makeDevice(1, W, H);
        device.brushColor = 0x2080ff; device.opacity = 100;
        stroke(device, tool, 20, [[40, 40], [90, 60]]);        // something underneath
        const base = new Uint32Array(layer.colorBuffer), index = history.index;
        if (withCancel) {
          device.brushColor = 0xff0000;
          device.setPaintTool(tool); device.setBrushSize(tool, 30);
          device.beginStroke(50, 30, 0.9); device.moveStroke(120, 80, 0.4); device.moveStroke(150, 40, 0.7);
          device.cancelStroke();
          expect(layer.colorBuffer.every((v, i) => v === base[i])).toBe(true);
          expect(history.index).toBe(index);
          expect(stencilBits(device)).toBe(0);
        }
        device.brushColor = 0x00ff00;
        stroke(device, tool, 16, [[60, 50], [110, 90], [30, 100]]);
        return new Uint32Array(layer.colorBuffer);
      };
      const a = run(true), b = run(false);
      expect(a.every((v, i) => v === b[i]), `tool ${tool}`).toBe(true);
    }
  });

  it('a stroke whose END never arrived is committed as its own record by the next beginStroke', () => {
    const { device, history, layer } = makeDevice(1, W, H);
    device.opacity = 100; device.brushColor = 0xff0000;
    device.setPaintTool(PaintTool.PENCIL); device.setBrushSize(PaintTool.PENCIL, 10);
    const s0 = new Uint32Array(layer.colorBuffer);
    device.beginStroke(20, 20, 0.5); device.moveStroke(80, 20, 0.5);   // END swallowed
    const s1 = new Uint32Array(layer.colorBuffer);
    stroke(device, PaintTool.PENCIL, 10, [[20, 100], [80, 100]]);
    expect(history.index).toBe(2);
    expect(stencilBits(device)).toBe(0);
    history.prev(); expect(layer.colorBuffer.every((v, i) => v === s1[i])).toBe(true);
    history.prev(); expect(layer.colorBuffer.every((v, i) => v === s0[i])).toBe(true);
  });

  it('a record costs its tile pixels plus fixed overhead, exactly', () => {
    const { device, history } = makeDevice(1, W, H);
    device.opacity = 100;
    stroke(device, PaintTool.PENCIL, 40, [[10, 10], [190, 140]]);
    const c = history.changes[0];
    expect(c.size).toBe(3 * 8 + 8 + c.data.tiles.reduce((a, t) => a + t.w * t.h * 4 + 32, 0));   // change header + record
    expect(history.storageSize).toBe(c.size);
  });
});

describe('brush transport at the top and left edges (3.1b)', () => {
  // Moving straight down (or right), each brush column (row) only exchanges colour with itself. On a
  // ground that varies only along the motion, the visible part of a stroke that overhangs the left
  // (top) edge must then equal the same stroke 100 px away from the edge, pixel for pixel.
  for (const [name, pts, shift] of [['left edge, moving down', [[6, 20], [6, 30], [6, 45], [6, 70]], [100, 0]],
                                    ['top edge, moving right', [[20, 6], [30, 6], [45, 6], [70, 6]], [0, 100]]]) {
    it(name, () => {
      const W = 200, H = 200, alongY = shift[0] !== 0;
      const run = (dx, dy) => {
        const { device, layer } = makeDevice(1, W, H);
        for (let i = 0; i < W * H; i++) {
          const t = alongY ? (i / W) | 0 : i % W;
          layer.colorBuffer[i] = 0xff000000 | (t * 2) << 16 | (255 - t) << 8 | (t * 7) & 0xff;
        }
        device.setBrushColor(0x2050f0); device.opacity = 100;
        for (let pass = 0; pass < 2; pass++) stroke(device, PaintTool.BRUSH, 24, pts.map(([x, y]) => [x + dx, y + dy]));
        return layer.colorBuffer;
      };
      const edge = run(0, 0), away = run(...shift);
      let painted = 0, mismatched = 0;
      for (let y = 0; y < 100; y++) for (let x = 0; x < 100; x++) {
        const i = x + y * W, j = (x + shift[0]) + (y + shift[1]) * W;
        if (edge[i] !== away[i]) painted++;               // the far stroke left this pixel alone
        if (edge[i] !== away[j]) mismatched++;
      }
      expect(painted).toBeGreaterThan(500);
      expect(mismatched).toBe(0);
    });
  }
});

describe('the Clean brush button', () => {
  // the button's state as the device last set it (off until a stroke lights it)
  const setup = (textured) => {
    const W = 120, H = 40;
    const { device, layer } = makeDevice(1, W, H);
    const button = { lit: false };
    globalThis.app.cleanBrushTool = { isDirty: (dirty) => { button.lit = dirty; } };
    if (textured) device.setGrain(PaintTool.BRUSH, 100);
    device.setBrushColor(0x3366cc); device.cleanBrush(); device.opacity = 100;
    const drag = () => stroke(device, PaintTool.BRUSH, 16, [[20, 20], [60, 20], [100, 20]], null, 'mouse');
    return { device, layer, button, drag };
  };

  for (const textured of [false, true]) {
    const kind = textured ? 'a grained brush' : 'a plain brush';

    it(`${kind}: no stroke lights it when its pickup leaves the brush colour as it was`, () => {
      const blank = setup(textured);
      blank.drag();                                                     // blank paper: nothing to pick up
      expect(blank.button.lit).toBe(false);

      const own = setup(textured);
      own.layer.colorBuffer.fill((own.device.brushColor | 0xff000000) >>> 0);   // paint of the brush's own colour
      own.drag();
      expect(own.button.lit).toBe(false);

      const still = setup(textured);
      still.layer.colorBuffer.fill(0xff0000ff);                         // red paint, at Blending 0
      still.device.setBlending(0);
      still.drag();
      expect(still.button.lit).toBe(false);
    });

    it(`${kind}: a stroke that picks up another colour lights it, and it stays lit until Clean brush`, () => {
      const { device, layer, button, drag } = setup(textured);
      layer.colorBuffer.fill(0xff0000ff);                               // red paint, at the default Blending
      drag();
      expect(button.lit).toBe(true);
      for (let i = 0; i < 3; i++) {                                     // strokes on blank paper: each one's
        layer.colorBuffer.fill(0);                                      // reload moves the brush back, never
        drag();                                                         // to clean
      }
      expect(button.lit).toBe(true);
      layer.colorBuffer.fill(0);
      device.cleanBrush(); drag();
      expect(button.lit).toBe(false);
    });

    it(`${kind}: with Auto clean, a stroke still picks up paint, the next one starts clean, and it stays off`, () => {
      // whether every cell of the brush is the brush colour (what Clean brush makes it)
      const clean = (device) => {
        const c = device.brushColor, rgb = [c & 0xff, (c >> 8) & 0xff, (c >> 16) & 0xff];
        return device.cbrushBufferP.every((v, i) => Math.round(v) === rgb[i % 3]);
      };
      const run = (auto) => {
        const { device, layer, button, drag } = setup(textured);
        device.setAutoClean(auto);
        layer.colorBuffer.fill(0xff0000ff);                             // red paint, at the default Blending
        drag();
        const picked = device.strokePicked, afterRed = button.lit;
        layer.colorBuffer.fill(0);                                      // blank paper: nothing more to pick up
        drag();
        return { picked, afterRed, lit: button.lit, clean: clean(device) };
      };
      expect(run(true)).toEqual({ picked: true, afterRed: false, lit: false, clean: true });
      expect(run(false)).toEqual({ picked: true, afterRed: true, lit: true, clean: false });     // the same check sees a soiled brush
    });
  }
});
