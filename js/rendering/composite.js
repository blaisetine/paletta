// @ts-check
/* Copyright 2012, Blaise Tine. */

import { TILE_SHIFT, TILE_SIZE } from '../tileUndo.js';

/** @type {Uint8Array} per-tile "out already holds this tile's composite so far" flags, reused */
let covered = new Uint8Array(128);

/**
 * Composites layers[from .. to) over `base` into `out` on the rect [x0, x1) × [y0, y1).
 *
 * Works in 32-pixel bands. A layer is blended only on runs of tiles its occupancy map marks
 * (layers without a map are blended everywhere). Within a band, the first layer to cover a tile
 * reads `base` and later ones read `out`; tiles no layer covers are copied from `base`. With
 * out === base the composite is done in place.
 *
 * @param {Array<{visible: boolean, opacity: number, colorBuffer: Uint32Array, blend: Function, tiles?: Uint8Array}>} layers
 * @param {number} from
 * @param {number} to  exclusive
 * @param {Uint32Array} out
 * @param {Uint32Array} base
 * @param {number} width  canvas width
 * @param {number} x0
 * @param {number} y0
 * @param {number} x1  exclusive
 * @param {number} y1  exclusive
 */
function composite(layers, from, to, out, base, width, x0, y0, x1, y1) {
    if (x1 <= x0 || y1 <= y0) return;
    const tilesX = (width + TILE_SIZE - 1) >> TILE_SHIFT;
    const tx0 = x0 >> TILE_SHIFT, n = ((x1 + TILE_SIZE - 1) >> TILE_SHIFT) - tx0;
    if (covered.length < n) covered = new Uint8Array(n);
    const inPlace = out === base;
    for (let ty = y0 >> TILE_SHIFT, ty1 = (y1 + TILE_SIZE - 1) >> TILE_SHIFT; ty < ty1; ++ty) {
        const by0 = Math.max(y0, ty << TILE_SHIFT), by1 = Math.min(y1, (ty + 1) << TILE_SHIFT);
        const row = ty * tilesX + tx0;
        covered.fill(inPlace ? 1 : 0, 0, n);
        for (let l = from; l < to; ++l) {
            const layer = layers[l];
            if (!layer.visible || layer.opacity <= 0) continue;
            const occupancy = layer.tiles;
            for (let t = 0; t < n;) {
                if (occupancy && !occupancy[row + t]) { ++t; continue; }
                const start = t, wasCovered = covered[t];
                while (t < n && (!occupancy || occupancy[row + t]) && covered[t] === wasCovered) covered[t++] = 1;
                layer.blend(out, wasCovered ? out : base, layer.colorBuffer, layer.opacity, width,
                            Math.max(x0, (tx0 + start) << TILE_SHIFT), by0, Math.min(x1, (tx0 + t) << TILE_SHIFT), by1);
            }
        }
        if (inPlace) continue;
        for (let t = 0; t < n;) {
            if (covered[t]) { ++t; continue; }
            const start = t;
            while (t < n && !covered[t]) ++t;
            const cx0 = Math.max(x0, (tx0 + start) << TILE_SHIFT), cx1 = Math.min(x1, (tx0 + t) << TILE_SHIFT);
            for (let y = by0; y < by1; ++y) out.set(base.subarray(y * width + cx0, y * width + cx1), y * width + cx0);
        }
    }
}

export { composite };
