import { describe, it, expect } from 'vitest';
import { TouchEvent } from '../js/touch.js';
import { setupPanel, consistent, noop } from './helpers.js';

describe('layer panel and history (B1, B2, B6, B10, C1)', () => {
  it.each([['merge top layer down', (s) => s.lp.mergeLayer(s.lp.activeLayerIndex)],
           ['delete top layer', (s) => s.lp.deleteLayer(s.lp.activeLayerIndex)]])('%s keeps panel/device/history consistent; undo restores', (_, op) => {
    const s = setupPanel(2);
    op(s);
    expect(s.lp.activeLayerIndex).toBe(0);
    expect(consistent(s)).toBe(true);
    s.history.prev();
    expect(s.lp.layers.length).toBe(2);
    expect(consistent(s)).toBe(true);
  });

  it('moving a layer across the active one keeps the same active layer', () => {
    const s = setupPanel(4);
    s.lp.setActiveLayer(2);
    const active = s.lp.activeLayer;
    s.lp.moveLayer(3, 0, false);
    expect(s.lp.activeLayer).toBe(active);
    expect(consistent(s)).toBe(true);
  });

  it('undo/redo of a new layer that is not active keeps the selection', () => {
    const s = setupPanel(3);
    s.lp.setActiveLayer(0);
    const sel = s.lp.activeLayer;
    s.history.prev();
    expect(s.lp.layers.length).toBe(2);
    expect(s.lp.activeLayer).toBe(sel);
    expect(consistent(s)).toBe(true);
    s.history.next();
    expect(s.lp.layers.length).toBe(3);
    expect(consistent(s)).toBe(true);
  });

  it('undo/redo after switching layers applies to the painted layer only', () => {
    const { lp, history } = setupPanel(2, 32, 32);
    const top = lp.layers[1], bottom = lp.layers[0];
    bottom.colorBuffer.fill(0xff00ff00);
    lp.setActiveLayer(1);
    top.colorBuffer.fill(0xff0000ff);
    history.addLayerDraw({ layer: top, tiles: [{ x: 0, y: 0, w: 32, h: 32, pixels: new Uint32Array(32 * 32) }] });
    lp.setActiveLayer(0);
    history.prev();
    expect(top.colorBuffer.every((v) => v === 0)).toBe(true);
    expect(bottom.colorBuffer.every((v) => v === 0xff00ff00)).toBe(true);
    expect(lp.activeLayer).toBe(bottom);
    history.next();
    expect(top.colorBuffer.every((v) => v === 0xff0000ff)).toBe(true);
    expect(bottom.colorBuffer.every((v) => v === 0xff00ff00)).toBe(true);
  });

  it('merge down of 50% white onto an empty layer is premultiplied [128,128,128,128]', () => {
    const { lp } = setupPanel(2);
    lp.layers[1].colorBuffer.fill(0x80808080);
    lp.mergeLayer(1);
    expect(lp.layers[0].colorBuffer[0] >>> 0).toBe(0x80808080);
  });

  it('history trim keeps a valid index and exact storage accounting', () => {
    const { history } = setupPanel(2);
    for (let i = 0; i < 12; i++) history.__add(0x5, { index: 0, opacity: 0x10000 }, 4000000);
    expect(history.index).toBeGreaterThan(0);
    expect(history.index).toBeLessThanOrEqual(history.changes.length);
    expect(() => history.prev()).not.toThrow();
    expect(history.storageSize).toBe(history.changes.reduce((a, c) => a + c.size, 0));
  });

  it('storage accounting holds across replace and truncation; delete counts the layer', () => {
    const s = setupPanel(3, 64, 64);
    s.lp.deleteLayer(2); s.history.prev(); s.history.prev(); s.history.next(); s.lp.addLayer(true);
    expect(s.history.storageSize).toBe(s.history.changes.reduce((a, c) => a + c.size, 0));
  });
});

describe('BubbleCtrl (F1, B14)', () => {
  it('the layer opacity drag moves from the current value by the signed travel from the press point', () => {
    const { lp } = setupPanel(2);
    const b = lp.selectLayerOpacity;
    expect([b.scaleValue, b.offsetValue, b.maxValue]).toEqual([0.4, 0, 100]);
    expect(lp.selectLayerBlendMode).toBeUndefined();          // blend modes are picked from a list
    const set = [], shown = [];
    b.init((h) => { b.h = h; }, () => 50, (v) => set.push(v), (v) => shown.push(v));
    b.ctrl = { style: {} };
    const move = (x) => ({ etype: TouchEvent.MOVE, touches: [{ pageX: x, pageY: 160 }] });
    b.onTouch(move(100), { pageX: 100, pageY: 160 });       // no travel yet: the value stays
    b.h({ etype: TouchEvent.END });
    expect(set).toEqual([]);
    expect(shown).toEqual([50, 50]);                          // shown, then the preview reverted
    shown.length = 0;
    b.onTouch(move(112), { pageX: 100, pageY: 160 });       // the first move already counts from the press
    b.h(move(150));
    b.h({ etype: TouchEvent.END });
    expect(shown).toEqual([55, 70]);                          // 50 + 0.4 * 12, then 50 + 0.4 * 50
    expect(set).toEqual([70]);
    set.length = 0;
    b.onTouch(move(-1000), { pageX: 0, pageY: 0 });
    b.h({ etype: TouchEvent.END });
    expect(set).toEqual([0]);                                 // clamped
  });
});

describe('document model views (1.2)', () => {
  it('random walk: panel, device and history stay consistent; at most one back-buffer rebuild per operation', () => {
    let seed = 7; const rnd = (n) => { seed = (seed * 1103515245 + 12345) & 0x7fffffff; return seed % n; };
    const s = setupPanel(3, 16, 16);
    const { lp, history, device, doc } = s;
    const paint = () => { const l = doc.activeLayer; const c = (0xff << 24) | rnd(0xffffff); for (let i = 0; i < 64; i++) l.colorBuffer[rnd(l.colorBuffer.length)] = c; l.tiles.fill(1); };
    const ops = [
      ['add', () => lp.addLayer(true)],
      ['duplicate', () => lp.duplicateLayer(lp.activeLayerIndex)],
      ['merge', () => lp.mergeLayer(lp.activeLayerIndex)],
      ['delete', () => lp.deleteLayer(rnd(lp.layers.length))],
      ['move', () => lp.moveLayer(rnd(lp.layers.length), rnd(lp.layers.length), true)],
      ['select', () => lp.setActiveLayer(rnd(lp.layers.length))],
      ['visible', () => lp.toggleLayerVisible(rnd(lp.layers.length))],
      ['locked', () => lp.toggleLayerLocked(rnd(lp.layers.length))],
      ['opacity', () => lp.setLayerOpacity(rnd(lp.layers.length), rnd(0x10001))],
      ['blend', () => lp.setLayerBlendMode(rnd(lp.layers.length), rnd(12))],
      ['paint below', () => { if (doc.activeIndex === 0) return; const i = rnd(doc.activeIndex); const l = doc.layers[i]; l.colorBuffer.fill(0xff000000 | rnd(0xffffff)); l.tiles.fill(1); doc.layerChanged(l, 'pixels'); }],
      ['undo', () => history.prev()],
      ['redo', () => history.next()],
      ['newProject', () => device.newProject(16, 16, 0xff000000 | rnd(0xffffff), { surface: 'smooth', texture: 0 })],
      ['paper', () => lp.paper.set({ surface: ['smooth', 'canvas', 'linen'][rnd(3)], texture: rnd(101), bgColor: (0xff000000 | rnd(0xffffff)) >>> 0 })],
    ];
    for (let t = 0; t < 400; t++) {
      const [name, op] = ops[rnd(ops.length)];
      paint();
      const before = device.backBufferBuilds;
      op();
      const ok = consistent(s);
      expect(ok, `step ${t}: ${name}`).toBe(true);
      expect(device.backBufferBuilds - before, `step ${t}: ${name}`).toBeLessThanOrEqual(1);
      const a = doc.activeLayer;
      expect(device.isLayerWriteEnabled).toBe(a.visible && !a.locked);
      expect(device.colorBuffer).toBe(a.colorBuffer);
    }
  });
});

// Paper changes (ui/paper.js) are undo steps like the layers': one per change committed, not per preview.
describe('paper changes and history', () => {
  const WHITE = 0xffffffff, GREY = 0xff808080;
  const paperOf = (doc) => ({ surface: doc.paper.surface, texture: doc.paper.texture, bgColor: doc.bgColor >>> 0 });
  const slide = (lp, etype, pageX) => lp.paper.__onTextureSlide({ etype, touches: [{ pageX }], stopPropagation: noop });

  it('a committed change is one step; undo puts the old paper back, redo the new; strokes around it undo as they were', () => {
    const s = setupPanel(1, 32, 32), { lp, history, doc, device } = s;
    device.reset(32, 32, WHITE, { surface: 'canvas', texture: 50 });
    lp.addLayer(false);
    const layer = doc.layers[0];
    const draw = (color) => {                             // a stroke over the whole layer, as the recorder records it
      const before = layer.colorBuffer.slice();
      layer.colorBuffer.fill(color);
      history.addLayerDraw({ layer, tiles: [{ x: 0, y: 0, w: 32, h: 32, pixels: before }] });
    };
    draw(0xff0000ff);
    lp.paper.set({ surface: 'linen', texture: 30, bgColor: GREY });
    draw(0xff00ff00);
    expect(history.changes.length).toBe(3);
    const states = [];
    const look = () => ({ paper: paperOf(doc), pixel: layer.colorBuffer[0] >>> 0, draw: device.__draw, tooth: device.texture && device.texture.tooth });
    device.setPaintTool(0);
    states.push(look());
    for (let k = 0; k < 3; k++) { history.prev(); states.push(look()); }
    expect(states.map((t) => [t.paper, t.pixel])).toEqual([
      [{ surface: 'linen', texture: 30, bgColor: GREY }, 0xff00ff00],
      [{ surface: 'linen', texture: 30, bgColor: GREY }, 0xff0000ff],
      [{ surface: 'canvas', texture: 50, bgColor: WHITE }, 0xff0000ff],
      [{ surface: 'canvas', texture: 50, bgColor: WHITE }, 0],
    ]);
    expect([states[1].tooth, states[2].tooth]).toEqual([15, 20]);     // the brush catches the paper it is back on
    expect(consistent(s)).toBe(true);
    for (let k = 3; k > 0; k--) { history.next(); expect(look()).toEqual(states[k - 1]); }
    expect(consistent(s)).toBe(true);
    history.prev(); history.prev();                       // a new change after an undo drops the redo, as any step does
    lp.paper.set({ surface: 'coldpress', texture: 50, bgColor: WHITE });
    expect(history.changes.length).toBe(2);
    history.prev();
    expect(paperOf(doc)).toEqual({ surface: 'canvas', texture: 50, bgColor: WHITE });
  });

  it('a drag of the texture slider is one step, from where it began; a cancelled drag none, and the paper as it was', () => {
    const { lp, history, doc, device } = setupPanel(1, 16, 16);
    device.reset(16, 16, WHITE, { surface: 'canvas', texture: 50 });
    lp.addLayer(false);
    lp.paper.el.texture = { getBoundingClientRect: () => ({ left: 0, width: 100 }) };
    slide(lp, TouchEvent.START, 40);
    for (const x of [35, 30, 20, 10]) slide(lp, TouchEvent.MOVE, x);
    expect(doc.paper.texture).toBe(10);                    // the drag shows as it goes
    expect(history.changes.length).toBe(0);
    slide(lp, TouchEvent.END, 12);
    expect([doc.paper.texture, history.changes.length]).toEqual([12, 1]);
    slide(lp, TouchEvent.START, 80);
    slide(lp, TouchEvent.MOVE, 90);
    slide(lp, TouchEvent.CANCEL, 90);
    expect([doc.paper.texture, history.changes.length]).toEqual([12, 1]);
    slide(lp, TouchEvent.START, 12);
    slide(lp, TouchEvent.END, 12);                         // pressed and let go where it was: no step
    expect(history.changes.length).toBe(1);
    history.prev();
    expect(doc.paper.texture).toBe(50);
    history.next();
    expect(doc.paper.texture).toBe(12);
  });

  it('a colour previewed as it is picked is one step once chosen, or as the popup closes without a choice', () => {
    const { lp, history, doc, device } = setupPanel(1, 16, 16);
    device.reset(16, 16, WHITE, { surface: 'canvas', texture: 50 });
    lp.addLayer(false);
    for (const c of [0xff102030, 0xff203040, 0xff304050]) lp.paper.__preview({ bgColor: c });
    expect([doc.bgColor >>> 0, history.changes.length]).toEqual([0xff304050, 0]);
    lp.paper.set(lp.paper.__with({ bgColor: 0xff405060 }), lp.paper.editFrom);
    expect(history.changes.length).toBe(1);
    lp.paper.__preview({ bgColor: 0xff000000 });
    lp.popup = lp.paper.popup = {};                        // the popup open, then closed
    lp.closePopup();
    expect(history.changes.length).toBe(2);
    history.prev();
    expect(doc.bgColor >>> 0).toBe(0xff405060);
    history.prev();
    expect(doc.bgColor >>> 0).toBe(WHITE);
    history.next(); history.next();
    expect(doc.bgColor >>> 0).toBe(0xff000000);
  });
});
