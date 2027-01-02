import { describe, it, expect } from 'vitest';
import { PaintTool } from '../js/tools/paintTools.js';
import { BlendOps } from '../js/rendering/blendOps.js';
import { makeDevice, stroke, stencilBits, eq } from './helpers.js';

const SMOOTH = { surface: 'smooth', texture: 0 };

const scribble = (y) => {
  const p = [];
  for (let x = 74; x <= 104; x += 2) p.push([x, y]);
  for (let x = 102; x >= 80; x -= 2) p.push([x, y + (x % 6)]);
  return p;
};

describe('strokes and undo (B3, B4, B21)', () => {
  it('records every painted pixel; undo/redo/undo walk is exact; one record per stroke', () => {
    const { device, history, layer } = makeDevice(1, 256, 128);
    const states = [new Uint32Array(layer.colorBuffer)];
    for (const [tool, size, y] of [[PaintTool.PENCIL, 20, 40], [PaintTool.BRUSH, 24, 60], [PaintTool.ERASER, 10, 50], [PaintTool.PENCIL, 32, 45]]) {
      const before = history.index;
      stroke(device, tool, size, scribble(y));
      expect(history.index).toBe(before + 1);
      expect(stencilBits(device)).toBe(0);
      states.push(new Uint32Array(layer.colorBuffer));
    }
    expect(eq(states[0], states[1])).toBe(false);
    for (let k = states.length - 1; k > 0; k--) { history.prev(); expect(eq(layer.colorBuffer, states[k - 1])).toBe(true); }
    for (let k = 1; k < states.length; k++) { history.next(); expect(eq(layer.colorBuffer, states[k])).toBe(true); }
    for (let k = states.length - 1; k > 0; k--) { history.prev(); expect(eq(layer.colorBuffer, states[k - 1])).toBe(true); }
  });

  it('a stroke that leaves the canvas does not throw and undoes exactly', () => {
    const { device, history, layer } = makeDevice(1, 256, 128);
    const s0 = new Uint32Array(layer.colorBuffer);
    stroke(device, PaintTool.PENCIL, 16, [[20, 60], [5, 60], [-80, 70], [-200, -90], [10, 20]]);
    expect(stencilBits(device)).toBe(0);
    history.prev();
    expect(eq(layer.colorBuffer, s0)).toBe(true);
  });

  it('ending a stroke clears exactly the stencil words of its marked tiles', () => {
    const { device, layer } = makeDevice(1, 256, 128);
    const pitch = (256 + 31) >> 5, rec = device.recorder;
    device.stencilBuffer.fill(0xffffffff);
    rec.begin(layer); rec.mark(32, 32, 96, 64);                // tiles (1,1) and (2,1)
    const record = rec.end();
    expect(record.tiles.map((t) => [t.x, t.y, t.w, t.h])).toEqual([[32, 32, 32, 32], [64, 32, 32, 32]]);
    expect(device.stencilBuffer.filter((w) => w === 0).length).toBe(2 * 32);
    expect(device.stencilBuffer[1 + 32 * pitch]).toBe(0);
    expect(device.stencilBuffer[3 + 32 * pitch]).toBe(0xffffffff);
  });
});

describe('brush size (B5, B14)', () => {
  it('interpolates across 128 device px without overflow (DPR 3)', () => {
    const { device } = makeDevice(3, 512, 256);
    const sizes = [], orig = device.__drawPencil;
    device.setPaintTool(PaintTool.PENCIL);
    device.dabSpacing = false;                              // the 1 px path; the spaced one is below
    device.__draw = function (x, y, s, o) { sizes.push(s); return orig.call(this, x, y, s, o); };
    device.prevCoords = { x: 100 << 16, y: 100 << 16, depth: 0x8000 }; device.prevBrushSize = 100; device.prevOpacity = 0x8000;
    device.drawLine(300 << 16, 120 << 16, 192, 0x8000, 0x8000);
    expect(sizes.length).toBeGreaterThan(0);
    expect(sizes.every((s, i) => s >= 100 && s <= 192 && (i === 0 || s >= sizes[i - 1]))).toBe(true);
    expect(sizes[sizes.length - 1]).toBe(192);
    device.prevCoords = { x: 300 << 16, y: 120 << 16, depth: 0x8000 }; device.prevBrushSize = 192;
    expect(() => device.drawLine(100 << 16, 220 << 16, 64, 0x8000, 0x8000)).not.toThrow();
  });
  it('spaced pencil dabs interpolate size monotonically and stay within the segment (3.1)', () => {
    const { device } = makeDevice(3, 512, 256);
    const dabs = [], orig = device.__drawPencil;
    device.setPaintTool(PaintTool.PENCIL);
    device.__draw = function (x, y, s, o) { dabs.push([x / 65536, s]); return orig.call(this, x, y, s, o); };
    device.prevCoords = { x: 100 << 16, y: 100 << 16, depth: 0x8000 }; device.prevBrushSize = 100; device.prevOpacity = 0x8000;
    device.dabCarry = Infinity;
    device.drawLine(300 << 16, 120 << 16, 192, 0x8000, 0x8000);
    expect(dabs.length).toBeGreaterThan(5);
    expect(dabs.length).toBeLessThan(200 / 5);             // spacing 7 at size 100
    expect(dabs[0]).toEqual([100, 100]);
    expect(dabs.every(([x, s], i) => x >= 100 && x < 300 && s >= 100 && s <= 192 && (i === 0 || s >= dabs[i - 1][1]))).toBe(true);
    const last = dabs[dabs.length - 1][0];
    expect(300 - last).toBeLessThanOrEqual(7);             // the remainder is carried into the next segment
  });
  it.each([[3, 40], [1.5, 7]])('getBrushSize returns CSS px at DPR %s', (dpr, size) => {
    const { device } = makeDevice(dpr, 64, 64);
    device.setBrushSize(PaintTool.BRUSH, size);
    expect(device.getBrushSize(PaintTool.BRUSH)).toBe(size);
    expect(device.brushWidth).toBe(Math.ceil(size * dpr));
  });
});

describe('compositor (B11)', () => {
  it('layers at opacity 0 are skipped and the display still shows the layers below', () => {
    const { device } = makeDevice(1, 64, 64);
    const ops = new BlendOps(); ops.init();
    const mk = (fill, opacity) => ({ colorBuffer: new Uint32Array(64 * 64).fill(fill), opacity, visible: true, locked: false, blend: ops.getBlendFunction(0) });
    const { doc } = device;
    doc.reset(64, 64, 0xffffffff, SMOOTH);
    [mk(0xff0000ff, 0x10000), mk(0xff00ff00, 0), mk(0xffff0000, 0)].forEach((l, i) => doc.insertLayer(i, l));
    doc.setActiveLayer(doc.layers[1]);
    device.displayBuffer.fill(0xdeadbeef);
    device.present(0, 0, 64, 64);
    expect(device.displayBuffer.every((v) => (v >>> 0) === 0xff0000ff)).toBe(true);
  });
  it('shows the layers below when the active layer and all above are hidden', () => {
    const { device } = makeDevice(1, 64, 64);
    const ops = new BlendOps(); ops.init();
    const mk = (fill, visible) => ({ colorBuffer: new Uint32Array(64 * 64).fill(fill), opacity: 0x10000, visible, blend: ops.getBlendFunction(0) });
    const { doc } = device;
    doc.reset(64, 64, 0xffffffff, SMOOTH);
    [mk(0xff0000ff, true), mk(0xff00ff00, false), mk(0xffff0000, false)].forEach((l, i) => doc.insertLayer(i, l));
    doc.setActiveLayer(doc.layers[1]);
    device.displayBuffer.fill(0xdeadbeef);
    device.present(0, 0, 64, 64);
    expect(device.displayBuffer.every((v) => (v >>> 0) === 0xff0000ff)).toBe(true);
  });
});
