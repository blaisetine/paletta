// The stroke goldens' battery, shared by the unit test (Node, fake canvas) and the browser
// determinism test (e2e/determinism.spec.js, through tests/browser/harness.html): both must give
// the fixture's hashes byte for byte.
import { PaintTool } from '../js/tools/paintTools.js';
import { Tip } from '../js/rendering/brushMask.js';
import { stroke } from './makeDevice.js';

export const W = 160, H = 120, STROKES = 75;

export function fnv(pixels) {
  let h = 0x811c9dc5;
  for (let i = 0; i < pixels.length; i++) h = Math.imul(h ^ pixels[i], 0x01000193) >>> 0;
  return h.toString(16).padStart(8, '0');
}

// Strokes of 1–64 (×dpr) px that wander across and off the canvas, with constant, ramping or random
// pressure (pressure changes size and opacity within a stroke), colour changes and brush cleaning.
// `light` scales the pen pressure (a light hand leaves a grainy tool's tooth partly empty).
export function battery(makeDevice, tool, dpr, setup, ground, light = 1) {
  let seed = 7919 * (tool + 1) + dpr * 101;
  const rnd = (n) => { seed = (seed * 1103515245 + 12345) & 0x7fffffff; return (seed >>> 8) % n; };   // the low bits of this LCG cycle fast
  const { device, layer } = makeDevice(dpr, W, H);
  // no grain and hard edges (the pencil's default preset has grain), what the goldens were made with; a case's
  // setup gives its own
  for (const t of [PaintTool.BRUSH, PaintTool.PENCIL]) { device.setGrain(t, 0); device.setEdge(t, 0); }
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
    const pressure = mode === 0 ? () => 0.5 * light : mode === 1 ? (i) => Math.min(1, p0 + i * 0.07) * light : () => (1 + rnd(100)) / 100 * light;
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

// Presets with grain and soft edges (phase 2): the brush's and the pencil's textured rasterizers, [grain, edge]
// in percent, at a light hand; the pencils with their dabs spaced, as they paint.
for (const dpr of [1, 2]) {
  CASES.push({ key: `brushGrain@${dpr}`, tool: PaintTool.BRUSH, dpr, texture: [100, 0], light: 0.3 });
  CASES.push({ key: `brushSoft@${dpr}`, tool: PaintTool.BRUSH, dpr, texture: [0, 50] });
  CASES.push({ key: `brushGrainSoft@${dpr}`, tool: PaintTool.BRUSH, dpr, texture: [50, 25], light: 0.3, mixing: 'light' });
  CASES.push({ key: `graphite@${dpr}`, tool: PaintTool.PENCIL, dpr, texture: [75, 0], light: 0.3, spaced: true });
  CASES.push({ key: `graphiteSide@${dpr}`, tool: PaintTool.PENCIL, dpr, texture: [100, 50], light: 0.3, spaced: true });
}

// Shaped tips (phase 3): a flat, a filbert (with its soft edge), a flat catching the grain, and the pencil's
// side (soft, grainy, its dabs spaced along its thickness). They turn with the battery's wandering strokes.
for (const dpr of [1, 2]) {
  CASES.push({ key: `brushFlat@${dpr}`, tool: PaintTool.BRUSH, dpr, tip: Tip.FLAT });
  CASES.push({ key: `brushFilbert@${dpr}`, tool: PaintTool.BRUSH, dpr, tip: Tip.FILBERT, texture: [0, 25] });
  CASES.push({ key: `brushFlatGrain@${dpr}`, tool: PaintTool.BRUSH, dpr, tip: Tip.FLAT, texture: [100, 0], light: 0.3, mixing: 'light' });
  CASES.push({ key: `pencilSide@${dpr}`, tool: PaintTool.PENCIL, dpr, tip: Tip.SIDE, texture: [100, 50], light: 0.3, spaced: true });
}

// Painting surfaces (rendering/surface.js), on the painting: the Dry brush and the 6B catch each surface's own tooth,
// and the plain brushes (Round, and a Flat) its base tooth, at a light hand where it shows. Smooth is every case above.
for (const surface of ['canvas', 'linen', 'coldpress']) {
  for (const dpr of surface === 'canvas' ? [1, 2] : [1]) {
    CASES.push({ key: `brushDry_${surface}@${dpr}`, tool: PaintTool.BRUSH, dpr, surface, texture: [100, 0], light: 0.3 });
    CASES.push({ key: `pencil6B_${surface}@${dpr}`, tool: PaintTool.PENCIL, dpr, surface, texture: [100, 0], light: 0.3, spaced: true });
    CASES.push({ key: `brushTooth_${surface}@${dpr}`, tool: PaintTool.BRUSH, dpr, surface, light: 0.5 });
  }
}
CASES.push({ key: 'brushFlatTooth_canvas@1', tool: PaintTool.BRUSH, dpr: 1, surface: 'canvas', tip: Tip.FLAT, light: 0.5 });
CASES.push({ key: 'brushSoftTooth_canvas@1', tool: PaintTool.BRUSH, dpr: 1, surface: 'canvas', texture: [0, 25], light: 0.5 });   // the Blender's edge

// The fixture's hashes for one case, rendered on Devices made by `makeDevice(dpr, W, H)`.
export const runCase = (makeDevice, c) =>
  battery(makeDevice, c.tool, c.dpr, (d) => {
    if (c.surface) d.doc.setPaper({ surface: c.surface, texture: 50 }, d.bgColor);
    d.dabSpacing = !!c.spaced;
    if (c.mixing) d.setMixing(c.mixing);
    if (c.texture) { d.setGrain(c.tool, c.texture[0]); d.setEdge(c.tool, c.texture[1]); }
    if (c.tip) d.setTip(c.tool, c.tip);
  }, c.ground, c.light);
