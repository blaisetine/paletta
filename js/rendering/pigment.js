// @ts-check
// Colour mixing for the brush's pickup.
//
// Paint mixes like pigment: each colour gets a reflectance spectrum (the smoothest one with exactly
// that colour, built from the generated basis), mixtures are formed in Kubelka-Munk K/S space, and
// the result is seen again through the same spectrum-to-sRGB projection, so a colour mixed with
// itself comes back unchanged. Yellow and blue make green.
// Light mixes in linear light (additive).
//
// How far a pickup moves the brush colour is set separately from where it moves it: a pickup of
// weight t lands on the model's mixing path where the distance in 8-bit sRGB codes from the brush
// colour is t times the distance to the canvas colour. On the grey axis that is exactly the old gamma
// lerp, so the brush fades as fast in both directions (light over dark and dark over light) as it
// always did, whatever the model.
//
// Colours are 24-bit, packed as the canvas packs them: R in the low byte, then G, then B.
// The runtime uses only + - * / and sqrt on the generated tables, so every engine gets the same bits.

import { BANDS, T, BASIS, SRGB_TO_LINEAR, LINEAR_THRESHOLDS } from './pigmentTables.js';

/** The darkest reflectance: black paint still reflects a little, which keeps K/S finite. */
export const MIN_REFLECTANCE = 1e-4;

const N = BANDS;
const T0 = T[0], T1 = T[1], T2 = T[2];
const { cyan, magenta, yellow, red, green, blue } = BASIS;
const TOLERANCE = 0.25;                     // in 8-bit codes along the path: half the final rounding
// the continuous mix's, also at most this fraction of the move: a brush's many small pickups add up, and so
// would a miss of a quarter code on each (a wide brush at a low Blending moves about a code per pixel)
const TOLERANCE_F = 0.01;

// The code at the start of each of 4096 equal cells of [0, 1]: a cell holds at most one rounding
// threshold, so the walk in toCode takes at most one step.
const CELLS = 4096;
const CELL_CODE = new Uint8Array(CELLS + 1);
for (let i = 0, c = 0; i <= CELLS; ++i) {
    while (c < 255 && i / CELLS > LINEAR_THRESHOLDS[c]) ++c;
    CELL_CODE[i] = c;
}

/**
 * The 8-bit code of a linear value: the exact inverse of SRGB_TO_LINEAR.
 * @param {number} v
 */
export function toCode(v) {
    if (!(v > 0)) return 0;
    if (v >= 1) return 255;
    let c = CELL_CODE[(v * CELLS) | 0];
    while (c < 255 && v > LINEAR_THRESHOLDS[c]) ++c;
    return c;
}

/**
 * A continuous code for a linear value (piecewise linear between the codes), for distances.
 * @param {number} v
 */
function exactCodeValue(v) {
    if (v <= 0) return 0;
    if (v >= 1) return 255;
    let lo = 0, hi = 255;
    while (hi - lo > 1) {
        const mid = (lo + hi) >> 1;
        if (SRGB_TO_LINEAR[mid] <= v) lo = mid; else hi = mid;
    }
    return lo + (v - SRGB_TO_LINEAR[lo]) / (SRGB_TO_LINEAR[hi] - SRGB_TO_LINEAR[lo]);
}

// The same, sampled at 4096 steps and interpolated: distances only steer the solve.
const CODE_STEPS = 4096;
const CODE_LUT = new Float64Array(CODE_STEPS + 1);
for (let i = 0; i <= CODE_STEPS; ++i) CODE_LUT[i] = exactCodeValue(i / CODE_STEPS);

/** @param {number} v */
function codeValue(v) {
    if (v <= 0) return 0;
    if (v >= 1) return 255;
    const x = v * CODE_STEPS, i = x | 0;
    return CODE_LUT[i] + (x - i) * (CODE_LUT[i + 1] - CODE_LUT[i]);
}

/**
 * K/S per band of a linear colour, from its reflectance: white + one secondary + one primary, so
 * T·reflectance = colour exactly.
 * @param {number} r @param {number} g @param {number} b
 * @param {Float64Array} out
 */
function kubelkaMunk(r, g, b, out) {
    const w = Math.min(r, g, b);
    r -= w; g -= w; b -= w;
    let s1, k1, s2, k2;
    if (r === 0) {
        s1 = cyan; k1 = Math.min(g, b);
        if (g > b) { s2 = green; k2 = g - b; } else { s2 = blue; k2 = b - g; }
    } else if (g === 0) {
        s1 = magenta; k1 = Math.min(r, b);
        if (r > b) { s2 = red; k2 = r - b; } else { s2 = blue; k2 = b - r; }
    } else {
        s1 = yellow; k1 = Math.min(r, g);
        if (r > g) { s2 = red; k2 = r - g; } else { s2 = green; k2 = g - r; }
    }
    for (let i = 0; i < N; ++i) {
        let R = w + k1 * s1[i] + k2 * s2[i];
        if (R < MIN_REFLECTANCE) R = MIN_REFLECTANCE;
        const d = 1 - R;
        out[i] = d * d / (2 * R);
    }
}

// K/S per band of recent colours, direct-mapped.
const KS_SLOTS = 4096;
const ksTags = new Int32Array(KS_SLOTS).fill(-1);
const ksRows = Array.from({ length: KS_SLOTS }, () => new Float64Array(N));

/**
 * K/S per band of a 24-bit colour.
 * @param {number} color
 */
function ksOf(color) {
    const slot = (Math.imul(color, 0x9e3779b1) >>> 20);
    const ks = ksRows[slot];
    if (ksTags[slot] === color) return ks;
    kubelkaMunk(SRGB_TO_LINEAR[color & 0xff], SRGB_TO_LINEAR[(color >> 8) & 0xff], SRGB_TO_LINEAR[(color >> 16) & 0xff], ks);
    ksTags[slot] = color;
    return ks;
}

// The pair being mixed, set up once per solve.
let ka = new Float64Array(N), kb = ka;                  // paint: K/S of each colour
const kaOwn = new Float64Array(N);                      // a's K/S when b's evicted it from the cache
const la = new Float64Array(3), lb = new Float64Array(3);  // light: linear values
const point = new Float64Array(3);

/**
 * A point on a mixing path, in linear sRGB (into `point`).
 * @typedef {{ prepare: (a: number, b: number) => void, at: (s: number) => void }} Model
 */

/** @type {Model} */
const paintModel = {
    prepare(a, b) {
        ka = ksOf(a);
        kb = ksOf(b);
        if (ka === kb) {                    // a and b share a cache slot: the row now holds b
            kubelkaMunk(SRGB_TO_LINEAR[a & 0xff], SRGB_TO_LINEAR[(a >> 8) & 0xff], SRGB_TO_LINEAR[(a >> 16) & 0xff], kaOwn);
            ka = kaOwn;
        }
    },
    at(s) {
        let lr = 0, lg = 0, lbl = 0;
        for (let i = 0; i < N; ++i) {
            const K = ka[i] + s * (kb[i] - ka[i]);
            const R = 1 + K - Math.sqrt(K * K + 2 * K);
            lr += T0[i] * R; lg += T1[i] * R; lbl += T2[i] * R;
        }
        point[0] = lr; point[1] = lg; point[2] = lbl;
    },
};

/** @type {Model} */
const lightModel = {
    prepare(a, b) {
        for (let c = 0, shift = 0; c < 3; ++c, shift += 8) {
            la[c] = SRGB_TO_LINEAR[(a >> shift) & 0xff]; lb[c] = SRGB_TO_LINEAR[(b >> shift) & 0xff];
        }
    },
    at(s) {
        for (let c = 0; c < 3; ++c) point[c] = la[c] + s * (lb[c] - la[c]);
    },
};

/**
 * Moves colour a towards colour b along the model's path by the fraction t of their code distance, to
 * within `tolerance` codes. @param {Model} model @param {number} a @param {number} b @param {number} t
 * @param {number} [tolerance]
 */
function solve(model, a, b, t, tolerance = TOLERANCE) {
    const ar = a & 0xff, ag = (a >> 8) & 0xff, ab = (a >> 16) & 0xff;
    const dr = (b & 0xff) - ar, dg = ((b >> 8) & 0xff) - ag, db = ((b >> 16) & 0xff) - ab;
    const invD = 1 / Math.sqrt(dr * dr + dg * dg + db * db), tol = tolerance * invD;
    if (t < tol) return a;                  // a itself is within the tolerance
    model.prepare(a, b);
    // Illinois on [0, 1]: the miss is -t at 0 and 1 - t at 1
    let s0 = 0, m0 = -t, s1 = 1, m1 = 1 - t, s = t, side = 0;
    for (let k = 0; k < 30; ++k) {
        s = (s0 * m1 - s1 * m0) / (m1 - m0);
        model.at(s);
        const er = codeValue(point[0]) - ar, eg = codeValue(point[1]) - ag, eb = codeValue(point[2]) - ab;
        const m = Math.sqrt(er * er + eg * eg + eb * eb) * invD - t;
        if (m < tol && m > -tol) break;
        if (m < 0) { s0 = s; m0 = m; if (side < 0) m1 /= 2; side = -1; }
        else { s1 = s; m1 = m; if (side > 0) m0 /= 2; side = 1; }
    }
    // `point` holds the path at the last s
    return (toCode(point[2]) << 16) | (toCode(point[1]) << 8) | toCode(point[0]);
}

// Recent results, direct-mapped by (model, a, b, t): flat areas repeat the same pairs.
const MEMO_SLOTS = 1 << 14;
/** @param {number} slots */
function makeMemo(slots) {
    return { a: new Int32Array(slots).fill(-1), b: new Int32Array(slots), t: new Float64Array(slots), c: new Int32Array(slots) };
}
const paintMemo = makeMemo(MEMO_SLOTS), lightMemo = makeMemo(MEMO_SLOTS);

/**
 * @param {Model} model @param {ReturnType<typeof makeMemo>} memo
 * @param {number} a @param {number} b @param {number} t
 */
function mix(model, memo, a, b, t) {
    if (a === b || t <= 0) return a;
    if (t >= 1) return b;
    const slot = (Math.imul(a, 0x9e3779b1) ^ Math.imul(b, 0x85ebca77) ^ Math.imul((t * 0x10000) | 0, 0xc2b2ae3d)) >>> 18;
    if (memo.a[slot] === a && memo.b[slot] === b && memo.t[slot] === t) return memo.c[slot];
    const c = solve(model, a, b, t);
    memo.a[slot] = a; memo.b[slot] = b; memo.t[slot] = t; memo.c[slot] = c;
    return c;
}

/**
 * Pigment (Kubelka-Munk) mix: colour a moved towards b by the pickup weight t in [0, 1].
 * @param {number} a @param {number} b @param {number} t
 */
export function mixPaint(a, b, t) { return mix(paintModel, paintMemo, a, b, t); }

/**
 * Linear-light mix: colour a moved towards b by the pickup weight t in [0, 1].
 * @param {number} a @param {number} b @param {number} t
 */
export function mixLight(a, b, t) { return mix(lightModel, lightMemo, a, b, t); }

/**
 * The same move as solve, as continuous codes in out[0..2] (R, G, B), not rounded; a small move to within
 * the fraction TOLERANCE_F of it.
 * @param {Model} model @param {number} a @param {number} b @param {number} t @param {Float64Array} out
 */
function solveF(model, a, b, t, out) {
    const dr = (b & 0xff) - (a & 0xff), dg = ((b >> 8) & 0xff) - ((a >> 8) & 0xff), db = ((b >> 16) & 0xff) - ((a >> 16) & 0xff);
    solve(model, a, b, t, Math.min(TOLERANCE, TOLERANCE_F * t * Math.sqrt(dr * dr + dg * dg + db * db)));
    out[0] = codeValue(point[0]); out[1] = codeValue(point[1]); out[2] = codeValue(point[2]);
}

/** @param {number} slots */
function makeMemoF(slots) {
    return { a: new Int32Array(slots).fill(-1), b: new Int32Array(slots), t: new Float64Array(slots), c: new Float64Array(slots * 3) };
}
const paintMemoF = makeMemoF(MEMO_SLOTS), lightMemoF = makeMemoF(MEMO_SLOTS);

/**
 * @param {Model} model @param {ReturnType<typeof makeMemoF>} memo
 * @param {number} a @param {number} b @param {number} t @param {Float64Array} out
 */
function mixF(model, memo, a, b, t, out) {
    let c = a;
    if (t >= 1) c = b;
    if (c === b || t <= 0) {
        out[0] = c & 0xff; out[1] = (c >> 8) & 0xff; out[2] = (c >> 16) & 0xff;
        return;
    }
    const slot = (Math.imul(a, 0x9e3779b1) ^ Math.imul(b, 0x85ebca77) ^ Math.imul((t * 0x10000) | 0, 0xc2b2ae3d)) >>> 18;
    const k = slot * 3, m = memo.c;
    if (memo.a[slot] !== a || memo.b[slot] !== b || memo.t[slot] !== t) {
        solveF(model, a, b, t, out);
        memo.a[slot] = a; memo.b[slot] = b; memo.t[slot] = t;
        m[k] = out[0]; m[k + 1] = out[1]; m[k + 2] = out[2];
        return;
    }
    out[0] = m[k]; out[1] = m[k + 1]; out[2] = m[k + 2];
}

/**
 * mixPaint as continuous codes in out[0..2] (R, G, B): the brush keeps its colour unrounded, so
 * small pickups add up instead of rounding away.
 * @param {number} a @param {number} b @param {number} t @param {Float64Array} out
 */
export function mixPaintF(a, b, t, out) { mixF(paintModel, paintMemoF, a, b, t, out); }

/**
 * mixLight as continuous codes in out[0..2] (R, G, B).
 * @param {number} a @param {number} b @param {number} t @param {Float64Array} out
 */
export function mixLightF(a, b, t, out) { mixF(lightModel, lightMemoF, a, b, t, out); }

export const __test = { codeValue, paintModel, lightModel, solve, point };
