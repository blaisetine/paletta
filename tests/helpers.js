import { fakeElement } from './setup/globals.js';
import { BlendOps } from '../js/blendOps.js';
import { DirtyRects } from '../js/dirtyRects.js';
import { History } from '../js/history.js';
import { Device } from '../js/device.js';
import { LayerPanel } from '../js/layers.js';

export const noop = () => {};
export const eq = (a, b) => a.length === b.length && a.every((v, i) => v === b[i]);

// A Device with one layer and a stubbed layer panel (identity view transform).
export function makeDevice(dpr, W, H) {
  globalThis.devicePixelRatio = dpr;
  const blendOps = new BlendOps(); blendOps.init();
  const layer = { colorBuffer: new Uint32Array(W * H), opacity: 0x10000, visible: true, blend: blendOps.getBlendFunction(0) };
  const lp = { reset: noop, getLayers: () => [layer], getActiveLayerIndex: () => 0, visible: false, updatePreviews: noop };
  globalThis.app = { trace: noop, cleanBrushTool: { isDirty: noop }, historyPrev: { enable: noop }, historyNext: { enable: noop },
                     layerPanel: lp, colorPicker: {} };
  const history = new History(); history.layerPanel = lp;
  const device = new Device();
  Object.assign(device, { history, dirtyRects: new DirtyRects(), layerPanel: lp, canvas: fakeElement('canvas') });
  device.context = device.canvas.getContext('2d');
  globalThis.app.device = device;
  device.initPaintTools();
  device.reset(W, H, 0xffffffff);
  device.toCanvasCoords = (x, y) => ({ x, y });
  device.colorBuffer = layer.colorBuffer; device.activeLayerIndex = 0;
  history.setActiveLayer(layer);
  return { device, history, layer, blendOps };
}

export function stroke(device, tool, size, pts, pressure) {
  device.setPaintTool(tool); device.setBrushSize(tool, size);
  device.beginStroke(pts[0][0], pts[0][1], pressure ? pressure(0) : 0.5);
  pts.slice(1).forEach(([x, y], i) => device.moveStroke(x, y, pressure ? pressure(i + 1) : 0.5));
  device.endStroke();
}

export const stencilBits = (device) => device.stencilBuffer.reduce((a, w) => a + (w.toString(2).split('1').length - 1), 0);

// A LayerPanel with a stubbed device and page slider.
export function setupPanel(nLayers, W = 8, H = 8) {
  const lp = new LayerPanel();
  lp.blendOps.init();
  lp.pageSlider = { addItem: noop, removeItem: noop, moveItem: noop, reset: noop };
  lp.__renderLayerPreview = noop;
  const history = new History();
  globalThis.app = { historyPrev: { enable: noop }, historyNext: { enable: noop }, layerPanel: lp };
  history.layerPanel = lp;
  const device = { setLayerWriteEnabled: noop, present: noop, clear: noop, backBufferBuilds: 0,
                   updateBackBuffer() { this.backBufferBuilds++; }, setActiveLayer(i) { this.active = i; this.backBufferBuilds++; } };
  globalThis.app.device = device;
  lp.device = device; lp.history = history;
  history.reset(W, H); lp.reset(W, H);
  for (let i = 0; i < (nLayers || 2); i++) lp.addLayer(i > 0);
  return { lp, history, device };
}

export const consistent = ({ lp, device, history }) =>
  lp.layers[lp.activeLayerIndex] === lp.activeLayer && device.active === lp.activeLayerIndex && history.activeLayer === lp.activeLayer &&
  history.colorBufferPrev.every((v, i) => v === lp.activeLayer.colorBuffer[i]);
