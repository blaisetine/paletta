import { describe, it, expect } from 'vitest';
import { PaintTool } from '../js/tools/paintTools.js';
import { PEN_CURVES } from '../js/settings.js';
import { makeDevice, stroke } from './helpers.js';

describe('pressure: the stated size and opacity are the least, pressure adds', () => {
  const setup = (size = 24, opacity = 40) => {
    const { device } = makeDevice(1, 128, 128);
    device.setPaintTool(PaintTool.PENCIL); device.setBrushSize(PaintTool.PENCIL, size); device.opacity = opacity;
    device.setPressureSize(PaintTool.PENCIL, 100);      // full pressure doubles the size (a preset may set less)
    return device;
  };
  const q15 = (pct) => Math.round(pct * 0x8000 / 100);

  it('no pen pressure gives the stated values; full pressure gives twice the size and 100% on every curve', () => {
    for (const gamma of Object.values(PEN_CURVES)) {
      const device = setup(); device.penCurve = gamma; device.strokePen = true;
      const lo = device.__pressure(1e-12);   // the lightest touch
      expect([device.calcBrushSize(lo), device.calcOpacity(lo)]).toEqual([24, q15(40)]);
      for (const p of [0.5, 0.8, 1]) {       // full from twice an average Apple Pencil touch
        const hi = device.__pressure(p);
        expect([device.calcBrushSize(hi), device.calcOpacity(hi)]).toEqual([48, q15(100)]);
      }
    }
  });

  it('size and opacity grow with pressure, never below the stated values; medium is half-way at an average Pencil touch', () => {
    for (const gamma of Object.values(PEN_CURVES)) {
      const device = setup(); device.penCurve = gamma; device.strokePen = true;
      const fs = [0.02, 0.1, 0.25, 0.4, 0.5].map((p) => device.__pressure(p));
      const sizes = fs.map((f) => device.calcBrushSize(f)), opac = fs.map((f) => device.calcOpacity(f));
      expect(sizes.every((s, i) => s >= 24 && (i === 0 || s >= sizes[i - 1]))).toBe(true);
      expect(opac.every((o, i) => o >= q15(40) && (i === 0 || o >= opac[i - 1]))).toBe(true);
    }
    const device = setup(); device.penCurve = PEN_CURVES.medium; device.strokePen = true;
    const f = device.__pressure(0.25);
    expect([device.calcBrushSize(f), device.calcOpacity(f)]).toEqual([36, q15(70)]);
  });

  it('painting pressure shows: a light Pencil touch already grows the size on the default curve', () => {
    const device = setup(); device.penCurve = PEN_CURVES.medium; device.strokePen = true;
    // Safari reports force / 4.17 for Apple Pencil: light 0.1, average 0.24, firm 0.35
    const sizes = [0.1, 0.24, 0.35].map((p) => device.calcBrushSize(device.__pressure(p)));
    expect(sizes).toEqual([29, 36, 41]);
  });

  it('at 100% opacity a pen stroke is solid at any pressure', () => {
    const device = setup(24, 100); device.strokePen = true;
    for (const p of [0.01, 0.2, 0.5, 1]) expect(device.calcOpacity(device.__pressure(p))).toBe(0x8000);
  });

  it('the pressure range stops at the largest brush', () => {
    const device = setup(48); device.strokePen = true;
    expect(device.calcBrushSize(device.__pressure(1))).toBe(device.maxBrushSize);
  });

  it('mouse and touch draw at the stated values whatever pressure they report', () => {
    const device = setup(); device.strokePen = false;
    for (const p of [0, 0.2, 0.5, 1, undefined]) {
      const f = device.__pressure(p);
      expect([device.calcBrushSize(f), device.calcOpacity(f)]).toEqual([24, q15(40)]);
    }
  });

  it('with its toggle off, pressure no longer changes size or opacity', () => {
    const device = setup(); device.strokePen = true; device.pressureSize = false; device.pressureOpacity = false;
    const f = device.__pressure(0.9);
    expect([device.calcBrushSize(f), device.calcOpacity(f)]).toEqual([24, q15(40)]);
  });

  it('a pen sample at pressure 0 (lift-off) keeps the previous pressure', () => {
    const device = setup(); device.strokePen = true; device.penCurve = 1;
    const at = device.__pressure(0.4);
    expect(device.__pressure(0)).toBe(at);
    expect(device.__pressure(undefined)).toBe(at);
  });

  it('a pen stroke starting at pressure 0 starts at the stated size', () => {
    const device = setup(); device.penCurve = 1;
    device.beginStroke(20, 20, 0, 'pen');
    expect(device.prevBrushSize).toBe(24);
    device.endStroke();
  });

  it('sizes stay within the brush buffers after a DPR change (B3)', () => {
    const { device } = makeDevice(1, 128, 128);
    globalThis.devicePixelRatio = 2;                       // browser zoom after start
    device.pressureSize = false;
    device.setBrushSize(PaintTool.BRUSH, 64);
    expect(device.brushWidth).toBe(device.maxBrushSize);
    expect(() => stroke(device, PaintTool.BRUSH, 64, [[40, 40], [90, 80]])).not.toThrow();
    globalThis.devicePixelRatio = 1;
  });
});

describe('pressure size: how much full pressure widens the line, per tool (a preset value)', () => {
  const setup = (tool, size, percent) => {
    const { device } = makeDevice(1, 128, 128);
    device.setPaintTool(tool); device.setBrushSize(tool, size); device.strokePen = true; device.penCurve = 1;
    if (percent !== undefined) device.setPressureSize(tool, percent);
    return device;
  };

  it('at 100 % every curve output gives what doubling the size gave', () => {
    for (const size of [1, 3, 7, 24, 40, 64]) {
      const device = setup(PaintTool.BRUSH, size, 100);
      for (let k = 0; k <= 64; k++) {
        const f = k / 64, b = device.brushWidth;
        expect(device.calcBrushSize(f)).toBe(Math.max(1, Math.min(Math.round(b + (Math.min(2 * b, device.maxBrushSize) - b) * f), device.maxBrushSize)));
      }
    }
  });

  it('0 % keeps the stated size; 50 % reaches one and a half times it; tools keep their own', () => {
    const device = setup(PaintTool.PENCIL, 24, 0);
    expect([0, 0.5, 1].map((f) => device.calcBrushSize(f))).toEqual([24, 24, 24]);
    device.setPressureSize(PaintTool.PENCIL, 50);
    expect([0, 0.5, 1].map((f) => device.calcBrushSize(f))).toEqual([24, 30, 36]);
    device.setPaintTool(PaintTool.ERASER); device.setBrushSize(PaintTool.ERASER, 24);
    expect(device.getPressureSize(PaintTool.ERASER)).toBe(100);
    expect(device.calcBrushSize(1)).toBe(48);
  });
});
