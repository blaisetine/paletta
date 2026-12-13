// The palette knife (Device.__dab with knife = true): it moves paint and adds none.
import { describe, it, expect } from 'vitest';
import { PaintTool } from '../js/tools/paintTools.js';
import { makeDevice, stroke } from './helpers.js';

const W = 400, H = 60;
const rgb = (r, g, b, a = 255) => (((a << 24) | (Math.round(b * a / 255) << 16) | (Math.round(g * a / 255) << 8) | Math.round(r * a / 255)) >>> 0);
const line = (x0, x1, y, step = 4) => { const p = [], n = Math.round(Math.abs(x1 - x0) / step); for (let i = 0; i <= n; i++) p.push([x0 + (x1 - x0) * i / n, y]); return p; };
const knife = (device, pts, size = 24) => stroke(device, PaintTool.KNIFE, size, pts, null, 'mouse');
const fill = (layer, f) => { for (let y = 0; y < H; y++) for (let x = 0; x < W; x++) layer.colorBuffer[x + y * W] = f(x, y); };
const at = (layer, x, y = 30) => { const c = layer.colorBuffer[x + y * W]; return [c & 255, (c >> 8) & 255, (c >> 16) & 255, c >>> 24]; };

function setup(mixing = 'paint') {
  const { device, layer } = makeDevice(1, W, H);
  device.setMixing(mixing);
  device.setPaintTool(PaintTool.KNIFE);     // each tool has its own opacity: set the knife's
  device.opacity = 100;
  return { device, layer };
}

describe('palette knife', () => {
  it('over flat paint it changes nothing, also when it starts on blank canvas', () => {
    const { device, layer } = setup();
    fill(layer, (x) => (x < 50 ? 0 : rgb(40, 120, 220)));
    const before = Uint32Array.from(layer.colorBuffer);
    knife(device, line(20, 380, 30));
    knife(device, line(380, 70, 20));                            // back, stopping short of the blank strip
    expect(layer.colorBuffer.every((v, i) => v === before[i])).toBe(true);
  });

  it('over blank canvas it changes nothing', () => {
    const { device, layer } = setup();
    knife(device, line(20, 380, 30));
    expect(layer.colorBuffer.every((v) => v === 0)).toBe(true);
  });

  it('drags red into white paint, fading along the way, and clears to the white (no stuck tint)', () => {
    const { device, layer } = setup();
    fill(layer, (x) => (x < 100 ? rgb(220, 20, 30) : rgb(255, 255, 255)));
    knife(device, line(60, 380, 30));
    const g = (x) => at(layer, x)[1];
    // measured at size 24, 5% pickup: G 126 at x 110, 211 at 130, 244 at 160, 254 by 220
    expect(g(110)).toBeLessThan(160);                            // red carried past the block
    expect(g(140)).toBeLessThan(240);
    for (let x = 110; x < 300; x += 10) expect(g(x + 10), `x ${x}`).toBeGreaterThanOrEqual(g(x));
    expect(g(370)).toBeGreaterThanOrEqual(254);
    expect(at(layer, 370)[3]).toBe(255);
  });

  it('mixes like paint in Paint (yellow into blue goes green) and not in Light', () => {
    const mid = (mixing) => {
      const { device, layer } = setup(mixing);
      fill(layer, (x) => (x < 150 ? rgb(255, 215, 0) : rgb(30, 60, 200)));
      knife(device, line(100, 300, 30));
      return at(layer, 165);
    };
    const [pr, pg, pb] = mid('paint'), [lr, lg, lb] = mid('light');
    expect(pg - Math.max(pr, pb), `paint ${[pr, pg, pb]}`).toBeGreaterThanOrEqual(25);
    expect(lg - Math.max(lr, lb), `light ${[lr, lg, lb]}`).toBeLessThan(pg - Math.max(pr, pb) - 20);
  });

  it('paint pushed onto blank canvas spreads with less alpha; blank canvas pushed into paint does not erase it', () => {
    const { device, layer } = setup();
    fill(layer, (x) => (x < 100 ? rgb(40, 120, 220) : 0));
    knife(device, line(60, 300, 30));
    const a = (x) => at(layer, x)[3];
    expect(a(105)).toBeGreaterThan(0);
    expect(a(105)).toBeLessThan(255);
    for (let x = 105; x < 200; x += 5) expect(a(x + 5), `x ${x}`).toBeLessThanOrEqual(a(x));
    const back = setup();
    fill(back.layer, (x) => (x < 100 ? 0 : rgb(40, 120, 220)));
    const before = Uint32Array.from(back.layer.colorBuffer);
    knife(back.device, line(20, 300, 30));
    expect(back.layer.colorBuffer.every((v, i) => v === before[i])).toBe(true);
  });

  it('a cancelled knife stroke puts its state back; a knife stroke leaves the brush loaded as it was', () => {
    const { device, layer } = setup();
    fill(layer, (x) => (x < 100 ? rgb(220, 20, 30) : rgb(255, 255, 255)));
    device.setBrushColor(0x3366cc);
    stroke(device, PaintTool.BRUSH, 20, line(150, 300, 10), null, 'mouse');
    const brush = [Float32Array.from(device.cbrushBuffer), Float32Array.from(device.cbrushBufferP), device.cbrushSize];
    knife(device, line(60, 200, 40));
    const k = [Float32Array.from(device.knifeBuffer), Float32Array.from(device.knifeBufferP)];
    device.setPaintTool(PaintTool.KNIFE);
    device.beginStroke(50, 50, 0.5);
    for (let x = 54; x < 150; x += 4) device.moveStroke(x, 50, 0.5);
    device.cancelStroke();
    expect(device.knifeBuffer.every((v, i) => Object.is(v, k[0][i]))).toBe(true);
    expect(device.knifeBufferP.every((v, i) => Object.is(v, k[1][i]))).toBe(true);
    expect(device.cbrushBuffer.every((v, i) => Object.is(v, brush[0][i]))).toBe(true);
    expect(device.cbrushBufferP.every((v, i) => Object.is(v, brush[1][i]))).toBe(true);
    expect(device.cbrushSize).toBe(brush[2]);
  });

  it('blends softly at its default strength (60%): the paint moves, but less than at 100%', () => {
    const run = (strength) => {
      const { device, layer } = makeDevice(1, W, H);
      device.setMixing('paint');
      device.setPaintTool(PaintTool.KNIFE);
      if (strength) device.opacity = strength;
      fill(layer, (x) => (x < 100 ? rgb(220, 20, 30) : rgb(255, 255, 255)));
      knife(device, line(60, 380, 30));
      return at(layer, 105)[1];
    };
    const { device } = makeDevice(1, W, H);
    expect(device.getBrushOpacity(PaintTool.KNIFE)).toBe(60);
    const soft = run(), full = run(100);
    // measured: G 161 at 60%, 85 at 100% (255 untouched)
    expect(soft - full, `60% ${soft}, 100% ${full}`).toBeGreaterThanOrEqual(40);
    expect(soft).toBeLessThan(200);
  });

  it('has a soft edge: full strength over the inner half of its radius, fading to nothing at the rim', () => {
    const { device, layer } = setup();                            // 100%, size 24: radius 12
    fill(layer, (x) => (x < 100 ? rgb(220, 20, 30) : rgb(255, 255, 255)));
    knife(device, line(60, 380, 30));
    const g = (dy) => at(layer, 105, 30 + dy)[1];
    // measured: G 85 at the centre and 6 px off it, 176 at 9 px, 254 at 11 px
    expect(Math.abs(g(6) - g(0))).toBeLessThanOrEqual(5);
    expect(g(9) - g(0)).toBeGreaterThanOrEqual(50);
    expect(g(9)).toBeLessThan(230);
    expect(g(11)).toBeGreaterThanOrEqual(250);
  });

  it('lays down less with lower opacity', () => {
    const run = (opacity) => {
      const { device, layer } = setup();
      device.opacity = opacity;
      fill(layer, (x) => (x < 100 ? rgb(220, 20, 30) : rgb(255, 255, 255)));
      knife(device, line(60, 380, 30));
      return at(layer, 130)[1];
    };
    expect(run(30)).toBeGreaterThan(run(100));
  });
});
