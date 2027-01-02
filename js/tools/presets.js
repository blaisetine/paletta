// @ts-check
/* Copyright 2012, Blaise Tine. */

// Brush and pencil presets: each is a set of values for the brush engine (size, opacity, blending, how
// much pen pressure widens the line, how much of the paper's tooth it catches, how soft its edge is, and
// for a brush whether each stroke starts clean), its
// tip (a flat, a filbert, the side of a lead; round when it has none) and, for a pencil, its graphite grey.
// The tip and the grey are what the preset is: they are not values to edit.
// The painter picks one per tool; editing a value edits the preset picked, which remembers it until
// its Reset. Only the edits are kept, so a preset never edited follows its defaults.
//
// Presets is the model; with a device it also drives it: picking a preset sets the tool's values
// through the device's setters, and those setters report every later change back (edited()), whoever
// calls them (the popover, a drag on the tool button, a key, a recording's replay). Without a device it
// is what a recording's player keeps to show the popover as the painter saw it.

import { PaintTool } from './paintTools.js';
import { Globals } from '../settings.js';
import { Tip } from '../rendering/brushMask.js';

/** @typedef {{size: number, opacity: number, blending?: number, pressureSize: number, grain: number, edge: number, autoClean?: boolean}} PresetValues */
/** @typedef {{id: string, name: string, label: string, grey?: number, tip?: number, values: PresetValues}} Preset */
/** @typedef {Record<string, {selected: string, edits: Record<string, Partial<PresetValues>>}>} PresetsJSON */

// blending: 0 to 100, how quickly the brush takes on the colours it crosses, in its own widths (each 10
// halves the distance; rendering/blending.js), set so that each brush at its own size blends as before.
// In percent: pressureSize, how much full pen pressure widens the line; grain, how much of the tone goes onto the paper's tooth
// (rendering/grain.js); edge, how much of the radius fades out (0: the hard disc). autoClean: the brush
// still picks up paint along a stroke, and is clean again when the stroke ends (off: it stays soiled).
/** @type {Record<number, Preset[]>} */
const PRESETS = {
    [PaintTool.BRUSH]: [
        { id: 'round',   name: 'Round',     label: 'Round',   values: { size: Globals.DEFAULT_BRUSH_SIZE, opacity: 100, blending: 48, pressureSize: 100, grain: 0, edge: 0, autoClean: false } },
        { id: 'flat',    name: 'Flat',      label: 'Flat',    tip: Tip.FLAT, values: { size: 32, opacity: 100, blending: 52.5, pressureSize: 50, grain: 0, edge: 0, autoClean: false } },
        { id: 'filbert', name: 'Filbert',   label: 'Filbert', tip: Tip.FILBERT, values: { size: 28, opacity: 100, blending: 50.5, pressureSize: 50, grain: 0, edge: 25, autoClean: false } },
        { id: 'blender', name: 'Blender',   label: 'Blender', values: { size: 40, opacity: 35,  blending: 90.5, pressureSize: 0,  grain: 0, edge: 25, autoClean: false } },
        { id: 'detail',  name: 'Detail',    label: 'Detail',  values: { size: 3,  opacity: 100, blending: 0,   pressureSize: 50, grain: 0, edge: 0, autoClean: false } },
        // dry: the paint catches only the tooth; opacity is how much of it a light touch fills, pressure fills more
        { id: 'dry',     name: 'Dry brush', label: 'Dry',     values: { size: 32, opacity: 50,  blending: 52.5, pressureSize: 50, grain: 100, edge: 0, autoClean: false } },
    ],
    // graphite: the harder the lead, the lighter its grey, so overlapping strokes never get darker than it;
    // softer leads lie more on the paper's tooth, and fill more of it at the same pressure (higher opacity)
    [PaintTool.PENCIL]: [
        { id: '2h',   name: '2H',   label: '2H',   grey: 0x76787e, values: { size: 2,  opacity: 60, pressureSize: 25,  grain: 25,  edge: 0 } },
        { id: 'hb',   name: 'HB',   label: 'HB',   grey: Globals.DEFAULT_PENCIL_COLOR, values: { size: Globals.DEFAULT_PENCIL_SIZE, opacity: 70, pressureSize: 50, grain: 50, edge: 0 } },
        { id: '2b',   name: '2B',   label: '2B',   grey: 0x36373b, values: { size: 4,  opacity: 80, pressureSize: 75,  grain: 75,  edge: 0 } },
        { id: '6b',   name: '6B',   label: '6B',   grey: 0x1e1e22, values: { size: 6,  opacity: 85, pressureSize: 100, grain: 100, edge: 0 } },
        { id: 'side', name: 'Side', label: 'Side', grey: 0x46474c, tip: Tip.SIDE, values: { size: 24, opacity: 25, pressureSize: 50,  grain: 100, edge: 50 } },
    ],
};

/** @type {Record<number, string>} */
const DEFAULT_PRESET = { [PaintTool.BRUSH]: 'round', [PaintTool.PENCIL]: 'hb' };
const PRESET_TOOLS = [PaintTool.BRUSH, PaintTool.PENCIL];
const KIND_NAMES = { [PaintTool.BRUSH]: 'Brushes', [PaintTool.PENCIL]: 'Pencils' };

const inRange = (/** @type {any} */ v, /** @type {number} */ lo, /** @type {number} */ hi) =>
    typeof v === 'number' && Number.isFinite(v) && v >= lo && v <= hi;
const percent = (/** @type {any} */ v) => Number.isInteger(v) && v >= 0 && v <= 100;    // whole: they travel in stroke events

/** @type {Record<string, (v: any) => boolean>} */
const VALID_VALUE = {
    size: (v) => inRange(v, 1, Globals.MAX_BRUSH_SIZE),
    opacity: (v) => inRange(v, 0, 100),
    blending: (v) => inRange(v, 0, 100),
    pressureSize: (v) => inRange(v, 0, 100),
    grain: percent,
    edge: percent,
    autoClean: (v) => typeof v === 'boolean',
};

const isObject = (/** @type {any} */ v) => v !== null && typeof v === 'object' && !Array.isArray(v);

/** Whether `tool` has presets. @param {number} tool */
function hasPresets(tool) {
    return PRESET_TOOLS.indexOf(tool) >= 0;
}

/** @param {number} tool @returns {Preset[]} */
function presetsOf(tool) {
    return PRESETS[tool] || [];
}

/** @param {number} tool @param {string} id @returns {Preset | null} */
function findPreset(tool, id) {
    return presetsOf(tool).find((p) => p.id === id) || null;
}

/** The values a preset's tool takes as Paletta starts (its default preset's). @param {number} tool */
function defaultValues(tool) {
    const p = /** @type {Preset} */ (findPreset(tool, DEFAULT_PRESET[tool]));
    return { ...p.values };
}

/** The keys a tool's presets have. @param {number} tool */
function presetKeys(tool) {
    const p = presetsOf(tool)[0];
    return p ? Object.keys(p.values) : [];
}

/**
 * Whether `v` is a remembered presets state (toJSON's shape): every preset tool, a known preset picked,
 * edits only of known presets and keys, each value in range. Anything else is refused whole.
 * @param {any} v
 */
function validPresets(v) {
    if (!isObject(v)) return false;
    const tools = PRESET_TOOLS.map(String);
    if (Object.keys(v).length !== tools.length) return false;
    return tools.every((t) => {
        const s = v[t], tool = Number(t), keys = presetKeys(tool);
        if (!isObject(s) || Object.keys(s).length !== 2 || typeof s.selected !== 'string' || !findPreset(tool, s.selected) || !isObject(s.edits)) {
            return false;
        }
        return Object.keys(s.edits).every((id) => findPreset(tool, id) && isObject(s.edits[id]) &&
            Object.keys(s.edits[id]).every((k) => keys.indexOf(k) >= 0 && VALID_VALUE[k](s.edits[id][k])));
    });
}

class Presets {
    /**
     * @param {{device?: any, save?: (json: PresetsJSON) => void, onChange?: () => void}} [options]
     *        device: the device it drives; save: remembers the state after each change; onChange: after each change
     */
    constructor({ device = null, save = null, onChange = null } = {}) {
        this.device = device;
        this.save = save;
        this.onChange = onChange;
        /** @type {Record<number, string>} */
        this.selected = {};
        /** @type {Record<number, Record<string, Partial<PresetValues>>>} */
        this.edits = {};
        this.version = 0;           // counts changes (a player redraws the popover when it moves)
        this.applying = false;      // the device's setters report the values it sets itself: not edits
        this.__clear();
    }

    __clear() {
        for (const tool of PRESET_TOOLS) {
            this.selected[tool] = DEFAULT_PRESET[tool];
            this.edits[tool] = {};
        }
    }

    /** The preset picked for `tool`, or the one `id` names. @param {number} tool @param {string} [id] */
    preset(tool, id = this.selected[tool]) {
        return findPreset(tool, id);
    }

    /** A preset's values: its defaults with its edits. @param {number} tool @param {string} [id] @returns {PresetValues} */
    values(tool, id = this.selected[tool]) {
        const p = findPreset(tool, id);
        return p ? { ...p.values, ...(this.edits[tool][id] || {}) } : null;
    }

    /** @param {number} tool @param {string} [id] */
    isModified(tool, id = this.selected[tool]) {
        const e = hasPresets(tool) && this.edits[tool][id];
        return !!e && Object.keys(e).length > 0;
    }

    /** Picks preset `id` for `tool`; switching to another brush cleans it. @param {number} tool @param {string} id */
    select(tool, id) {
        if (!hasPresets(tool) || !findPreset(tool, id)) return false;
        const changed = this.selected[tool] !== id;
        this.selected[tool] = id;
        this.__apply(tool);
        if (changed && tool === PaintTool.BRUSH && this.device) this.device.cleanBrush();
        this.__changed();
        return true;
    }

    /**
     * The picked preset's `key` is now `value`: an edit, or none when it is the default again. A value out
     * of range is not kept. @param {number} tool @param {string} key @param {number | boolean} value
     */
    setValue(tool, key, value) {
        if (!hasPresets(tool) || presetKeys(tool).indexOf(key) < 0 || !VALID_VALUE[key](value)) return false;
        const id = this.selected[tool], def = /** @type {Preset} */ (findPreset(tool, id)).values;
        const edits = this.edits[tool], e = { ...(edits[id] || {}) };
        if (value === def[key]) {
            if (!(key in e)) return false;
            delete e[key];
        } else {
            if (e[key] === value) return false;
            e[key] = value;
        }
        if (Object.keys(e).length) edits[id] = e;
        else delete edits[id];
        this.__changed();
        return true;
    }

    /** The device reports a value it was given (see Device.setBrushSize…). @param {number} tool @param {string} key @param {number | boolean} value */
    edited(tool, key, value) {
        if (!this.applying) this.setValue(tool, key, value);
    }

    /** Back to the preset's defaults (the picked one's by default). @param {number} tool @param {string} [id] */
    reset(tool, id = this.selected[tool]) {
        if (!hasPresets(tool) || !findPreset(tool, id)) return false;
        delete this.edits[tool][id];
        if (id === this.selected[tool]) this.__apply(tool);
        this.__changed();
        return true;
    }

    /** Every preset back to its defaults, and each tool's default preset picked (Reset settings). */
    resetAll() {
        const brush = this.selected[PaintTool.BRUSH];
        this.__clear();
        for (const tool of PRESET_TOOLS) this.__apply(tool);
        if (brush !== this.selected[PaintTool.BRUSH] && this.device) this.device.cleanBrush();
        this.__changed();
    }

    /** @returns {PresetsJSON} */
    toJSON() {
        /** @type {PresetsJSON} */
        const out = {};
        for (const tool of PRESET_TOOLS) {
            /** @type {Record<string, Partial<PresetValues>>} */
            const edits = {};
            for (const id of Object.keys(this.edits[tool])) edits[id] = { ...this.edits[tool][id] };
            out[tool] = { selected: this.selected[tool], edits };
        }
        return out;
    }

    /**
     * Takes a remembered state (toJSON's), or the defaults when it is missing or malformed, and applies it.
     * Nothing is saved: it is what was remembered. @param {any} json
     */
    load(json) {
        this.__clear();
        if (validPresets(json)) {
            for (const tool of PRESET_TOOLS) {
                const s = json[tool];
                this.selected[tool] = s.selected;
                for (const id of Object.keys(s.edits)) {
                    const def = /** @type {Preset} */ (findPreset(tool, id)).values;
                    /** @type {Record<string, number | boolean>} */
                    const e = {};
                    for (const k of Object.keys(s.edits[id])) if (s.edits[id][k] !== def[k]) e[k] = s.edits[id][k];
                    if (Object.keys(e).length) this.edits[tool][id] = e;
                }
            }
        }
        for (const tool of PRESET_TOOLS) this.__apply(tool);
        this.version++;
        if (this.onChange) this.onChange();
    }

    // The device takes the picked preset's values (its setters report them: they are not edits).
    /** @param {number} tool */
    __apply(tool) {
        const d = this.device;
        if (!d) return;
        const v = this.values(tool), p = /** @type {Preset} */ (this.preset(tool));
        this.applying = true;
        try {
            d.setBrushSize(tool, v.size);
            d.setBrushOpacity(v.opacity, tool);
            d.setPressureSize(tool, v.pressureSize);
            d.setGrain(tool, v.grain);
            d.setEdge(tool, v.edge);
            d.setTip(tool, p.tip || Tip.ROUND);
            if (v.blending !== undefined) d.setBlending(v.blending);
            if (v.autoClean !== undefined) d.setAutoClean(v.autoClean);
            if (p.grey !== undefined) d.setPencilColor(p.grey);
        } finally {
            this.applying = false;
        }
    }

    __changed() {
        this.version++;
        if (this.save) this.save(this.toJSON());
        if (this.onChange) this.onChange();
    }
}

export { Presets, PRESETS, PRESET_TOOLS, DEFAULT_PRESET, KIND_NAMES,
         hasPresets, presetsOf, findPreset, defaultValues, presetKeys, validPresets };
