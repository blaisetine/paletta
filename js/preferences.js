// @ts-check
/* Copyright 2014, Blaise Tine. */

// Remembered settings: tool sizes, brush opacity and colour, swatches, the toolbar order, and the
// reference panel's image, size and view. Kept in the storage's `settings` store; each key is written at most every
// 500 ms. Nothing is written before restore() has run, so the defaults applied while the app starts
// never overwrite what was remembered.

import { Globals } from './settings.js';

const DEBOUNCE_MS = 500;

/** @typedef {{getSetting: (key: string) => Promise<any>, setSetting: (key: string, value: any) => Promise<void>, available: boolean}} SettingsStore */

const isInt = (/** @type {any} */ v, /** @type {number} */ lo, /** @type {number} */ hi) => Number.isInteger(v) && v >= lo && v <= hi;
const isNum = (/** @type {any} */ v) => typeof v === 'number' && Number.isFinite(v);
const inRange = (/** @type {any} */ v, /** @type {number} */ lo, /** @type {number} */ hi) => isNum(v) && v >= lo && v <= hi;
const HEX = /^#[0-9a-f]{6}$/i;

// Each key's validator: a malformed value (older version, hand edits) is ignored and the default stays.
/** @type {Record<string, (v: any) => boolean>} */
const VALID = {
    'tool.sizes': (v) => Array.isArray(v) && v.length <= 8 && v.every((s) => s === null || inRange(s, 1, Globals.MAX_BRUSH_SIZE)),
    // per paint tool; a single number (older versions) is every tool's
    'tool.opacity': (v) => inRange(v, 0, 100) || (Array.isArray(v) && v.length <= 8 && v.every((o) => o === null || inRange(o, 0, 100))),
    'brush.color': (v) => isInt(v, 0, 0xffffff),
    'help.tab': (v) => typeof v === 'string' && /^[a-z]{1,16}$/.test(v),      // js/info.js checks it is a tab
    'help.seen': (v) => typeof v === 'boolean',
    'knife.soft': (v) => v === true,                                          // tool.opacity's knife entry is the soft knife's
    'swatches': (v) => Array.isArray(v) && v.length <= 64 && v.every((c) => c === '' || (typeof c === 'string' && HEX.test(c))),
    'reference.image': (v) => typeof Blob !== 'undefined' && v instanceof Blob && v.size > 0,
    'reference.size': (v) => v && inRange(v.width, 1, 10000) && inRange(v.height, 1, 10000),
    'reference.view': (v) => v && isNum(v.tx) && isNum(v.ty) && isNum(v.s) && v.s > 0 && isNum(v.r),
    'note.standalone': (v) => v === true,
    'brush.mixing': (v) => v === 'paint' || v === 'light',
    'brush.blending': (v) => inRange(v, 0, 100),
    'pen.curve': (v) => v === 'soft' || v === 'medium' || v === 'firm',
    'pen.size': (v) => typeof v === 'boolean',
    'pen.opacity': (v) => typeof v === 'boolean',
    'view.rotate': (v) => typeof v === 'boolean',
    'toolbar.order': (v) => Array.isArray(v) && v.length <= 64 && v.every((id) => typeof id === 'string' && /^[A-Za-z]+$/.test(id)),
};

class Preferences {
    /** @param {SettingsStore} store */
    constructor(store) {
        this.store = store;
        this.restored = false;
        /** @type {Map<string, number>} */
        this.timers = new Map();
    }

    /**
     * Reads every remembered value that is still valid.
     * @returns {Promise<Record<string, any>>}
     */
    async restore() {
        /** @type {Record<string, any>} */
        const values = {};
        if (this.store.available) {
            for (const key of Object.keys(VALID)) {
                try {
                    const v = await this.store.getSetting(key);
                    if (v !== undefined && VALID[key](v)) values[key] = v;
                } catch {
                    // unreadable: the default stays
                }
            }
        }
        this.restored = true;
        return values;
    }

    /** @param {string} key @param {any} value */
    save(key, value) {
        if (!this.restored || !this.store.available || !VALID[key] || !VALID[key](value)) return;
        clearTimeout(this.timers.get(key));
        this.timers.set(key, setTimeout(() => {
            this.timers.delete(key);
            this.store.setSetting(key, value).catch(() => {});
        }, DEBOUNCE_MS));
    }
}

export { Preferences };
