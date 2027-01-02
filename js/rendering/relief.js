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
// A light moves a tone c up on a lit slope and down on a shadowed one by the same amount, c' = c + d · A(c),
// d the slope's light (−1 … 1): so a flat colour keeps its tone, within a code, wherever both fit. A(c) gives
// the tone the texture's strength, the mean |c' − c| that lifting the lights by d · (255 − c) / 2 and
// multiplying the shadows by 1 + d would give it. Near white the lights have no room, so the bare paper keeps
// its shadowed valleys and darkens a little (its colour is the colour of the lit peaks); near black the same
// holds for the shadows.
//
// Per pixel it is a lookup per channel, by the tile pixel's light class and the channel's tone; one for the
// whole pixel when it is the paper's colour.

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

/** @type {Map<string, Uint16Array>} */
var classes = new Map();

// Per tile pixel of `surface`, its light class (surfaceRelief + 127) as a row of the light's LUT. Made on first use.
function reliefClasses(surface) {
    var out = classes.get(surface);
    if (!out) {
        var rel = surfaceRelief(surface);
        out = new Uint16Array(SIDE * SIDE);
        for (var i = 0; i < SIDE * SIDE; ++i) out[i] = (rel[i] + 127) << 8;
        classes.set(surface, out);
    }
    return out;
}

/**
 * A light, for one surface, texture and paper colour: the tile's classes (reliefClasses), the tone lit per class
 * and tone, and the paper's colour (A|B|G|R) lit per tile pixel.
 * @returns {{surface: string, texture: number, bg: number, words: Uint16Array, lut: Uint8Array, lit: Uint32Array}}
 */
function newLight() {
    return { surface: '', texture: -1, bg: -1, words: new Uint16Array(0), lut: new Uint8Array(255 * 256), lit: new Uint32Array(SIDE * SIDE) };
}

// Fills `lut` with the light of `surface` at `texture` percent: per class j and tone c, c + d · A(c) (see above).
function fillLut(surface, texture, lut) {
    var words = reliefClasses(surface), n = new Float64Array(255), d = new Float64Array(255);
    for (var i = 0; i < SIDE * SIDE; ++i) n[words[i] >> 8] += 1;
    // the classes' weight in the shadows and in the lights, and their steepest slopes
    var sS = 0, sL = 0, dS = 0, dL = 0;
    for (var j = 0; j < 255; ++j) {
        d[j] = (j - 127) * texture / (100 * 128);
        if (n[j] === 0) continue;
        if (d[j] < 0) { sS -= n[j] * d[j]; dS = Math.max(dS, -d[j]); } else { sL += n[j] * d[j]; dL = Math.max(dL, d[j]); }
    }
    for (var c = 0; c < 256; ++c) {
        // the texture's swing at tone c, and the light A that moves it as much
        var swing = c * sS + (255 - c) / 2 * sL, A = swing / (sS + sL || 1);
        if (A * dS > c || A * dL > 255 - c) {
            // some slopes go past black or white, where a tone stops: the swing grows more slowly than A
            var lo = A, hi = 256;
            for (var it = 0; it < 20; ++it) {
                A = (lo + hi) / 2;
                var t = 0;
                for (j = 0; j < 255; ++j) t += n[j] * (d[j] < 0 ? Math.min(-d[j] * A, c) : Math.min(d[j] * A, 255 - c));
                if (t < swing) { lo = A; } else { hi = A; }
            }
            A = (lo + hi) / 2;
        }
        for (j = 0; j < 255; ++j) lut[(j << 8) | c] = Math.max(0, Math.min(255, Math.round(c + d[j] * A)));
    }
}

/**
 * Makes `light` (newLight) that of `surface` at `texture` percent on paper of colour `bg` (A|B|G|R, opaque),
 * unless it already is. False when there is none to apply (texture 0, or a surface without relief).
 * @param {string} surface @param {number} texture @param {number} bg @param {ReturnType<typeof newLight>} light
 * @returns {boolean}
 */
function reliefLight(surface, texture, bg, light) {
    if (texture <= 0 || !surfaceOf(surface).relief) return false;
    bg >>>= 0;
    if (light.surface === surface && light.texture === texture && light.bg === bg) return true;
    var words = reliefClasses(surface), lut = light.lut, lit = light.lit;
    if (light.surface !== surface || light.texture !== texture) {
        fillLut(surface, texture, lut);
    }
    var r = bg & 0xff, g = (bg >>> 8) & 0xff, b = (bg >>> 16) & 0xff, a = bg & 0xff000000;
    for (var k = 0; k < SIDE * SIDE; ++k) {
        var w = words[k];
        lit[k] = a | lut[w | r] | (lut[w | g] << 8) | (lut[w | b] << 16);
    }
    light.words = words;
    light.surface = surface;
    light.texture = texture;
    light.bg = bg;
    return true;
}

var TABLE = newLight();

/**
 * The painting's light (reliefLight), made when its surface, texture or colour changes; null when there is none.
 * @param {string} surface @param {number} texture @param {number} bg @returns {ReturnType<typeof newLight> | null}
 */
function reliefTable(surface, texture, bg) {
    return reliefLight(surface, texture, bg, TABLE) ? TABLE : null;
}

/**
 * Lights the rect [x0, x1) × [y0, y1) of `buf` (opaque display pixels, A|B|G|R, `width` a row) in place by
 * `light` (reliefTable), its tile shifted by `stagger` px a band of 256 rows. Alpha is kept.
 * @param {Uint32Array} buf @param {number} width @param {number} x0 @param {number} y0 @param {number} x1
 * @param {number} y1 @param {ReturnType<typeof newLight>} light @param {number} stagger
 */
function lightRect(buf, width, x0, y0, x1, y1, light, stagger) {
    var words = light.words, lut = light.lut, lit = light.lit, bg = light.bg;
    for (var y = y0; y < y1; ++y) {
        // the row's run through the tile's row, from its shifted start, wrapping once per 256 px
        var gRow = (y & 255) << 8, u = (x0 + (y >> 8) * stagger) & 255;
        for (var i = y * width + x0, end = i + x1 - x0; i < end; u = 0) {
            for (var k = gRow + u, stop = Math.min(end, i + 256 - u); i < stop; ++i, ++k) {
                var p = buf[i];
                if (p === bg) {
                    buf[i] = lit[k];
                    continue;
                }
                var w = words[k], r = p & 0xff;
                if (((p ^ (r * 0x10101)) & 0xffffff) === 0) {
                    buf[i] = (p & 0xff000000) | (lut[w | r] * 0x10101);            // a grey
                } else {
                    buf[i] = (p & 0xff000000) | lut[w | r] | (lut[w | ((p >>> 8) & 0xff)] << 8) | (lut[w | ((p >>> 16) & 0xff)] << 16);
                }
            }
        }
    }
}

export { surfaceRelief, newLight, reliefLight, reliefTable, lightRect };
