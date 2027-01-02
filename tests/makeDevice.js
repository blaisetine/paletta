// The test Device, free of Node-only code so that a browser page can build the same one
// (tests/browser/harness.html): the unit tests pass a fake canvas, the browser a real one.
import { BlendOps } from '../js/rendering/blendOps.js';
import { History } from '../js/history.js';
import { Device } from '../js/device.js';
import { PaintDocument } from '../js/document.js';

export const noop = () => {};

// A Device with one layer in a real document and a stubbed layer panel (identity view transform).
export function makeDeviceOn(canvas, dpr, W, H) {
  globalThis.devicePixelRatio = dpr;
  const blendOps = new BlendOps(); blendOps.init();
  const doc = new PaintDocument();
  const lp = { visible: false, updatePreviews: noop };
  globalThis.app = { cleanBrushTool: { isDirty: noop }, historyPrev: { enable: noop }, historyNext: { enable: noop },
                     layerPanel: lp, colorPicker: {}, document: doc };
  const history = new History(); history.layerPanel = lp; history.attachDocument(doc);
  const device = new Device();
  Object.assign(device, { history, layerPanel: lp, canvas });
  device.attachDocument(doc);
  device.context = device.canvas.getContext('2d');
  globalThis.app.device = device;
  device.initPaintTools();
  device.reset(W, H, 0xffffffff, { surface: 'smooth', texture: 0 });
  device.toCanvasCoords = (x, y) => ({ x, y });
  const layer = { colorBuffer: new Uint32Array(W * H), opacity: 0x10000, visible: true, locked: false, blend: blendOps.getBlendFunction(0) };
  doc.insertLayer(0, layer); doc.setActiveLayer(layer);
  return { device, history, layer, blendOps, doc };
}

// A stroke from a pen (pressure applies) unless another pointer type is given.
export function stroke(device, tool, size, pts, pressure, pointerType = 'pen') {
  device.setPaintTool(tool); device.setBrushSize(tool, size);
  device.beginStroke(pts[0][0], pts[0][1], pressure ? pressure(0) : 0.5, pointerType);
  pts.slice(1).forEach(([x, y], i) => device.moveStroke(x, y, pressure ? pressure(i + 1) : 0.5));
  device.endStroke();
}
