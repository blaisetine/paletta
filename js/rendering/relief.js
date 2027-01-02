// @ts-check
/* Copyright 2012, Blaise Tine. */

// The surface's relief: a light over the finished composite on its way to the screen, so that the paper's or
// the canvas's texture shows through the paint, the bare paper and what the eraser uncovers alike. It is
// display only (Device.__composite lights displayBuffer, never a layer or the back buffer): what is stored,
// hashed and replayed stays the paint. So it may use floats, and the surface and its strength can change at
// any time without touching a pixel of the painting.
//
// Its tile is the surface's grain tile (rendering/grain.js), indexed the same way: the light falls on the
// tooth that grainy strokes catch. Per tile pixel, from the height field's slopes lit from the top left, and
// a little darker in the valleys; mean-centred, so that a flat colour keeps about its tone.
//
// Per pixel it is one table word and two multiplies for the three channels: c' = c · m / 256 + a, where
// the shadows multiply (m < 256, a = 0) and the lights lift towards white (m = 256 (1 − t), a = 255 t), so
// that dark paint shows the surface too. Neither can take a channel past 255. The word is m | a · 0x10101 << 9:
// a already in the three channels.

import { surfaceOf } from './surface.js';
import { surfaceHeights } from './grain.js';

const SIDE = 256;

/** @type {Map<string, Int8Array>} */
var reliefs = new Map();

/**
 * The relief of `surface`: a light factor per tile pixel, (lit / flat − 1) · 128, within ±127; all 0 for a
 * surface without relief. Made on first use. @param {string} surface @returns {Int8Array}
 */
function surfaceRelief(surface) {
    var out = reliefs.get(surface);
    if (out) return out;
    var s = surfaceOf(surface), N = SIDE * SIDE;
    out = new Int8Array(N);
    reliefs.set(surface, out);
    if (!s.relief) return out;
    var raw = surfaceHeights(surface), S = s.stagger;
    var min = Infinity, max = -Infinity, mean = 0;
    for (var p = 0; p < N; ++p) { var r = raw[p]; if (r < min) min = r; if (r > max) max = r; mean += r; }
    var span = max - min;
    mean = (mean / N - min) / span;
    // the height 0–1 at tile pixel (x, y), continuing across the tile's edges as the canvas repeats it
    var h = function (/** @type {number} */ x, /** @type {number} */ y) {
        if (y < 0) { y += SIDE; x -= S; } else if (y >= SIDE) { y -= SIDE; x += S; }
        return (raw[(x & 255) + y * SIDE] - min) / span;
    };
    var gx = new Float64Array(N), gy = new Float64Array(N), g2 = 0;
    for (var y = 0; y < SIDE; ++y) {
        for (var x = 0; x < SIDE; ++x) {
            var ax = (h(x + 1, y) - h(x - 1, y)) * 0.5, ay = (h(x, y + 1) - h(x, y - 1)) * 0.5;
            gx[x + y * SIDE] = ax; gy[x + y * SIDE] = ay;
            g2 += ax * ax + ay * ay;
        }
    }
    // the slopes scaled so that their RMS is the surface's relief, whatever its scale; the light from the top left
    var k = s.relief / Math.sqrt(g2 / N);
    var lx = -0.55, ly = -0.55, lz = 0.63, L = Math.hypot(lx, ly, lz);
    lx /= L; ly /= L; lz /= L;
    var v = new Float64Array(N), vm = 0;
    for (p = 0; p < N; ++p) {
        var sx = gx[p] * k, sy = gy[p] * k;
        var lit = (-sx * lx - sy * ly + lz) / (Math.hypot(sx, sy, 1) * lz);
        v[p] = lit - 1 + s.cavity * 4 * ((raw[p] - min) / span - mean);
        vm += v[p];
    }
    vm /= N;
    for (p = 0; p < N; ++p) out[p] = Math.max(-127, Math.min(127, Math.round((v[p] - vm) * 128)));
    return out;
}

/**
 * Fills `words` with the light of `surface` at `texture` percent, one word per tile pixel, m | a · 0x10101 << 9
 * (see above). False, and `words` untouched, when there is none to apply (texture 0, or a surface without relief).
 * @param {string} surface @param {number} texture @param {Uint32Array} words @returns {boolean}
 */
function reliefWords(surface, texture, words) {
    if (texture <= 0 || !surfaceOf(surface).relief) return false;
    var rel = surfaceRelief(surface);
    for (var i = 0; i < SIDE * SIDE; ++i) {
        var d = rel[i] * texture / (100 * 128);                 // −1 … 1
        if (d < 0) {
            words[i] = Math.round(256 * (1 + d));
        } else {
            // 255 · m / 256 + a stays within 255: a ≤ 128 · d rounded, what m takes away from 255
            words[i] = (256 - Math.round(128 * d)) | ((Math.floor(127.5 * d) * 0x10101) << 9);
        }
    }
    return true;
}

var TABLE = { surface: '', texture: -1, words: new Uint32Array(SIDE * SIDE) };

/**
 * The painting's light (reliefWords), made when its surface or texture changes; null when there is none.
 * @param {string} surface @param {number} texture @returns {Uint32Array | null}
 */
function reliefTable(surface, texture) {
    var t = TABLE;
    if (t.surface !== surface || t.texture !== texture) {
        if (!reliefWords(surface, texture, t.words)) return null;
        t.surface = surface;
        t.texture = texture;
    }
    return t.words;
}

/**
 * Lights the rect [x0, x1) × [y0, y1) of `buf` (opaque display pixels, A|B|G|R, `width` a row) in place by
 * `table` (reliefTable), its tile shifted by `stagger` px a band of 256 rows. Alpha is kept.
 * @param {Uint32Array} buf @param {number} width @param {number} x0 @param {number} y0 @param {number} x1
 * @param {number} y1 @param {Uint32Array} table @param {number} stagger
 */
function lightRect(buf, width, x0, y0, x1, y1, table, stagger) {
    for (var y = y0; y < y1; ++y) {
        // the row's run through the tile's row, from its shifted start, wrapping once per 256 px
        var gRow = (y & 255) << 8, u = (x0 + (y >> 8) * stagger) & 255;
        for (var i = y * width + x0, end = i + x1 - x0; i < end; u = 0) {
            for (var k = gRow + u, stop = Math.min(end, i + 256 - u); i < stop; ++i, ++k) {
                var e = table[k], m = e & 0x1ff, p = buf[i];
                buf[i] = (p & 0xff000000) | (((((p & 0xff00ff) * m) >>> 8) & 0xff00ff) + ((((p & 0xff00) * m) >>> 8) & 0xff00) + (e >>> 9));
            }
        }
    }
}

export { surfaceRelief, reliefWords, reliefTable, lightRect };
