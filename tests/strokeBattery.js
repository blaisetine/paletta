// The stroke goldens' battery, shared by the unit test (Node, fake canvas) and the browser
// determinism test (e2e/determinism.spec.js, through tests/browser/harness.html): both must give
// the fixture's hashes byte for byte.
import { PaintTool } from '../js/tools/paintTools.js';
import { stroke } from './makeDevice.js';

export const W = 160, H = 120, STROKES = 75;

export function fnv(pixels) {
  let h = 0x811c9dc5;
  for (let i = 0; i < pixels.length; i++) h = Math.imul(h ^ pixels[i], 0x01000193) >>> 0;
  return h.toString(16).padStart(8, '0');
}

// Strokes of 1–64 (×dpr) px that wander across and off the canvas, with constant, ramping or random
// pressure (pressure changes size and opacity within a stroke), colour changes and brush cleaning.
export function battery(makeDevice, tool, dpr, setup, ground) {
  let seed = 7919 * (tool + 1) + dpr * 101;
  const rnd = (n) => { seed = (seed * 1103515245 + 12345) & 0x7fffffff; return (seed >>> 8) % n; };   // the low bits of this LCG cycle fast
  const { device, layer } = makeDevice(dpr, W, H);
  if (setup) setup(device);
  // the pencil's own colour and pressure size are its preset's in the app: pinned here to the brush colour and
  // twice the size at full pressure, what the goldens were made with
  device.setPencilColor(device.getBrushColor() & 0xffffff);
  device.setPressureSize(PaintTool.PENCIL, 100);
  device.setPaintTool(tool);                                   // each tool has its own opacity: set this one's
  device.opacity = 100;
  layer.colorBuffer.fill(0xff3060c0);                          // an opaque ground for the brush to pick up
  if (ground) ground(layer.colorBuffer);
  const hashes = [];
  for (let k = 0; k < STROKES; k++) {
    if (tool === PaintTool.ERASER) layer.colorBuffer.fill(0xff3060c0);   // else the layer is soon all erased
    if (rnd(3) === 0) { const c = rnd(0x1000000); device.setBrushColor(c); device.setPencilColor(c); }
    if (rnd(5) === 0) device.cleanBrush();
    device.opacity = rnd(4) === 0 ? 1 + rnd(100) : 100;
    const n = 1 + rnd(10), pts = [];
    let x = rnd(W + 60) - 30, y = rnd(H + 60) - 30;
    for (let i = 0; i < n; i++) {
      pts.push([x + rnd(100) / 100, y + rnd(100) / 100]);
      if (rnd(4)) { x += rnd(41) - 20; y += rnd(41) - 20; }    // some samples repeat the position
    }
    const mode = rnd(3), p0 = (1 + rnd(100)) / 100;
    const pressure = mode === 0 ? () => 0.5 : mode === 1 ? (i) => Math.min(1, p0 + i * 0.07) : () => (1 + rnd(100)) / 100;
    const size = 1 + rnd(64);
    if (rnd(8) === 0) {                                          // a cancelled stroke first: it must leave no trace
      device.setPaintTool(tool); device.setBrushSize(tool, size);
      device.beginStroke(pts[0][0] + 7, pts[0][1] - 5, 0.5);
      for (const [px, py] of pts) device.moveStroke(px - 3, py + 9, 0.5);
      device.cancelStroke();
    }
    stroke(device, tool, size, pts, pressure);
    hashes.push(fnv(layer.colorBuffer));
  }
  return hashes;
}

export const CASES = [];
for (const [tool, name] of [[PaintTool.BRUSH, 'brush'], [PaintTool.PENCIL, 'pencil'], [PaintTool.ERASER, 'eraser']]) {
  for (const dpr of [1, 2]) CASES.push({ key: `${name}@${dpr}`, tool, dpr });
}
for (const dpr of [1, 2]) CASES.push({ key: `brushLight@${dpr}`, tool: PaintTool.BRUSH, dpr, mixing: 'light' });   // brush@ is Paint, the default
// the knife only moves paint, so it needs a varied ground: vertical stripes of colour and of blank canvas
const STRIPES = [0xff1e14dc, 0xff00d7ff, 0xffc83c1e, 0, 0x80406080];
const stripes = (px) => { for (let i = 0; i < px.length; i++) px[i] = STRIPES[Math.floor((i % W) / 20) % STRIPES.length]; };
for (const dpr of [1, 2]) CASES.push({ key: `knife@${dpr}`, tool: PaintTool.KNIFE, dpr, ground: stripes });

// The fixture's hashes for one case, rendered on Devices made by `makeDevice(dpr, W, H)`.
export const runCase = (makeDevice, c) =>
  battery(makeDevice, c.tool, c.dpr, (d) => { d.dabSpacing = false; if (c.mixing) d.setMixing(c.mixing); }, c.ground);
