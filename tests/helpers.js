import { fakeElement } from './setup/globals.js';
import { BlendOps } from '../js/blendOps.js';
import { DirtyRects } from '../js/dirtyRects.js';
import { History } from '../js/history.js';
import { Device } from '../js/device.js';
import { LayerPanel } from '../js/layers.js';
import { PaintDocument } from '../js/document.js';

export const noop = () => {};
export const eq = (a, b) => a.length === b.length && a.every((v, i) => v === b[i]);

// A Device with one layer in a real document and a stubbed layer panel (identity view transform).
export function makeDevice(dpr, W, H) {
  globalThis.devicePixelRatio = dpr;
  const blendOps = new BlendOps(); blendOps.init();
  const doc = new PaintDocument();
  const lp = { visible: false, updatePreviews: noop };
  globalThis.app = { trace: noop, cleanBrushTool: { isDirty: noop }, historyPrev: { enable: noop }, historyNext: { enable: noop },
                     layerPanel: lp, colorPicker: {}, document: doc };
  const history = new History(); history.layerPanel = lp; history.attachDocument(doc);
  const device = new Device();
  Object.assign(device, { history, dirtyRects: new DirtyRects(), layerPanel: lp, canvas: fakeElement('canvas') });
  device.attachDocument(doc);
  device.context = device.canvas.getContext('2d');
  globalThis.app.device = device;
  device.initPaintTools();
  device.reset(W, H, 0xffffffff);
  device.toCanvasCoords = (x, y) => ({ x, y });
  const layer = { colorBuffer: new Uint32Array(W * H), opacity: 0x10000, visible: true, locked: false, blend: blendOps.getBlendFunction(0) };
  doc.insertLayer(0, layer); doc.setActiveLayer(layer);
  return { device, history, layer, blendOps, doc };
}

export function stroke(device, tool, size, pts, pressure) {
  device.setPaintTool(tool); device.setBrushSize(tool, size);
  device.beginStroke(pts[0][0], pts[0][1], pressure ? pressure(0) : 0.5);
  pts.slice(1).forEach(([x, y], i) => device.moveStroke(x, y, pressure ? pressure(i + 1) : 0.5));
  device.endStroke();
}

export const stencilBits = (device) => device.stencilBuffer.reduce((a, w) => a + (w.toString(2).split('1').length - 1), 0);

// A LayerPanel and History over a real document; the device is a real Device whose
// back buffer rebuilds are counted (presents are real too, on a fake canvas).
export function setupPanel(nLayers, W = 8, H = 8) {
  const doc = new PaintDocument();
  const lp = new LayerPanel();
  lp.blendOps.init();
  lp.pageSlider = { addItem: noop, removeItem: noop, moveItem: noop, reset: noop };
  lp.__renderLayerPreview = noop;
  const history = new History();
  globalThis.app = { trace: noop, historyPrev: { enable: noop }, historyNext: { enable: noop }, layerPanel: lp, document: doc };
  history.layerPanel = lp;
  const device = new Device();
  Object.assign(device, { history, layerPanel: lp, canvas: fakeElement('canvas'), backBufferBuilds: 0 });
  device.context = device.canvas.getContext('2d');
  const build = device.updateBackBuffer;
  device.updateBackBuffer = function () { this.backBufferBuilds++; build.call(this); };
  device.updateTransform = noop;
  globalThis.app.device = device;
  lp.device = device; lp.history = history;
  history.attachDocument(doc); device.attachDocument(doc); lp.attachDocument(doc);
  device.reset(W, H, 0xffffffff);
  for (let i = 0; i < (nLayers || 2); i++) lp.addLayer(i > 0);
  return { lp, history, device, doc };
}

// The back buffer, when valid, equals the composite of the visible layers below the active one,
// and the history snapshot equals the active layer.
export const consistent = ({ lp, device, history, doc }) => {
  if (lp.layers !== doc.layers || lp.activeLayer !== doc.activeLayer || history.activeLayer !== doc.activeLayer) return false;
  if (!history.colorBufferPrev.every((v, i) => v === doc.activeLayer.colorBuffer[i])) return false;
  const expect = new Uint32Array(doc.width * doc.height).fill(doc.bgColor);
  for (let i = 0; i < doc.activeIndex; i++) {
    const l = doc.layers[i];
    if (l.visible) l.blend(expect, expect, l.colorBuffer, l.opacity, doc.width, 0, 0, doc.width, doc.height);
  }
  device.present(0, 0, doc.width, doc.height);
  return device.backBuffer.every((v, i) => v === expect[i]);
};
