// @ts-check
/* Copyright 2012, Blaise Tine. */

import { isPaper } from './rendering/surface.js';

/**
 * @typedef {object} Layer
 * @property {number} ID
 * @property {number} opacity      Q16 (0x10000 = 100%)
 * @property {number} blendMode
 * @property {Uint32Array} colorBuffer  premultiplied A|B|G|R pixels
 * @property {boolean} visible
 * @property {boolean} locked
 * @property {Function} blend
 * @property {Function} merge
 * @property {boolean} previewUpdate
 * @property {any} __div
 */

/**
 * @typedef {import('./rendering/surface.js').Paper} Paper
 * @typedef {'reset' | 'layers' | 'active' | 'layer' | 'paper'} DocumentEventType
 * @typedef {{ type: DocumentEventType, layer?: Layer, what?: string }} DocumentEvent
 */

/**
 * The single owner of the painting's state: canvas size, the paper (its surface, texture and colour,
 * bgColor), the layer stack (bottom to top) and the active layer. Views (layer panel, device, history) read it and
 * subscribe to its change events instead of keeping their own copies.
 */
class PaintDocument {
    constructor() {
        this.width = 0;
        this.height = 0;
        this.bgColor = 0;          // the paper's colour: shown under the layers, never in them
        /** @type {Paper} the surface (rendering/surface.js) and its texture, the strength of its relief in percent */
        this.paper = { surface: 'smooth', texture: 0 };
        /** @type {Layer[]} */
        this.layers = [];
        /** @type {Layer | null} */
        this.activeLayer = null;
        /** @type {Map<string, Array<(e: DocumentEvent) => void>>} */
        this.listeners = new Map();
    }

    /** Index of the active layer, -1 when there is none. */
    get activeIndex() {
        return this.activeLayer ? this.layers.indexOf(this.activeLayer) : -1;
    }

    /**
     * @param {DocumentEventType} type
     * @param {(e: DocumentEvent) => void} fn
     * @returns {() => void} unsubscribe
     */
    on(type, fn) {
        let list = this.listeners.get(type);
        if (!list) {
            list = [];
            this.listeners.set(type, list);
        }
        list.push(fn);
        return () => {
            const l = this.listeners.get(type) || [];
            const i = l.indexOf(fn);
            if (i >= 0) l.splice(i, 1);
        };
    }

    /** @param {DocumentEvent} e */
    emit(e) {
        for (const fn of (this.listeners.get(e.type) || []).slice()) {
            fn(e);
        }
    }

    /**
     * @param {number} width
     * @param {number} height
     * @param {number} bgColor  A|B|G|R
     * @param {Paper} paper
     */
    reset(width, height, bgColor, paper) {
        console.assert(isPaper(paper), 'reset: not a paper');
        this.width = width;
        this.height = height;
        this.bgColor = bgColor;
        this.paper = { surface: paper.surface, texture: paper.texture };
        this.layers = [];
        this.activeLayer = null;
        this.emit({ type: 'reset' });
    }

    /**
     * @param {number} index
     * @param {Layer} layer
     */
    insertLayer(index, layer) {
        console.assert(index >= 0 && index <= this.layers.length, 'insertLayer: index out of range');
        this.layers.splice(index, 0, layer);
        this.emit({ type: 'layers' });
    }

    /**
     * Removes a layer. When it was the active layer, the layer below it (or the new bottom
     * layer) becomes active.
     * @param {number} index
     * @returns {Layer}
     */
    removeLayer(index) {
        console.assert(index >= 0 && index < this.layers.length, 'removeLayer: index out of range');
        const [layer] = this.layers.splice(index, 1);
        if (layer === this.activeLayer) {
            this.activeLayer = this.layers.length ? this.layers[Math.max(index - 1, 0)] : null;
        }
        this.emit({ type: 'layers' });
        return layer;
    }

    /**
     * @param {number} fromIndex
     * @param {number} toIndex
     */
    moveLayer(fromIndex, toIndex) {
        const [layer] = this.layers.splice(fromIndex, 1);
        this.layers.splice(toIndex, 0, layer);
        this.emit({ type: 'layers' });
    }

    /** @param {Layer} layer */
    setActiveLayer(layer) {
        console.assert(this.layers.indexOf(layer) >= 0, 'setActiveLayer: layer not in the document');
        if (layer === this.activeLayer) {
            return;
        }
        this.activeLayer = layer;
        this.emit({ type: 'active', layer });
    }

    /**
     * Changes the paper: its surface, texture and colour, one 'paper' event for each that changes (what:
     * 'surface', 'texture' or 'color'). No layer's pixels change: strokes already painted keep the tooth they
     * were painted on.
     * @param {Paper} paper
     * @param {number} bgColor  A|B|G|R, opaque
     */
    setPaper(paper, bgColor) {
        console.assert(isPaper(paper) && (bgColor >>> 24) === 0xff, 'setPaper: not a paper');
        const p = this.paper;
        const changed = [p.surface !== paper.surface && 'surface', p.texture !== paper.texture && 'texture',
                         this.bgColor !== bgColor && 'color'].filter(Boolean);
        this.paper = { surface: paper.surface, texture: paper.texture };
        this.bgColor = bgColor;
        for (const what of changed) {
            this.emit({ type: 'paper', what: /** @type {string} */ (what) });
        }
    }

    /**
     * Announces a change of one layer's properties or pixels.
     * @param {Layer} layer
     * @param {'visible' | 'locked' | 'opacity' | 'blend' | 'pixels'} what
     */
    layerChanged(layer, what) {
        this.emit({ type: 'layer', layer, what });
    }
}

export { PaintDocument };
