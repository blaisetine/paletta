// @ts-check
/* Copyright 2014, Blaise Tine. */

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
 * @typedef {'reset' | 'layers' | 'active' | 'layer'} DocumentEventType
 * @typedef {{ type: DocumentEventType, layer?: Layer, what?: string }} DocumentEvent
 */

/**
 * The single owner of the painting's state: canvas size, background, the layer stack
 * (bottom to top) and the active layer. Views (layer panel, device, history) read it and
 * subscribe to its change events instead of keeping their own copies.
 */
class PaintDocument {
    constructor() {
        this.width = 0;
        this.height = 0;
        this.bgColor = 0;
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
     */
    reset(width, height, bgColor) {
        this.width = width;
        this.height = height;
        this.bgColor = bgColor;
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
     * Announces a change of one layer's properties or pixels.
     * @param {Layer} layer
     * @param {'visible' | 'locked' | 'opacity' | 'blend' | 'pixels'} what
     */
    layerChanged(layer, what) {
        this.emit({ type: 'layer', layer, what });
    }
}

export { PaintDocument };
