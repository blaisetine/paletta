// @ts-check
/* Copyright 2012, Blaise Tine. */

// Layer compositing kernels (W3C Compositing and Blending Level 1), premultiplied A|B|G|R pixels.
//
//   co = (1 - dA)·O·S + (1 - O·sA)·D + O·sA·dA·B(sc, dc)      ao = dA + O·sA·(1 - dA)
//
// S, D: premultiplied source/destination colours; sA, dA: alphas; sc, dc: straight colours;
// O: layer opacity. 'blend' kernels composite onto the opaque back buffer (dA = 1, ao = 1);
// 'merge' kernels composite onto a transparent layer (Merge Down).
//
// Modes with a closed premultiplied form use integer math; the others evaluate B in float on
// straight colours obtained through a reciprocal table (no division per pixel). Every kernel gives
// out = dst exactly for a fully transparent source pixel; the float ones skip such pixels, and the
// compositor (composite.js) skips the tiles a layer leaves transparent.

const BlendMode = {
    NORMAL:     0,
    MULTIPLY:   1,
    SCREEN:     2,
    OVERLAY:    3,
    DARKEN:     4,
    LIGHTEN:    5,
    COLORDODGE: 6,
    COLORBURN:  7,
    HARDLIGHT:  8,
    SOFTLIGHT:  9,
    DIFFERENCE: 10,
    EXCLUDE:    11,
    MAXVALUE:   12
};

/** 1 / a for a in 1..255; 0 for a = 0 (the straight colour of a transparent pixel is taken as 0). */
const INV = new Float64Array(256);
for (let a = 1; a < 256; ++a) INV[a] = 1 / a;

// Closed forms per channel, in Q16, of: s, d (premultiplied 8-bit source and destination channels),
// sA, dA (8-bit alphas), opacity (Q16), O_255 (≈ opacity/255, Q16), inv_sA_O (1 - sA·opacity, Q16)
// and O_inv_dA ((1 - dA)·opacity, Q16). The kernel adds 0x8000 and shifts by 16; merge results are
// clamped to the output alpha. 'blend' composites onto the opaque back buffer (dA = 255); 'merge' is
// the general case. The blend forms are the merge forms with dA = 255, written out so that no
// per-pixel work is spent on terms that vanish.
const CLOSED = {
    [BlendMode.NORMAL]: {      // O·S + (1 - O·sA)·D
        blend: 'opacity * s + inv_sA_O * d',
        merge: 'opacity * s + inv_sA_O * d' },
    [BlendMode.MULTIPLY]: {    // O·S·(1 - dA) + D + O·D·(S - sA)
        blend: '(d << 16) + O_255 * d * (s - sA)',
        merge: 'O_inv_dA * s + (d << 16) + O_255 * d * (s - sA)' },
    [BlendMode.SCREEN]: {      // D + O·S·(1 - D)
        blend: '(d << 16) + O_255 * s * (255 - d)',
        merge: '(d << 16) + O_255 * s * (255 - d)' },
    [BlendMode.DARKEN]: {      // O·S·(1 - dA) + (1 - O·sA)·D + O·min(S·dA, D·sA)
        blend: 'inv_sA_O * d + O_255 * Math.min(s * 255, d * sA)',
        merge: 'O_inv_dA * s + inv_sA_O * d + O_255 * Math.min(s * dA, d * sA)' },
    [BlendMode.LIGHTEN]: {
        blend: 'inv_sA_O * d + O_255 * Math.max(s * 255, d * sA)',
        merge: 'O_inv_dA * s + inv_sA_O * d + O_255 * Math.max(s * dA, d * sA)' },
    [BlendMode.DIFFERENCE]: {  // O·S + D - 2·O·min(S·dA, D·sA)
        blend: 'opacity * s + (d << 16) - 2 * O_255 * Math.min(s * 255, d * sA)',
        merge: 'opacity * s + (d << 16) - 2 * O_255 * Math.min(s * dA, d * sA)' },
    [BlendMode.EXCLUDE]: {     // O·S·(1 - dA) + (1 - O·sA)·D + O·(S·dA + D·sA - 2·S·D)
        blend: 'inv_sA_O * d + O_255 * (s * 255 + d * sA - 2 * s * d)',
        merge: 'O_inv_dA * s + inv_sA_O * d + O_255 * (s * dA + d * sA - 2 * s * d)' },
};

// Separable blend functions B(sc, dc) on straight colours in [0, 1], evaluated in float.
const SEPARABLE = {
    [BlendMode.OVERLAY]:    'B = (dc <= 0.5) ? 2 * sc * dc : 1 - 2 * (1 - sc) * (1 - dc)',
    [BlendMode.HARDLIGHT]:  'B = (sc <= 0.5) ? 2 * sc * dc : 1 - 2 * (1 - sc) * (1 - dc)',
    [BlendMode.COLORDODGE]: 'B = (dc <= 0) ? 0 : (sc >= 1) ? 1 : Math.min(1, dc / (1 - sc))',
    [BlendMode.COLORBURN]:  'B = (dc >= 1) ? 1 : (sc <= 0) ? 0 : 1 - Math.min(1, (1 - dc) / sc)',
    [BlendMode.SOFTLIGHT]:  'B = (sc <= 0.5) ? dc - (1 - 2 * sc) * dc * (1 - dc)' +
                            ' : dc + (2 * sc - 1) * (((dc <= 0.25) ? ((16 * dc - 12) * dc + 4) * dc : Math.sqrt(dc)) - dc)',
};

const uses = (expr, name) => new RegExp('\\b' + name + '\\b').test(expr);


/**
 * @param {number} mode
 * @param {boolean} merge
 * @returns {Function} (outputBuffer, backBuffer, colorBuffer, opacity, width, x0, y0, x1, y1)
 */
function generate(mode, merge) {
    const closed = CLOSED[mode] && CLOSED[mode][merge ? 'merge' : 'blend'];
    let pixel = '';
    if (merge) {
        pixel += 'var dA = dst >>> 24;\n';
        pixel += 'var mul_sA_O = (sA * opacity * 257 + 257) >>> 16;\n';
        pixel += 'var outA = dA + ((mul_sA_O * (255 - dA) + 0x8000) >>> 16);\n';
    }
    if (closed) {
        if (uses(closed, 'inv_sA_O')) {
            pixel += merge ? 'var inv_sA_O = 0x10000 - mul_sA_O;\n'
                           : 'var inv_sA_O = 0x10000 - ((sA * opacity * 257 + 257) >>> 16);\n';
        }
        if (uses(closed, 'O_inv_dA')) pixel += 'var O_inv_dA = ((255 - dA) * opacity * 257 + 257) >>> 16;\n';
        for (const ch of ['R', 'G', 'B']) {
            const e = closed.replace(/\bs\b/g, 'src' + ch).replace(/\bd\b/g, 'dst' + ch);
            pixel += merge ? `var out${ch} = (${e} + 0x8000) >> 16; if (out${ch} > outA) out${ch} = outA;\n`
                           : `var out${ch} = (${e} + 0x8000) >> 16;\n`;
        }
    } else {
        // co = (1 - dA)·O·S + (1 - O·sA)·D + O·sA·dA·B(sc, dc)   (blend: dA = 1)
        pixel += 'var fsAO = sA * fO;\n';                  // O·sA in [0, 1]
        pixel += 'var kD = 1 - fsAO;\n';
        pixel += 'var iS = INV[sA];\n';
        if (merge) {
            pixel += 'var iD = INV[dA];\n';
            pixel += 'var kS = (255 - dA) * fO;\n';         // (1 - dA)·O, per 8-bit unit of S
            pixel += 'var kB = fsAO * dA;\n';               // O·sA·dA·255
        } else {
            pixel += 'var kB = fsAO * 255;\n';
        }
        for (const ch of ['R', 'G', 'B']) {
            pixel += `var sc = src${ch} * iS, dc = dst${ch} * ${merge ? 'iD' : 'INV255'}, B; ${SEPARABLE[mode]};\n`;
            pixel += merge ? `var out${ch} = (kS * src${ch} + kD * dst${ch} + kB * B + 0.5) | 0; if (out${ch} > outA) out${ch} = outA;\n`
                           : `var out${ch} = (kD * dst${ch} + kB * B + 0.5) | 0;\n`;
        }
    }
    const write = `outputBuffer[j] = (${merge ? 'outA' : '255'} << 24) | (outB << 16) | (outG << 8) | outR;`;
    const one = (k) => `
                j = ${k ? 'i + ' + k : 'i'}; src = colorBuffer[j]; dst = backBuffer[j]; sA = src >>> 24;
                srcR = src & 0xff; srcG = (src >> 8) & 0xff; srcB = (src >> 16) & 0xff;
                dstR = dst & 0xff; dstG = (dst >> 8) & 0xff; dstB = (dst >> 16) & 0xff;
                ${pixel}
                ${write}`;
    // Fully transparent source pixels leave the destination unchanged. The closed forms give out = dst
    // for them exactly, and are cheap enough that a per-pixel test would cost up to ~25% on opaque
    // layers, so they test nothing; transparent areas are skipped per tile by the compositor
    // (composite.js). The float modes test every pixel.
    const skip = closed ? '' : 'if (colorBuffer[i] === 0) { outputBuffer[i] = backBuffer[i]; continue; }';
    const body = `
        var O_255 = (opacity * 257 + 257) >>> 16;   // ≈ opacity / 255, Q16
        var fO = opacity / (65536 * 255);           // opacity per 8-bit alpha unit, float
        var INV255 = 1 / 255;
        var j, src, dst, sA, srcR, srcG, srcB, dstR, dstG, dstB;
        for (var y = y0; y < y1; ++y) {
            for (var i = x0 + y * width, iEnd = x1 + y * width; i < iEnd; ++i) {
                ${skip}
                ${one('')}
            }
        }`;
    // eslint-disable-next-line no-new-func
    return new Function('INV', `return function (outputBuffer, backBuffer, colorBuffer, opacity, width, x0, y0, x1, y1) {${body}};`)(INV);
}

const NAMES = ['normal', 'multiply', 'screen', 'overlay', 'darken', 'lighten', 'colorDodge', 'colorBurn',
               'hardLight', 'softLight', 'difference', 'exclude'];
const ABBREVIATIONS = ['N', 'M', 'Sc', 'O', 'D', 'L', 'Cd', 'Cb', 'Hl', 'Sl', 'Df', 'Ex'];
// as the layer panel shows them
const LABELS = ['Normal', 'Multiply', 'Screen', 'Overlay', 'Darken', 'Lighten', 'Color dodge', 'Color burn',
                'Hard light', 'Soft light', 'Difference', 'Exclusion'];

class BlendOps {
    constructor() {
        /** @type {Function[]} */
        this.blendFuncs = [];
        /** @type {Function[]} */
        this.mergeFuncs = [];
    }

    init() {
        if (this.blendFuncs.length) return;
        for (let mode = 0; mode < BlendMode.MAXVALUE; ++mode) {
            this.blendFuncs[mode] = generate(mode, false);
            this.mergeFuncs[mode] = generate(mode, true);
        }
    }

    /** @param {number} blendMode */
    getBlendFunction(blendMode) { return this.blendFuncs[blendMode]; }

    /** @param {number} blendMode */
    getMergeFunction(blendMode) { return this.mergeFuncs[blendMode]; }

    /** @param {number} blendMode */
    getBlendModeAbr(blendMode) { return ABBREVIATIONS[blendMode] || ''; }

    /** @param {number} blendMode */
    getBlendModeName(blendMode) { return NAMES[blendMode] || ''; }

    /** @param {number} blendMode */
    getBlendModeLabel(blendMode) { return LABELS[blendMode] || ''; }
}

export { BlendMode, BlendOps };
