// Brush and pencil presets (tools/presets.js): the factory values, edits and their reset, the
// remembered state's validation, and the device they drive (a real one: its setters report edits back).
import { describe, it, expect, afterEach } from 'vitest';
import { PaintTool } from '../js/tools/paintTools.js';
import { Presets, PRESETS, validPresets, defaultValues } from '../js/tools/presets.js';
import { Preferences } from '../js/preferences.js';
import { makeDevice, stroke } from './helpers.js';
import { applyStartState, applyUI } from '../js/recording/inputReplay.js';

const BRUSH = PaintTool.BRUSH, PENCIL = PaintTool.PENCIL;

// A real device driven by a Presets, hooked up as the app does (Device setters call app.presets.edited).
function driven() {
  const made = makeDevice(1, 64, 64);
  const saved = [];
  const presets = new Presets({ device: made.device, save: (json) => saved.push(json) });
  globalThis.app.presets = presets;
  presets.load(undefined);
  return { ...made, presets, saved };
}

afterEach(() => { if (globalThis.app) delete globalThis.app.presets; });

describe('the presets', () => {
  it('are the agreed ones, in order, with Round and HB picked first', () => {
    expect(PRESETS[BRUSH].map((p) => p.name)).toEqual(['Round', 'Flat', 'Filbert', 'Blender', 'Detail', 'Dry brush']);
    expect(PRESETS[PENCIL].map((p) => p.name)).toEqual(['2H', 'HB', '2B', '6B', 'Side']);
    const p = new Presets();
    expect([p.selected[BRUSH], p.selected[PENCIL]]).toEqual(['round', 'hb']);
    // Round is the brush as it always was: 24 px, 100 %, Blending Low, full pressure doubles the size, no grain, a hard edge
    expect(p.values(BRUSH)).toEqual({ size: 24, opacity: 100, blending: 2.5, pressureSize: 100, grain: 0, edge: 0, autoClean: false });
    expect(defaultValues(PENCIL)).toEqual(p.values(PENCIL));
  });

  it('every brush keeps its paint between strokes (Auto clean off); a pencil picks up none to clean', () => {
    expect(PRESETS[BRUSH].map((p) => p.values.autoClean)).toEqual(PRESETS[BRUSH].map(() => false));
    expect(PRESETS[PENCIL].every((p) => !('autoClean' in p.values))).toBe(true);
  });

  it('pencils are graphite greys, lighter for harder leads; no brush has a grey', () => {
    const lum = (c) => ((c >> 16) & 255) + ((c >> 8) & 255) + (c & 255);
    const greys = PRESETS[PENCIL].slice(0, 4).map((p) => p.grey);
    for (const g of greys) {
      const r = (g >> 16) & 255, b = g & 255;
      expect(Math.abs(r - b)).toBeLessThanOrEqual(8);                    // neutral, slightly cool
    }
    expect(greys.map(lum)).toEqual(greys.map(lum).slice().sort((a, b) => b - a));   // 2H lightest … 6B darkest
    expect(PRESETS[BRUSH].every((p) => p.grey === undefined)).toBe(true);
  });

  it('an edit applies to the preset picked; a value back at its default is no edit; another preset keeps its own', () => {
    const p = new Presets();
    p.select(BRUSH, 'flat');
    expect(p.setValue(BRUSH, 'size', 20)).toBe(true);
    expect(p.setValue(BRUSH, 'blending', 25)).toBe(true);
    expect(p.values(BRUSH)).toEqual({ size: 20, opacity: 100, blending: 25, pressureSize: 50, grain: 0, edge: 0, autoClean: false });
    expect([p.isModified(BRUSH, 'flat'), p.isModified(BRUSH, 'round')]).toEqual([true, false]);
    p.select(BRUSH, 'round');
    expect(p.values(BRUSH).size).toBe(24);
    p.select(BRUSH, 'flat');
    expect(p.values(BRUSH).size).toBe(20);                               // remembered
    p.setValue(BRUSH, 'size', 32);                                       // Flat's default again
    expect(p.edits[BRUSH].flat).toEqual({ blending: 25 });
    p.setValue(BRUSH, 'blending', 2.5);
    expect(p.isModified(BRUSH, 'flat')).toBe(false);
    expect(p.edits[BRUSH]).toEqual({});
  });

  it('refuses unknown presets, keys a tool does not have, and values out of range', () => {
    const p = new Presets(), v = p.version;
    expect(p.select(BRUSH, 'glaze')).toBe(false);
    expect(p.select(PaintTool.ERASER, 'round')).toBe(false);
    expect(p.setValue(PENCIL, 'blending', 10)).toBe(false);             // a pencil picks up no paint
    expect(p.setValue(PENCIL, 'autoClean', true)).toBe(false);
    expect(p.setValue(BRUSH, 'autoClean', 1)).toBe(false);              // on or off, not a number
    expect(p.setValue(BRUSH, 'size', 0)).toBe(false);
    expect(p.setValue(BRUSH, 'size', 65)).toBe(false);
    expect(p.setValue(BRUSH, 'opacity', 101)).toBe(false);
    expect(p.setValue(BRUSH, 'pressureSize', NaN)).toBe(false);
    expect(p.setValue(PaintTool.KNIFE, 'size', 10)).toBe(false);
    expect([p.selected[BRUSH], p.edits[BRUSH], p.edits[PENCIL], p.version]).toEqual(['round', {}, {}, v]);
  });

  it('Reset returns one preset to its defaults (the picked one by default); resetAll every preset and the first picks', () => {
    const p = new Presets();
    p.select(PENCIL, '2b'); p.setValue(PENCIL, 'opacity', 40);
    p.select(PENCIL, '6b'); p.setValue(PENCIL, 'size', 9);
    p.select(BRUSH, 'detail'); p.setValue(BRUSH, 'size', 2);
    p.reset(PENCIL);
    expect([p.isModified(PENCIL, '6b'), p.isModified(PENCIL, '2b')]).toEqual([false, true]);
    p.reset(PENCIL, '2b');
    expect(p.edits[PENCIL]).toEqual({});
    p.resetAll();
    expect(p.toJSON()).toEqual({ [BRUSH]: { selected: 'round', edits: {} }, [PENCIL]: { selected: 'hb', edits: {} } });
  });
});

describe('the remembered presets (tool.presets)', () => {
  const good = () => ({ [BRUSH]: { selected: 'flat', edits: { flat: { size: 20, blending: 25, autoClean: true }, dry: { opacity: 40 } } },
                         [PENCIL]: { selected: '6b', edits: { hb: { pressureSize: 0 } } } });

  it('round-trip through toJSON and load, and are what is saved after each change', () => {
    const p = new Presets();
    p.load(good());
    expect(p.toJSON()).toEqual(good());
    expect(p.values(BRUSH)).toEqual({ size: 20, opacity: 100, blending: 25, pressureSize: 50, grain: 0, edge: 0, autoClean: true });
    const saved = [];
    const q = new Presets({ save: (j) => saved.push(j) });
    q.load(good());
    expect(saved).toEqual([]);                                           // loading is not a change to save
    q.select(PENCIL, 'side');
    expect(saved.at(-1)).toEqual({ ...good(), [PENCIL]: { selected: 'side', edits: { hb: { pressureSize: 0 } } } });
  });

  it('anything malformed is refused whole: the defaults come back', () => {
    const bad = [
      null, 'round', [], {}, { [BRUSH]: good()[BRUSH] },                                       // a tool missing
      { ...good(), 5: { selected: 'x', edits: {} } },                                          // a tool too many
      { ...good(), [BRUSH]: { selected: 'glaze', edits: {} } },                                // no such preset
      { ...good(), [BRUSH]: { selected: 'round' } },                                           // no edits
      { ...good(), [BRUSH]: { selected: 'round', edits: {}, extra: 1 } },
      { ...good(), [BRUSH]: { selected: 'round', edits: { glaze: { size: 3 } } } },
      { ...good(), [BRUSH]: { selected: 'round', edits: { round: { bristles: 3 } } } },        // no such value
      { ...good(), [BRUSH]: { selected: 'round', edits: { round: { grain: 2.5 } } } },         // grain and edge are whole percents
      { ...good(), [PENCIL]: { selected: 'hb', edits: { hb: { edge: 101 } } } },
      { ...good(), [PENCIL]: { selected: 'hb', edits: { hb: { grain: -25 } } } },
      { ...good(), [PENCIL]: { selected: 'hb', edits: { hb: { blending: 10 } } } },            // not a pencil's
      { ...good(), [PENCIL]: { selected: 'hb', edits: { hb: { autoClean: true } } } },
      { ...good(), [BRUSH]: { selected: 'round', edits: { round: { autoClean: 1 } } } },       // on or off
      { ...good(), [BRUSH]: { selected: 'round', edits: { round: { autoClean: 'true' } } } },
      { ...good(), [BRUSH]: { selected: 'round', edits: { round: { size: 0 } } } },
      { ...good(), [BRUSH]: { selected: 'round', edits: { round: { size: '20' } } } },
      { ...good(), [BRUSH]: { selected: 'round', edits: { round: { opacity: 140 } } } },
      { ...good(), [BRUSH]: { selected: 'round', edits: { round: { pressureSize: -1 } } } },
      { ...good(), [BRUSH]: { selected: 'round', edits: { round: null } } },
      { ...good(), [BRUSH]: { selected: 'round', edits: [] } },
    ];
    expect(validPresets(good())).toBe(true);
    for (const v of bad) {
      expect(validPresets(v), JSON.stringify(v)).toBe(false);
      const p = new Presets();
      p.load(v);
      expect(p.toJSON()).toEqual(new Presets().toJSON());
    }
  });

  it('the preferences keep only a valid value', async () => {
    const store = new Map();
    const prefs = new Preferences({ available: true, getSetting: async (k) => store.get(k), setSetting: async (k, v) => { store.set(k, v); } });
    store.set('tool.presets', { ...good(), [BRUSH]: { selected: 'glaze', edits: {} } });
    expect((await prefs.restore())['tool.presets']).toBeUndefined();
    store.set('tool.presets', good());
    expect((await prefs.restore())['tool.presets']).toEqual(good());
  });
});

describe('presets driving the device', () => {
  it('picking a preset sets the tool\'s size, opacity, pressure size, blending and pencil grey, and edits nothing', () => {
    const { device, presets } = driven();
    presets.select(BRUSH, 'blender');
    expect([device.getBrushSize(BRUSH), device.getBrushOpacity(BRUSH), device.getPressureSize(BRUSH), device.loading])
      .toEqual([40, 35, 0, Math.round(25 * 0x10000 / 100)]);
    presets.select(PENCIL, '2h');
    expect([device.getBrushSize(PENCIL), device.getBrushOpacity(PENCIL), device.getPressureSize(PENCIL), device.getPencilColor()])
      .toEqual([2, 60, 25, 0x76787e]);
    expect([presets.isModified(BRUSH), presets.isModified(PENCIL)]).toEqual([false, false]);
  });

  it('a value set on the device (popover, drag, key, replay) is an edit of the preset picked', () => {
    const { device, presets, saved } = driven();
    presets.select(BRUSH, 'flat');
    device.setBrushSize(BRUSH, 12);
    device.setBrushOpacity(80, BRUSH);
    device.setBlending(10);
    device.setPressureSize(BRUSH, 75);
    device.setBrushSize(PaintTool.ERASER, 9);                           // no presets: no edit
    expect(presets.edits[BRUSH]).toEqual({ flat: { size: 12, opacity: 80, blending: 10, pressureSize: 75 } });
    expect(saved.at(-1)[BRUSH].edits.flat).toEqual({ size: 12, opacity: 80, blending: 10, pressureSize: 75 });
    presets.reset(BRUSH);
    expect([device.getBrushSize(BRUSH), device.getBrushOpacity(BRUSH), device.getPressureSize(BRUSH), device.loading])
      .toEqual([32, 100, 50, Math.round(2.5 * 0x10000 / 100)]);
    expect(presets.isModified(BRUSH)).toBe(false);
  });

  it('Auto clean set on the device is an edit of the brush picked; picking a brush sets its own', () => {
    const { device, presets, saved } = driven();
    presets.select(BRUSH, 'flat');
    expect(device.autoClean).toBe(false);
    device.setAutoClean(true);
    expect([presets.edits[BRUSH], saved.at(-1)[BRUSH].edits.flat]).toEqual([{ flat: { autoClean: true } }, { autoClean: true }]);
    presets.select(BRUSH, 'round');
    expect(device.autoClean).toBe(false);
    presets.select(BRUSH, 'flat');
    expect(device.autoClean).toBe(true);
    presets.reset(BRUSH);
    expect([device.autoClean, presets.isModified(BRUSH)]).toEqual([false, false]);
  });

  it('switching brush cleans it; picking the same one again, or a pencil, does not', () => {
    const { device, presets } = driven();
    device.resetBrushColor = false;
    presets.select(BRUSH, 'round');
    presets.select(PENCIL, '6b');
    expect(device.resetBrushColor).toBe(false);
    presets.select(BRUSH, 'dry');
    expect(device.resetBrushColor).toBe(true);
  });

  it('a pencil paints its grey, at its preset\'s pressure size, whatever the brush colour', () => {
    const { device, presets, layer } = driven();
    device.setBrushColor(0x00ff00);
    presets.select(PENCIL, '6b');
    device.setBrushOpacity(100, PENCIL);
    stroke(device, PENCIL, 6, [[10, 20], [50, 20]], () => 0);
    expect(layer.colorBuffer[30 + 20 * 64]).toBe(0xff221e1e);            // ABGR of 0x1e1e22
    device.strokePen = true;
    const full = device.__pressure(1);
    expect(device.calcBrushSize(full)).toBe(12);                         // 6B: full pressure doubles
    presets.select(PENCIL, '2h');
    device.setBrushSize(PENCIL, 8);
    expect(device.calcBrushSize(full)).toBe(10);                         // 2H: +25 %
  });
});

describe('replaying a recording\'s input (inputReplay.js)', () => {
  it('starts from the recorded presets, not this browser\'s remembered ones; the defaults when the start has none', () => {
    const { device, presets } = driven();
    const app = globalThis.app;
    app.toolbar = {};
    presets.select(BRUSH, 'detail'); device.setBrushSize(BRUSH, 2);          // remembered here
    const recorded = { [BRUSH]: { selected: 'flat', edits: { flat: { blending: 25 } } }, [PENCIL]: { selected: '2b', edits: {} } };
    applyStartState(app, { sizes: [32, 4], opacities: [100, 80], presets: recorded });
    expect(presets.toJSON()).toEqual(recorded);
    expect([device.getBrushSize(BRUSH), device.loading, device.getPencilColor()]).toEqual([32, Math.round(25 * 0x10000 / 100), 0x36373b]);
    applyStartState(app, { sizes: [24, 3], opacities: [100, 70] });
    expect(presets.toJSON()).toEqual(new Presets().toJSON());
  });

  it('sets the recorded preset choices, resets, pressure sizes and auto clean again', () => {
    const { device, presets } = driven();
    const app = globalThis.app;
    applyUI(app, [0, 'u', 'preset', BRUSH, 'blender']);
    applyUI(app, [0, 'u', 'pressureSize', BRUSH, 75]);
    expect([presets.selected[BRUSH], presets.edits[BRUSH], device.getBrushSize(BRUSH)]).toEqual(['blender', { blender: { pressureSize: 75 } }, 40]);
    applyUI(app, [0, 'u', 'autoClean', true]);
    expect([device.autoClean, presets.edits[BRUSH].blender.autoClean]).toEqual([true, true]);
    applyUI(app, [0, 'u', 'presetReset', BRUSH, 'blender']);
    expect(device.autoClean).toBe(false);
    expect([presets.isModified(BRUSH, 'blender'), device.getPressureSize(BRUSH)]).toEqual([false, 0]);
    applyUI(app, [0, 'u', 'preset', PENCIL, 'side']);
    applyUI(app, [0, 'u', 'presetsReset']);
    expect([presets.selected[BRUSH], presets.selected[PENCIL], device.getBrushSize(PENCIL)]).toEqual(['round', 'hb', 3]);
  });
});

describe('grain and soft edge (phase 2)', () => {
  it('are the agreed values: the Dry brush and every pencil catch the grain, Filbert, Blender and Side have soft edges, the rest none', () => {
    const tex = (tool) => Object.fromEntries(PRESETS[tool].map((p) => [p.id, [p.values.grain, p.values.edge]]));
    expect(tex(BRUSH)).toEqual({ round: [0, 0], flat: [0, 0], filbert: [0, 25], blender: [0, 25], detail: [0, 0], dry: [100, 0] });
    expect(tex(PENCIL)).toEqual({ '2h': [25, 0], hb: [50, 0], '2b': [75, 0], '6b': [100, 0], side: [100, 50] });
    // a light touch leaves the Dry brush's tooth half empty (its opacity is how much a light touch fills)
    expect(PRESETS[BRUSH].find((p) => p.id === 'dry').values.opacity).toBe(50);
  });

  it('picking a preset sets the device\'s grain and edge; editing them is an edit, kept, remembered and reset like the others', () => {
    const { device, presets, saved } = driven();
    expect([device.getGrain(PENCIL), device.getEdge(PENCIL), device.getGrain(BRUSH), device.getEdge(BRUSH)]).toEqual([50, 0, 0, 0]);  // HB, Round
    presets.select(BRUSH, 'dry');
    presets.select(PENCIL, 'side');
    expect([device.getGrain(BRUSH), device.getEdge(BRUSH), device.getGrain(PENCIL), device.getEdge(PENCIL)]).toEqual([100, 0, 100, 50]);
    expect([presets.isModified(BRUSH), presets.isModified(PENCIL)]).toEqual([false, false]);
    device.setEdge(BRUSH, 25);
    device.setGrain(PENCIL, 75);
    expect(presets.edits).toEqual({ [BRUSH]: { dry: { edge: 25 } }, [PENCIL]: { side: { grain: 75 } } });
    expect(saved.at(-1)).toEqual({ [BRUSH]: { selected: 'dry', edits: { dry: { edge: 25 } } }, [PENCIL]: { selected: 'side', edits: { side: { grain: 75 } } } });
    presets.select(PENCIL, 'hb');
    expect(device.getGrain(PENCIL)).toBe(50);
    presets.select(PENCIL, 'side');
    expect([device.getGrain(PENCIL), device.getEdge(PENCIL)]).toEqual([75, 50]);         // remembered
    const q = new Presets();
    q.load(saved.at(-1));
    expect(q.values(PENCIL)).toMatchObject({ grain: 75, edge: 50 });
    presets.reset(PENCIL);
    expect([device.getGrain(PENCIL), device.getEdge(PENCIL), presets.isModified(PENCIL)]).toEqual([100, 50, false]);
    presets.resetAll();
    expect([device.getGrain(BRUSH), device.getEdge(BRUSH), device.getGrain(PENCIL), device.getEdge(PENCIL)]).toEqual([0, 0, 50, 0]);
    expect(presets.toJSON()).toEqual(new Presets().toJSON());
  });

  it('a tool with neither paints with its plain rasterizer; either one switches to the textured one, and back at 0', () => {
    const { device } = driven();
    device.setPaintTool(BRUSH);
    expect([device.__draw, device.texture]).toEqual([device.__drawBrush, null]);
    device.setGrain(BRUSH, 25);
    expect(device.__draw).toBe(device.__drawBrushTextured);
    device.setGrain(BRUSH, 0);
    device.setEdge(BRUSH, 50);
    expect(device.__draw).toBe(device.__drawBrushTextured);
    device.setEdge(BRUSH, 0);
    expect([device.__draw, device.texture]).toEqual([device.__drawBrush, null]);
    device.setPaintTool(PENCIL);                                         // HB: grain
    expect(device.__draw).toBe(device.__drawGraphite);
    device.setGrain(PENCIL, 0);
    expect([device.__draw, device.texture]).toEqual([device.__drawPencil, null]);
    device.setGrain(BRUSH, 100);                                         // another tool's: the pencil stays plain
    expect(device.__draw).toBe(device.__drawPencil);
    device.setPaintTool(PaintTool.ERASER);
    expect([device.__draw, device.texture]).toEqual([device.__erase, null]);
  });

  it('input replay sets the recorded grain and edge edits again', () => {
    const { device, presets } = driven();
    applyUI(globalThis.app, [0, 'u', 'preset', PENCIL, '2b']);
    applyUI(globalThis.app, [0, 'u', 'grain', PENCIL, 25]);
    applyUI(globalThis.app, [0, 'u', 'edge', PENCIL, 75]);
    expect([device.getGrain(PENCIL), device.getEdge(PENCIL), presets.edits[PENCIL]]).toEqual([25, 75, { '2b': { grain: 25, edge: 75 } }]);
  });
});
