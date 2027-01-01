// The capture of what the painter did (eventCapture.js) and the player's reading of it (EventTrack,
// mapView in player.js), without a browser: the app's objects are small fakes with the methods the
// capture wraps, the window a listener table.
import { describe, it, expect, beforeEach, afterEach } from 'vitest';
import { EventCapture } from '../js/recording/eventCapture.js';
import { EventTrack, mapView } from '../js/recording/player.js';
import { Presets } from '../js/tools/presets.js';

class FakeDevice {
  constructor() {
    this.canvasWidth = 400; this.canvasHeight = 300;
    this.cvTransform = { tx: 100, ty: 50, s: 1, r: 0 }; this.viewIsFit = true;
    this.brushColor = 0x332211; this.toolSizes = [10, 4]; this.toolOpacity = [100]; this.mixing = 'paint';
    this.loading = Math.round(2.5 * 0x10000 / 100); this.paintTool = 0; this.calls = [];
    this.layerPanel = new FakeLayers();
  }
  updateTransform(tf) { this.cvTransform = tf; this.viewIsFit = !!this.__fitting; this.calls.push('view'); }
  setBrushColor(c) { this.calls.push(['color', c]); }
  setBrushSize(tool, size) { this.calls.push(['size', tool, size]); }
  setBrushOpacity(o, tool) { this.calls.push(['opacity', o, tool]); }
  setMixing(m) { this.calls.push(['mixing', m]); }
  setBlending(p) { this.calls.push(['blending', p]); }
  setAutoClean(on) { this.calls.push(['autoClean', on]); }
  setPressureSize(tool, p) { this.calls.push(['pressureSize', tool, p]); }
  setGrain(tool, p) { this.calls.push(['grain', tool, p]); }
  setEdge(tool, p) { this.calls.push(['edge', tool, p]); }
  setTip() {}                                         // a preset's tip: not a recorded value (the preset is)
  setPencilColor(c) { this.calls.push(['pencil', c]); }
  cleanBrush() { this.calls.push(['clean']); }
}
class FakeLayers {
  constructor() {
    this.doc = { activeIndex: 1 }; this.popup = null; this.blendPopup = { id: 'blend' }; this.opacityPopup = { id: 'opacity' };
    this.pageSlider = { scrollOffset: 0, __setScroll(o) { this.scrollOffset = o; } };
  }
  setActiveLayer(i) { this.doc.activeIndex = i; }
  __openPopup(popup) { this.closePopup(); this.popup = popup; }
  closePopup() { this.popup = null; }
  __renderOpacitySlider() {}
}
// an open panel at (100, 50): a press inside it is a touch on it
const fakePanel = (buttonId, isOpen = true) => {
  const el = { contains: (t) => t === el || t === el.child, getBoundingClientRect: () => ({ left: 100, top: 50 }) };
  el.child = {};
  return { el, isOpen, owner: { widget: { buttonId } } };
};
class FakeToolbar {
  constructor() {
    this.paintTool = 0; this.__visible = true;
    this.pageSlider = { scrollOffset: 0, __setScroll(o) { this.scrollOffset = o; } };
    this.widgets = [{ buttonId: 'brushTool', opened: false, button: { id: 'toolbar-brushTool' } },
                    { buttonId: 'layers', opened: false, button: { id: 'toolbar-layers' } }];
  }
  selectPaintTool(t) { this.paintTool = t; }
  __widgetFromElement(el) { return this.widgets.find(w => w.button === el) || null; }
  onWidgetClick(e) { const w = this.__widgetFromElement(e.target); if (w.opened) this.__close(w); else w.opened = true; }
  __close(w) { w.opened = false; }
  toggle() { this.__visible = !this.__visible; }
  __order() { return this.widgets.map(w => w.buttonId); }
}

const WRAPPED = { device: ['updateTransform', 'setBrushColor', 'setBrushSize', 'setBrushOpacity', 'setMixing', 'setBlending', 'setPressureSize', 'cleanBrush'],
                  toolbar: ['selectPaintTool', 'onWidgetClick', '__close', 'toggle'] };

let listeners, clock, realNow;
beforeEach(() => {
  listeners = new Map();
  globalThis.addEventListener = (type, fn) => listeners.set(type, [...(listeners.get(type) || []), fn]);
  globalThis.removeEventListener = (type, fn) => listeners.set(type, (listeners.get(type) || []).filter(f => f !== fn));
  clock = 1000;
  realNow = performance.now;
  performance.now = () => clock;
  globalThis.innerHeight = 600;
});
afterEach(() => {
  performance.now = realNow;
  delete globalThis.addEventListener;
  delete globalThis.removeEventListener;
});
const fire = (type, e) => { for (const f of listeners.get(type) || []) f({ type, ...e }); };

function fakeApp() {
  return { device: new FakeDevice(), toolbar: new FakeToolbar(),
           panels: { panels: [fakePanel('settings', false), fakePanel('colorPicker')] } };
}

describe('EventCapture', () => {
  it('records the view, the toolbar, the brush and each pen sample, in time order from the recording start', () => {
    const app = fakeApp(), d = app.device, tb = app.toolbar;
    const cap = new EventCapture(app);
    cap.start();
    expect(cap.state).toMatchObject({ tool: 0, color: 0x112233, sizes: [10, 4], blending: 2.5, autoClean: false, layer: 1, toolbar: true,
                                      order: ['brushTool', 'layers'] });
    expect(cap.viewport).toEqual({ w: 1024, h: 600, dpr: 1 });

    clock = 1010; d.setBrushColor(0x0000ff);
    clock = 1020; d.setBrushColor(0x00ff00);                        // dragged: the last value of the interval
    clock = 1100; tb.selectPaintTool(1);
    clock = 1101; tb.selectPaintTool(1);                            // no change, no event
    clock = 1200; tb.onWidgetClick({ target: tb.widgets[1].button });
    clock = 1300; tb.onWidgetClick({ target: tb.widgets[1].button });
    clock = 1400; d.setBrushSize(1, 7); d.setBrushOpacity(50); d.setMixing('light'); d.setBlending(10); d.setAutoClean(1); d.cleanBrush();
    d.layerPanel.setActiveLayer(0);
    tb.toggle();
    tb.pageSlider.__setScroll(40); tb.pageSlider.__setScroll(80); tb.pageSlider.__setScroll(80);
    // a pen stroke: the move carries three coalesced samples; a hover (no button) is left out
    fire('pointerdown', { timeStamp: 1500, pointerId: 3, pointerType: 'pen', clientX: 10.123, clientY: 20, pressure: 0.1, tiltX: 5, tiltY: -3, buttons: 1 });
    fire('pointermove', { timeStamp: 1512, pointerId: 3, pointerType: 'pen', buttons: 1, getCoalescedEvents: () => [
      { timeStamp: 1504, clientX: 11, clientY: 21, pressure: 0.2 }, { timeStamp: 1508, clientX: 12, clientY: 22, pressure: 0.3 },
      { timeStamp: 1512, clientX: 13, clientY: 23, pressure: 0.25 }] });
    fire('pointerup', { timeStamp: 1520, pointerId: 3, pointerType: 'pen', clientX: 13, clientY: 23, pressure: 0, buttons: 0 });
    fire('pointermove', { timeStamp: 1530, pointerId: 3, pointerType: 'pen', clientX: 14, clientY: 24, buttons: 0 });
    fire('click', { timeStamp: 1521, clientX: 13, clientY: 23, detail: 1 });
    fire('click', { timeStamp: 1522, clientX: 13, clientY: 23, detail: 0 });        // a script's or a key's: not kept
    fire('keydown', { timeStamp: 1540, key: 'z', code: 'KeyZ', ctrlKey: true, target: { nodeType: 1, tagName: 'DIV' } });
    fire('keydown', { timeStamp: 1541, key: 'a', code: 'KeyA', target: { nodeType: 1, tagName: 'INPUT', type: 'text' } });
    // a view gesture: the first change at once, the rest at most every 33 ms with the last kept
    clock = 1600; d.updateTransform({ tx: 0, ty: 0, s: 2, r: 0.5 });
    clock = 1610; d.updateTransform({ tx: 10, ty: 0, s: 2.5, r: 0.5 });
    clock = 1620; d.updateTransform({ tx: 20, ty: 0, s: 3, r: 0.5 });

    const ev = cap.stop(1000);
    expect(ev.map(e => e.slice(1)).filter(e => e[0] === 'u')).toEqual([
      ['u', 'color', 0x00ff00], ['u', 'tool', 1], ['u', 'tap', 'layers'], ['u', 'open', 'layers'], ['u', 'tap', 'layers'],
      ['u', 'close', 'layers'], ['u', 'size', 1, 7], ['u', 'opacity', 0, 50], ['u', 'mixing', 'light'], ['u', 'blending', 10],
      ['u', 'autoClean', true], ['u', 'clean'], ['u', 'layer', 0], ['u', 'toolbar', false], ['u', 'scroll', 80]]);
    expect(ev.filter(e => e[1] === 'p')).toEqual([
      [500, 'p', 0, 3, 1, 10.123, 20, 0.1, 5, -3, 1], [504, 'p', 1, 3, 1, 11, 21, 0.2, 0, 0, 1],
      [508, 'p', 1, 3, 1, 12, 22, 0.3, 0, 0, 1], [512, 'p', 1, 3, 1, 13, 23, 0.25, 0, 0, 1], [520, 'p', 2, 3, 1, 13, 23, 0, 0, 0, 0]]);
    expect(ev.filter(e => e[1] === 'k')).toEqual([[540, 'k', 0, 'z', 'KeyZ', 2]]);
    expect(ev.filter(e => e[1] === 'c')).toEqual([[521, 'c', 13, 23, 1, 0]]);
    expect(ev.filter(e => e[1] === 'v')).toEqual([
      [0, 'v', 1, 0, 300, 200, 1024, 600, 100, 50, 1], [600, 'v', 2, 0.5, 200, 150, 1024, 600, 0, 0, 0],
      [620, 'v', 3, 0.5, 220, 150, 1024, 600, 20, 0, 0]]);
    expect(ev.every((e, i) => i === 0 || e[0] >= ev[i - 1][0])).toBe(true);
    expect(d.calls.filter(c => c[0] === 'color')).toEqual([['color', 0x0000ff], ['color', 0x00ff00]]);    // the app's own calls go on
  });

  it('stop puts the app back: no wrapper and no listener stays', () => {
    const app = fakeApp(), d = app.device, tb = app.toolbar;
    const setScroll = tb.pageSlider.__setScroll, layerScroll = d.layerPanel.pageSlider.__setScroll;
    const cap = new EventCapture(app);
    cap.start();
    expect(Object.hasOwn(d, 'setBrushColor')).toBe(true);
    expect(tb.pageSlider.__setScroll).not.toBe(setScroll);
    cap.stop();
    for (const m of WRAPPED.device) expect(Object.hasOwn(d, m), m).toBe(false);
    for (const m of WRAPPED.toolbar) expect(Object.hasOwn(tb, m), m).toBe(false);
    for (const m of ['setActiveLayer', '__openPopup', 'closePopup', '__renderOpacitySlider']) {
      expect(Object.hasOwn(d.layerPanel, m), m).toBe(false);
    }
    expect(d.layerPanel.pageSlider.__setScroll).toBe(layerScroll);
    expect(tb.pageSlider.__setScroll).toBe(setScroll);                 // its own method, back
    expect([...listeners.values()].flat()).toEqual([]);
    const n = cap.events.length;
    d.setBrushColor(1);
    tb.selectPaintTool(2);
    fire('pointerdown', { timeStamp: 5, pointerId: 1, pointerType: 'pen', clientX: 0, clientY: 0, buttons: 1 });
    expect(cap.events.length).toBe(n);
  });

  it('a touch on an open panel, where on it, its moves merged; the layer popups, slider and list scroll', () => {
    const app = fakeApp(), d = app.device, lp = d.layerPanel;
    app.toolPopover = { isOpen: false, paintTool: 0, open(t) { this.isOpen = true; this.paintTool = t; } };
    const cap = new EventCapture(app);
    cap.start();
    const target = app.panels.panels[1].el.child;
    const pen = (type, t, x, y, buttons = 1) => { clock = t; fire(type, { timeStamp: t, pointerId: 7, pointerType: 'pen', clientX: x, clientY: y, pressure: 0.5, buttons, target }); };
    pen('pointerdown', 1000, 130, 90);
    pen('pointermove', 1010, 131, 91); d.setBrushColor(0x111111);    // the colour dragged with it
    pen('pointermove', 1020, 132, 92); d.setBrushColor(0x222222);
    pen('pointermove', 1050, 140, 95); d.setBrushColor(0x333333);    // a new interval
    pen('pointerup', 1060, 140, 95, 0);
    clock = 1100; fire('pointerdown', { timeStamp: 1100, pointerId: 8, pointerType: 'pen', clientX: 5, clientY: 5, buttons: 1, target: {} });
    fire('pointerup', { timeStamp: 1101, pointerId: 8, pointerType: 'pen', clientX: 5, clientY: 5, buttons: 0, target: {} });   // not on a panel
    clock = 1200; lp.__openPopup(lp.blendPopup, 2); lp.closePopup(); lp.closePopup();             // a second close: none open
    clock = 1300; lp.__openPopup(lp.opacityPopup, 1); lp.__renderOpacitySlider(0x8000);
    clock = 1310; lp.__renderOpacitySlider(0xc000);
    clock = 1400; lp.pageSlider.__setScroll(30); lp.pageSlider.__setScroll(30);
    clock = 1500; app.toolPopover.open(0); app.toolPopover.open(0); app.toolPopover.open(2);    // again: only for another tool
    const ui = cap.stop(1000).filter(e => e[1] === 'u').map(e => [e[0], ...e.slice(2)]);
    expect(ui).toEqual([
      [0, 'touch', 'colorPicker', 30, 40, 0], [10, 'touch', 'colorPicker', 32, 42, 1], [10, 'color', 0x222222],
      [50, 'touch', 'colorPicker', 40, 45, 1], [50, 'color', 0x333333], [60, 'touch', 'colorPicker', 40, 45, 2],
      [200, 'popup', 'blend', 2], [200, 'popup', null], [300, 'popup', 'opacity', 1], [300, 'slide', 75],
      [400, 'layerScroll', 30], [500, 'open', 'toolPopover', 0], [500, 'open', 'toolPopover', 2]]);
  });

  it('the size panel\'s own scroll: its offset when it opens and as it scrolls, merged; other scrolls left out', () => {
    const app = fakeApp(), body = { scrollTop: 12.4 };
    app.toolPopover = { isOpen: false, paintTool: 0, body, open(t) { this.isOpen = true; this.paintTool = t; } };
    const cap = new EventCapture(app);
    cap.start();
    clock = 1100; app.toolPopover.open(1);
    clock = 1200; body.scrollTop = 40; fire('scroll', { target: body });
    clock = 1210; body.scrollTop = 96; fire('scroll', { target: body });               // a swipe: the last of the interval
    clock = 1300; fire('scroll', { target: {} });                                       // another element's
    clock = 1400; body.scrollTop = 0; fire('scroll', { target: body });
    const ui = cap.stop(1000).filter(e => e[1] === 'u').map(e => [e[0], ...e.slice(2)]);
    expect(ui).toEqual([[100, 'open', 'toolPopover', 1], [100, 'popoverScroll', 12], [200, 'popoverScroll', 96], [400, 'popoverScroll', 0]]);
    expect([...listeners.values()].flat()).toEqual([]);
  });

  it('records preset choices, edits and resets; a preset\'s values come at its time, apart from values dragged around it', () => {
    const app = fakeApp(), d = app.device;
    app.presets = new Presets({ device: d });
    const setOpacity = d.setBrushOpacity;
    d.setBrushOpacity = function (...a) { clock += 1; return setOpacity.apply(this, a); };   // applying takes time
    const cap = new EventCapture(app);
    cap.start();
    expect(cap.state.presets).toEqual(new Presets().toJSON());
    clock = 1100; d.setBrushSize(0, 30);                    // a drag on the brush button
    clock = 1110; app.presets.select(0, 'flat');            // within the merge interval: still apart
    clock = 1120; d.setBrushSize(0, 20);                    // and an edit right after
    clock = 1200; d.setPressureSize(0, 75);
    clock = 1210; d.setPressureSize(0, 25);                 // the details chips: merged like a drag
    clock = 1220; d.setGrain(0, 50);
    clock = 1230; d.setGrain(0, 75);                        // merged per tool
    clock = 1240; d.setEdge(1, 25);
    clock = 1245; d.setEdge(0, 50);                         // another tool's: apart
    clock = 1300; app.presets.reset(0);
    clock = 1400; app.presets.select(1, '6b');
    clock = 1500; app.presets.resetAll();
    clock = 1600; app.presets.select(0, 'glaze');           // no such preset: nothing
    const ui = cap.stop(1000).filter(e => e[1] === 'u').map(e => [e[0], ...e.slice(2)]);
    expect(ui).toEqual([
      [100, 'size', 0, 30],
      [110, 'preset', 0, 'flat'], [110, 'size', 0, 32], [110, 'opacity', 0, 100], [110, 'pressureSize', 0, 50], [110, 'grain', 0, 0],
      [110, 'edge', 0, 0], [110, 'blending', 2.5], [110, 'autoClean', false], [110, 'clean'],
      [120, 'size', 0, 20],
      [200, 'pressureSize', 0, 25],
      [220, 'grain', 0, 75], [240, 'edge', 1, 25], [245, 'edge', 0, 50],
      [300, 'presetReset', 0, 'flat'], [300, 'size', 0, 32], [300, 'opacity', 0, 100], [300, 'pressureSize', 0, 50], [300, 'grain', 0, 0],
      [300, 'edge', 0, 0], [300, 'blending', 2.5], [300, 'autoClean', false],
      [400, 'preset', 1, '6b'], [400, 'size', 1, 6], [400, 'opacity', 1, 85], [400, 'pressureSize', 1, 100], [400, 'grain', 1, 100],
      [400, 'edge', 1, 0],
      [500, 'presetsReset'], [500, 'size', 0, 24], [500, 'opacity', 0, 100], [500, 'pressureSize', 0, 100], [500, 'grain', 0, 0],
      [500, 'edge', 0, 0], [500, 'blending', 2.5], [500, 'autoClean', false],
      [500, 'size', 1, 3], [500, 'opacity', 1, 70], [500, 'pressureSize', 1, 50], [500, 'grain', 1, 50], [500, 'edge', 1, 0], [500, 'clean']]);
    expect(d.calls.filter(c => c[0] === 'pencil')).toEqual([['pencil', 0x1e1e22], ['pencil', 0x4c4d52]]);   // not an event: the preset sets it
    for (const m of ['select', 'reset', 'resetAll']) expect(Object.hasOwn(app.presets, m), m).toBe(false);
  });

  it('an own method already on the object is the one put back', () => {
    const app = fakeApp(), d = app.device;
    const mine = function () { this.calls.push('mine'); };
    d.cleanBrush = mine;
    const cap = new EventCapture(app);
    cap.start();
    d.cleanBrush();
    cap.stop();
    expect(d.cleanBrush).toBe(mine);
    expect(d.calls).toEqual(['mine']);
    expect(cap.events.filter(e => e[1] === 'u')).toEqual([[expect.any(Number), 'u', 'clean']]);
  });
});

describe('EventTrack and mapView (the player)', () => {
  const events = [
    [0, 'v', 1, 0, 512, 300, 1024, 600],
    [100, 'u', 'tool', 1], [200, 'u', 'tap', 'layers'], [200, 'u', 'open', 'layers'],
    [300, 'p', 0, 1, 1, 5, 5, 0.5, 0, 0, 1],
    [400, 'u', 'color', 0x336699], [500, 'u', 'close', 'layers'], [600, 'v', 2, 0.5, 400, 300, 1024, 600],
    [5000, 'u', 'size', 1, 12],
  ];
  const start = { tool: 0, color: 0x112233, sizes: [10, 4], toolbar: true };

  it('the state at a time, moving forward and back; the caption names the last change while it is recent', () => {
    const tr = new EventTrack(events, start);
    expect([tr.hasView, tr.hasUI]).toEqual([true, true]);
    tr.advance(250);
    expect([tr.tool, tr.open.has('layers'), tr.view[0], tr.taps]).toEqual([1, true, 0, [[200, 'layers']]]);
    expect(tr.caption()).toEqual({ text: 'Layers' });
    tr.advance(700);
    expect([tr.color, tr.open.has('layers'), tr.view[2], tr.taps]).toEqual([0x336699, false, 2, []]);
    expect(tr.caption()).toEqual({ text: 'Colour #336699', color: '#336699' });         // a close names nothing
    tr.advance(4000);
    expect(tr.caption()).toBe(null);                                                     // no longer recent
    tr.advance(5100);
    expect([tr.sizes[1], tr.caption()]).toEqual([12, { text: 'Pencil size 12' }]);
    tr.advance(150);                                                                     // back: from the start
    expect([tr.tool, tr.color, tr.sizes[1], tr.open.size, tr.view[0]]).toEqual([1, 0x112233, 4, 0, 0]);
    expect(tr.caption()).toEqual({ text: 'Pencil' });
  });

  it('the presets as the popover showed them; a preset\'s values do not take its caption; back starts from the recorded ones', () => {
    const presetsAt = { 0: { selected: 'round', edits: { flat: { size: 20 } } }, 1: { selected: 'hb', edits: {} } };
    const tr = new EventTrack([
      [100, 'u', 'open', 'toolPopover', 0],
      [200, 'u', 'preset', 0, 'flat'], [200, 'u', 'size', 0, 20], [200, 'u', 'opacity', 0, 100], [200, 'u', 'pressureSize', 0, 50],
      [200, 'u', 'blending', 2.5], [200, 'u', 'clean'],
      [300, 'u', 'blending', 25], [360, 'u', 'autoClean', true],
      [400, 'u', 'presetReset', 0, 'flat'], [400, 'u', 'size', 0, 32], [400, 'u', 'blending', 2.5], [400, 'u', 'autoClean', false],
      [500, 'u', 'preset', 1, '2b'], [500, 'u', 'size', 1, 4],
      [600, 'u', 'pressureSize', 1, 25],
      [700, 'u', 'size', 0, 11],
      [800, 'u', 'presetsReset'], [800, 'u', 'size', 0, 24], [800, 'u', 'size', 1, 3],
    ], { ...start, sizes: [24, 3], presets: presetsAt });
    const state = () => [tr.presets.selected[0], tr.presets.selected[1], tr.presets.isModified(0, 'flat'), tr.presets.isModified(1, '2b'), tr.caption()];
    tr.advance(250);
    expect(state()).toEqual(['flat', 'hb', true, false, { text: 'Brush: Flat' }]);
    expect(tr.sizes[0]).toBe(20);
    const v = tr.presets.version;
    tr.advance(350);
    expect(state()).toEqual(['flat', 'hb', true, false, { text: 'Blending 25%' }]);
    expect([tr.presets.edits[0].flat, tr.presets.version > v]).toEqual([{ size: 20, blending: 25 }, true]);
    tr.advance(380);
    expect(state()).toEqual(['flat', 'hb', true, false, { text: 'Auto clean on' }]);
    expect(tr.presets.edits[0].flat).toEqual({ size: 20, blending: 25, autoClean: true });
    tr.advance(450);
    expect(state()).toEqual(['flat', 'hb', false, false, { text: 'Brush: Flat, reset' }]);
    tr.advance(550);
    expect(state()).toEqual(['flat', '2b', false, false, { text: 'Pencil: 2B' }]);
    tr.advance(650);
    expect(state()).toEqual(['flat', '2b', false, true, { text: 'Pencil pressure size ×1.25' }]);
    tr.advance(750);
    expect([tr.presets.values(0).size, tr.presets.isModified(0, 'flat'), tr.caption()]).toEqual([11, true, { text: 'Brush size 11' }]);
    tr.advance(850);
    expect(state()).toEqual(['round', 'hb', false, false, { text: 'Brushes and pencils reset' }]);
    expect(tr.presets.edits).toEqual({ 0: {}, 1: {} });
    tr.advance(150);                                                                     // back: the recorded start
    expect(state()).toEqual(['round', 'hb', true, false, { text: 'Size and opacity' }]);
    expect(tr.presets.edits[0]).toEqual({ flat: { size: 20 } });
  });

  it('grain and edge edits (presets phase 2): the presets as shown, a caption for each, quiet when a preset sets them', () => {
    const tr = new EventTrack([
      [100, 'u', 'preset', 1, 'side'], [100, 'u', 'size', 1, 24], [100, 'u', 'grain', 1, 100], [100, 'u', 'edge', 1, 50],
      [200, 'u', 'grain', 1, 75],
      [300, 'u', 'edge', 0, 25],
      [400, 'u', 'grain', 0, 0],
      [500, 'u', 'edge', 1, 0],
      [600, 'u', 'presetReset', 1, 'side'], [600, 'u', 'grain', 1, 100], [600, 'u', 'edge', 1, 50],
    ], start);
    tr.advance(150);
    expect([tr.presets.selected[1], tr.presets.isModified(1), tr.caption()]).toEqual(['side', false, { text: 'Pencil: Side' }]);
    tr.advance(250);
    expect([tr.presets.values(1).grain, tr.presets.isModified(1), tr.caption()]).toEqual([75, true, { text: 'Pencil grain 75%' }]);
    tr.advance(350);
    expect([tr.presets.values(0).edge, tr.presets.edits[0], tr.caption()]).toEqual([25, { round: { edge: 25 } }, { text: 'Brush edge 25% soft' }]);
    tr.advance(450);
    expect(tr.caption()).toEqual({ text: 'Brush grain off' });
    tr.advance(550);
    expect([tr.presets.edits[1], tr.caption()]).toEqual([{ side: { grain: 75, edge: 0 } }, { text: 'Pencil edge hard' }]);
    tr.advance(650);
    expect([tr.presets.isModified(1), tr.presets.values(1).grain, tr.caption()]).toEqual([false, 100, { text: 'Pencil: Side, reset' }]);
    tr.advance(220);                                                                     // back: from the recorded start
    expect([tr.presets.values(1).grain, tr.presets.isModified(1)]).toEqual([75, true]);
  });

  it('the panels: the popover\'s tool, the layer popup, slider and scroll, the last touch; back resets them', () => {
    const tr = new EventTrack([
      [100, 'u', 'open', 'toolPopover', 1], [200, 'u', 'popup', 'opacity', 2], [210, 'u', 'slide', 40],
      [220, 'u', 'layerScroll', 16], [230, 'u', 'touch', 'layers', 12, 34, 0], [240, 'u', 'touch', 'layers', 15, 34, 2],
      [300, 'u', 'popup', null], [400, 'S', { tool: 0 }, true],
    ], start);
    tr.advance(235);
    expect([tr.popover, tr.popup, tr.slide, tr.layerScroll, tr.touch]).toEqual([1, ['opacity', 2], 40, 16, { panel: 'layers', x: 12, y: 34, down: true, t: 230 }]);
    expect(tr.caption()).toEqual({ text: 'Layer 3 opacity' });                          // touches, slides, scrolls name nothing
    tr.advance(350);
    expect([tr.popup, tr.touch.down, tr.caption()]).toEqual([null, false, { text: 'Layer 3 opacity' }]);
    tr.advance(450);                                                                     // a new sitting: none open
    expect([tr.popover, tr.popup, tr.slide, tr.layerScroll, tr.touch]).toEqual([null, null, null, null, null]);
    tr.advance(150);
    expect([tr.popover, tr.slide, tr.touch]).toEqual([1, null, null]);
  });

  it('the size panel\'s scroll, unknown until recorded; a new sitting forgets it', () => {
    const tr = new EventTrack([
      [100, 'u', 'open', 'toolPopover', 0], [100, 'u', 'popoverScroll', 0], [200, 'u', 'popoverScroll', 96],
      [300, 'u', 'touch', 'toolPopover', 50, 400, 0], [400, 'S', { tool: 0 }, true],
    ], start);
    expect(tr.popoverScroll).toBe(null);
    tr.advance(150);
    expect(tr.popoverScroll).toBe(0);
    const opened = tr.caption();
    tr.advance(350);
    expect([tr.popoverScroll, tr.caption()]).toEqual([96, opened]);                   // a scroll names nothing
    tr.advance(450);
    expect(tr.popoverScroll).toBe(null);
  });

  it('mapView: the same window gives the recorded view; another fits the same part of the painting', () => {
    const v = [0, 'v', 2, 0.3, 400, 250, 1000, 600];
    const W = 800, H = 500;
    expect(mapView(v, 1000, 600, W, H)).toEqual({ tx: 0, ty: 0, s: 2, r: 0.3 });
    const half = mapView(v, 500, 300, W, H);
    expect(half).toEqual({ tx: 200 - 400, ty: 125 - 250, s: 1, r: 0.3 });
    // a taller window: the recorded width fills it, centred vertically
    const tall = mapView(v, 500, 600, W, H);
    expect(tall.s).toBe(1);
    expect([tall.tx + W / 2, tall.ty + H / 2]).toEqual([200, 300 + (250 - 300) / 2]);
  });
});
