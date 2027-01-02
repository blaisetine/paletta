// @ts-check
/* Copyright 2012, Blaise Tine. */

// The brush's Blending, in brush widths: how far it travels before it takes on half the colour it crosses.
// 0 picks nothing up; above, the half-distance is 2^(5 - p/10) widths (32 near 0, 1 at 50, 1/32 at 100),
// so each 10 points halve it. A dab of s device px then takes t(s) = 1 - 2^(-1 / (h·s)) of each newly
// covered pixel's colour: the same blend, relative to the painting, at any brush size or screen density.
//
// Replays and other painters must paint the same pixels in any engine, and Math.pow / Math.exp may differ
// between them in the last bit: exp2 here uses only + - * / and Math.round, which IEEE fixes exactly.

// ln(2)^k / k!, k = 0…14: 2^f = Σ c_k f^k, to the last bit (2e-16) over |f| <= 0.5
const EXP2_C = [
    1,
    0.6931471805599453,
    0.24022650695910072,
    0.05550410866482158,
    0.009618129107628477,
    0.0013333558146428443,
    0.0001540353039338161,
    1.5252733804059841e-5,
    1.321548679014431e-6,
    1.01780860092397e-7,
    7.054911620801123e-9,
    4.4455382718708116e-10,
    2.5678435993488206e-11,
    1.3691488853904128e-12,
    6.778726354822545e-14,
];

/** 2^x, from basic IEEE operations only (the same bits in every engine). @param {number} x */
function exp2(x) {
    const n = Math.round(x), f = x - n;             // |f| <= 0.5, exact
    let p = EXP2_C[EXP2_C.length - 1];
    for (let k = EXP2_C.length - 2; k >= 0; --k) p = p * f + EXP2_C[k];
    for (let i = 0; i < n; ++i) p *= 2;             // exact scaling by powers of two
    for (let i = 0; i > n; --i) p *= 0.5;
    return p;
}

/** The half-distance, in brush widths, of Blending `p` (0 < p <= 100). @param {number} p */
function halfWidths(p) {
    return exp2(5 - p / 10);
}

/**
 * The pickup weight per newly covered pixel for each dab size 0…maxSize (device px) at Blending `p`
 * (index 0 unused). @param {number} p @param {number} maxSize @returns {Float64Array}
 */
function blendWeights(p, maxSize) {
    const w = new Float64Array(maxSize + 1);
    if (p > 0) {
        const perPx = exp2(p / 10 - 5);             // 1 / h
        for (let s = 1; s <= maxSize; ++s) w[s] = 1 - exp2(-perPx / s);
    }
    return w;
}

export { exp2, halfWidths, blendWeights };
