// @ts-check
/* Copyright 2012, Blaise Tine. */

/**
 * @typedef {object} Tile
 * @property {number} x       left, px
 * @property {number} y       top, px
 * @property {number} w       width, px (32 except on the right edge)
 * @property {number} h       height, px (32 except on the bottom edge)
 * @property {Uint32Array} pixels  the tile's other state: 'before' while the stroke is applied,
 *                                 'after' once it was undone
 *
 * @typedef {object} TileRecord
 * @property {any} layer
 * @property {Tile[]} tiles   disjoint
 */

const TILE_SHIFT = 5;
const TILE_SIZE = 1 << TILE_SHIFT;

/**
 * Records which 32×32 tiles of the active layer a stroke changed, and their pixels before it.
 *
 * The rasterizers mark each pixel they write in the stencil buffer (1 bit per pixel, 32 per word)
 * and save its pre-stroke value in the staging buffer the first time they touch it. A tile is
 * exactly one stencil word wide, so a tile changed iff one of its h stencil words is non-zero.
 */
class StrokeRecorder {
    constructor() {
        this.width = 0;
        this.height = 0;
        this.tilesX = 0;
        this.stencilPitch = 0;
        /** @type {Uint32Array} */
        this.stencil = new Uint32Array(0);
        /** @type {Uint32Array} */
        this.staging = new Uint32Array(0);
        /** @type {Uint8Array} */
        this.marks = new Uint8Array(0);
        /** @type {number[]} */
        this.marked = [];
        /** @type {number[]} the tiles the last stroke marked (clearLast) */
        this.lastMarked = [];
        /** @type {any} */
        this.layer = null;
    }

    /**
     * @param {number} width
     * @param {number} height
     * @param {Uint32Array} stencil  ((width + 31) >> 5) words per row
     * @param {Uint32Array} staging  width × height pixels
     */
    bind(width, height, stencil, staging) {
        this.width = width;
        this.height = height;
        this.tilesX = (width + TILE_SIZE - 1) >> TILE_SHIFT;
        this.stencilPitch = (width + 31) >> 5;
        this.stencil = stencil;
        this.staging = staging;
        this.marks = new Uint8Array(this.tilesX * ((height + TILE_SIZE - 1) >> TILE_SHIFT));
        this.marked = [];
        this.lastMarked = [];
        this.layer = null;
    }

    /**
     * Zeroes `buffer` (a value per pixel) over the tiles the last stroke marked: every pixel a stroke
     * writes lies in them (Device.drawLine, drawPoint), so a per-stroke buffer is clear again.
     * @param {Uint16Array} buffer
     */
    clearLast(buffer) {
        const width = this.width;
        for (const t of this.lastMarked) {
            const x = (t % this.tilesX) << TILE_SHIFT, y = ((t / this.tilesX) | 0) << TILE_SHIFT;
            const w = Math.min(TILE_SIZE, width - x), h = Math.min(TILE_SIZE, this.height - y);
            for (let r = 0, i = x + y * width; r < h; ++r, i += width) buffer.fill(0, i, i + w);
        }
        this.lastMarked = [];
    }

    get active() {
        return this.layer !== null;
    }

    /** @param {any} layer  owner of the colorBuffer the stroke paints */
    begin(layer) {
        console.assert(!this.layer, 'StrokeRecorder.begin: a stroke is already recording');
        this.layer = layer;
    }

    /**
     * Marks the tiles a pixel rect overlaps as candidates. A superset is fine: tiles without
     * stencil bits are dropped at the end.
     * @param {number} x0
     * @param {number} y0
     * @param {number} x1  exclusive
     * @param {number} y1  exclusive
     */
    mark(x0, y0, x1, y1) {
        const tx1 = (Math.min(x1, this.width) + TILE_SIZE - 1) >> TILE_SHIFT;
        const ty1 = (Math.min(y1, this.height) + TILE_SIZE - 1) >> TILE_SHIFT;
        for (let ty = Math.max(y0, 0) >> TILE_SHIFT; ty < ty1; ++ty) {
            for (let tx = Math.max(x0, 0) >> TILE_SHIFT; tx < tx1; ++tx) {
                const t = tx + ty * this.tilesX;
                if (!this.marks[t]) {
                    this.marks[t] = 1;
                    this.marked.push(t);
                }
            }
        }
    }

    /**
     * Calls fn for every marked tile that has stencil bits, then clears its stencil words and mark.
     * @param {(x: number, y: number, w: number, h: number) => void} fn
     */
    __drain(fn) {
        const { stencil, stencilPitch, tilesX } = this;
        for (const t of this.marked) {
            this.marks[t] = 0;
            const x = (t % tilesX) << TILE_SHIFT, y = ((t / tilesX) | 0) << TILE_SHIFT;
            const h = Math.min(TILE_SIZE, this.height - y);
            const w0 = (x >> 5) + y * stencilPitch;
            let any = 0;
            for (let r = 0, i = w0; r < h; ++r, i += stencilPitch) any |= stencil[i];
            if (any) {
                fn(x, y, Math.min(TILE_SIZE, this.width - x), h);
                for (let r = 0, i = w0; r < h; ++r, i += stencilPitch) stencil[i] = 0;
            }
        }
        this.lastMarked = this.marked;
        this.marked = [];
        this.layer = null;
    }

    /**
     * Ends the stroke: returns the changed tiles with their pre-stroke pixels, or null when the
     * stroke changed nothing.
     * @returns {TileRecord | null}
     */
    end() {
        const layer = this.layer;
        const color = layer.colorBuffer, staging = this.staging, stencil = this.stencil;
        const width = this.width, stencilPitch = this.stencilPitch;
        /** @type {Tile[]} */
        const tiles = [];
        this.__drain((x, y, w, h) => {
            const pixels = new Uint32Array(w * h);
            for (let r = 0; r < h; ++r) {
                const row = x + (y + r) * width;
                const bits = stencil[(x >> 5) + (y + r) * stencilPitch];
                for (let c = 0; c < w; ++c) {
                    pixels[c + r * w] = (bits >>> c) & 1 ? staging[row + c] : color[row + c];
                }
            }
            tiles.push({ x, y, w, h, pixels });
        });
        return tiles.length ? { layer, tiles } : null;
    }

    /**
     * Aborts the stroke: restores the stencilled pixels from the staging buffer.
     * @returns {Array<{x: number, y: number, w: number, h: number}>} the restored tiles
     */
    cancel() {
        const color = this.layer.colorBuffer, staging = this.staging, stencil = this.stencil;
        const width = this.width, stencilPitch = this.stencilPitch;
        /** @type {Array<{x: number, y: number, w: number, h: number}>} */
        const restored = [];
        this.__drain((x, y, w, h) => {
            for (let r = 0; r < h; ++r) {
                const row = x + (y + r) * width;
                const bits = stencil[(x >> 5) + (y + r) * stencilPitch];
                for (let c = 0; c < w; ++c) {
                    if ((bits >>> c) & 1) color[row + c] = staging[row + c];
                }
            }
            restored.push({ x, y, w, h });
        });
        return restored;
    }
}

/**
 * Swaps each tile's stored pixels with the layer's: undo and redo are the same operation.
 * @param {TileRecord} record
 * @param {number} width  canvas width
 */
function swapTiles(record, width) {
    const color = record.layer.colorBuffer, occupancy = record.layer.tiles;
    for (const { x, y, w, h, pixels } of record.tiles) {
        if (occupancy) markOccupancy(occupancy, width, x, y, x + w, y + h);
        for (let r = 0; r < h; ++r) {
            const row = x + (y + r) * width;
            for (let c = 0, i = r * w; c < w; ++c, ++i) {
                const v = color[row + c];
                color[row + c] = pixels[i];
                pixels[i] = v;
            }
        }
    }
}

/** @param {TileRecord} record */
function recordBytes(record) {
    let bytes = 8;
    for (const t of record.tiles) bytes += t.pixels.byteLength + 32;
    return bytes;
}

/**
 * Tile occupancy of a layer: 1 where a 32×32 tile may hold non-transparent pixels, 0 where it is
 * known to be fully transparent. Conservative: writers mark tiles they touch and never clear them,
 * so compositing may skip tiles marked 0.
 * @param {Uint32Array} colorBuffer
 * @param {number} width
 * @param {number} height
 * @returns {Uint8Array}
 */
function computeOccupancy(colorBuffer, width, height) {
    const tilesX = (width + TILE_SIZE - 1) >> TILE_SHIFT;
    const occupancy = new Uint8Array(tilesX * ((height + TILE_SIZE - 1) >> TILE_SHIFT));
    for (let y = 0; y < height; ++y) {
        const row = (y >> TILE_SHIFT) * tilesX;
        for (let x = 0, i = y * width; x < width; ++x, ++i) {
            if (colorBuffer[i] !== 0) {
                occupancy[row + (x >> TILE_SHIFT)] = 1;
                x |= TILE_SIZE - 1;                 // the rest of this tile row cannot change it
                i = y * width + x;
            }
        }
    }
    return occupancy;
}

/**
 * Marks the tiles a pixel rect overlaps as occupied.
 * @param {Uint8Array} occupancy
 * @param {number} width  canvas width
 * @param {number} x0
 * @param {number} y0
 * @param {number} x1  exclusive
 * @param {number} y1  exclusive
 */
function markOccupancy(occupancy, width, x0, y0, x1, y1) {
    const tilesX = (width + TILE_SIZE - 1) >> TILE_SHIFT;
    for (let ty = y0 >> TILE_SHIFT, ty1 = (y1 + TILE_SIZE - 1) >> TILE_SHIFT; ty < ty1; ++ty) {
        for (let tx = x0 >> TILE_SHIFT, tx1 = (x1 + TILE_SIZE - 1) >> TILE_SHIFT; tx < tx1; ++tx) {
            occupancy[tx + ty * tilesX] = 1;
        }
    }
}

export { StrokeRecorder, swapTiles, recordBytes, computeOccupancy, markOccupancy, TILE_SIZE, TILE_SHIFT };
