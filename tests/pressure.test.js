import { describe, it, expect } from 'vitest';
import { PaintTool } from '../js/paintTools.js';
import { PEN_CURVES } from '../js/settings.js';
import { makeDevice, stroke } from './helpers.js';

describe('pressure curve (3.2)', () => {
  const setup = () => {
    const { device } = makeDevice(1, 64, 64);
    device.setPaintTool(PaintTool.PENCIL); device.setBrushSize(PaintTool.PENCIL, 40); device.opacity = 80;
    return device;
  };
  const stated = { size: 40, opacity: Math.round((80 << 15) / 100) };

  it('full pen pressure gives the stated size and opacity on every curve, never more', () => {
    for (const gamma of Object.values(PEN_CURVES)) {
      const device = setup(); device.penCurve = gamma; device.strokePen = true;
      const f = device.__pressure(1);
      expect([device.calcBrushSize(f), device.calcOpacity(f)]).toEqual([stated.size, stated.opacity]);
    }
  });

  it('size and opacity grow with pressure; soft gives 71% at half pressure', () => {
    for (const gamma of Object.values(PEN_CURVES)) {
      const device = setup(); device.penCurve = gamma; device.strokePen = true;
      const sizes = [0.05, 0.25, 0.5, 0.75, 1].map((p) => device.calcBrushSize(device.__pressure(p)));
      expect(sizes.every((s, i) => s >= 1 && (i === 0 || s >= sizes[i - 1]))).toBe(true);
    }
    const device = setup(); device.penCurve = PEN_CURVES.soft; device.strokePen = true;
    expect(device.calcBrushSize(device.__pressure(0.5))).toBe(Math.round(40 * Math.SQRT1_2));
  });

  it('mouse and touch draw at the stated values whatever pressure they report', () => {
    const device = setup(); device.strokePen = false;
    for (const p of [0, 0.2, 0.5, 1, undefined]) {
      const f = device.__pressure(p);
      expect([device.calcBrushSize(f), device.calcOpacity(f)]).toEqual([stated.size, stated.opacity]);
    }
  });

  it('with its toggle off, pressure no longer changes size or opacity', () => {
    const device = setup(); device.strokePen = true; device.pressureSize = false; device.pressureOpacity = false;
    const f = device.__pressure(0.1);
    expect([device.calcBrushSize(f), device.calcOpacity(f)]).toEqual([stated.size, stated.opacity]);
  });

  it('a pen sample at pressure 0 (lift-off) keeps the previous pressure', () => {
    const device = setup(); device.strokePen = true; device.penCurve = 1;
    const at = device.__pressure(0.4);
    expect(device.__pressure(0)).toBe(at);
    expect(device.__pressure(undefined)).toBe(at);
  });

  it('a pen stroke starting at pressure 0 starts at half pressure, not at the minimum size', () => {
    const device = setup(); device.penCurve = 1;
    device.beginStroke(20, 20, 0, 'pen');
    expect(device.prevBrushSize).toBe(20);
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
