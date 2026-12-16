// @ts-check
/* Copyright 2012, Blaise Tine. */

// The paper's tooth: a grain that the dry brush and the pencils catch on, fixed to the canvas (not to
// the brush), so that overlapping strokes find the same tooth, as on real paper, for every painter.
//
// It is a 256 × 256 tile of grain heights 0–255, made once with integer maths (Math.imul hashes, value
// noise with integer weights, ranks) so that every browser gets the same bytes, and repeated over the
// canvas. Each band of 256 rows is shifted sideways by GRAIN_STAGGER px, so that the repeat does not
// line up into a grid. The heights are ranks: each value 0–255 is held by exactly 256 pixels, so a
// threshold t covers t / 256 of the paper.
//
// A dab of opacity o (Q15, pressure already in it, in [0, 1] here) with grain amount A (0–100 %) lays,
// per pixel of grain height g,
//     o · (1 − A) + A · k · s(f, g)
// where s is 1 on the tooth the fill level f reaches (g below f · 256), 0 above it, ramping over a few
// dozen heights; k is how strongly the tooth reached takes the medium:
//   - paint (the brush) is opaque: f = o and k = 1. A dry brush covers the tooth it reaches fully and
//     leaves the rest bare; pressing harder reaches more of it.
//   - graphite (the pencil) builds up: f = √o and k = √o. A light touch leaves a light grey on the
//     tooth's peaks only; pressing harder fills more of it, darker.
// At full opacity everything is filled. Over the paper the mean stays o (k · f = o): grain moves the
// tone onto the tooth without lightening or darkening the stroke. A = 0 is the plain dab.
//
// f is a rounded or an integer square root, and the A · k · s terms come from a table per amount and
// medium (one row of 256 per fill level, made with + − × ÷ only), so a pixel costs a tile byte and a
// row entry: no Math.sqrt, pow or exp reaches a pixel.

const SIDE = 256;
const GRAIN_STAGGER = 97;           // px a band of 256 rows is shifted by, against the band above
// grain heights over which the tooth goes from filled to empty: crisp for paint, soft for graphite
const PAINT_RAMP = 64, GRAPHITE_RAMP = 128;
const FILLS = 257;                  // fill levels 0–256
// value noise octaves: [cell size in px, weight]: a fine tooth, a few px across, with a hint of clumps
const OCTAVES = [[1, 2], [2, 3], [4, 2], [8, 1]];

function hash(x, y, s) {
    var h = Math.imul(x, 0x27d4eb2d) ^ Math.imul(y, 0x165667b1) ^ Math.imul(s, 0x9e3779b1);
    h = Math.imul(h ^ (h >>> 15), 0x85ebca6b);
    h = Math.imul(h ^ (h >>> 13), 0xc2b2ae35);
    return (h ^ (h >>> 16)) & 0xff;
}

/** @type {Uint8Array | null} */
var tile = null;

/** The grain tile, 256 × 256 heights 0–255 (row by row), made on first use. @returns {Uint8Array} */
function grainTile() {
    if (tile) return tile;
    // value noise summed over the octaves, in integers: each octave's cell corners bilinearly weighted
    // by whole numbers, scaled to a common denominator (64², the largest cell's area times its weight)
    // (the sum stays below 2^23)
    var N = SIDE * SIDE;
    var raw = new Int32Array(N);
    for (var o = 0; o < OCTAVES.length; ++o) {
        var P = OCTAVES[o][0], n = SIDE / P, scale = OCTAVES[o][1] * (64 * 64 / (P * P));
        var lattice = new Int32Array(n * n);
        for (var k = 0; k < n * n; ++k) lattice[k] = hash(k % n, (k / n) | 0, o);
        for (var y = 0; y < SIDE; ++y) {
            var j = ((y / P) | 0) * n, fy = y % P, j1 = ((((y / P) | 0) + 1) % n) * n;
            for (var x = 0; x < SIDE; ++x) {
                var i = (x / P) | 0, fx = x % P, i1 = (i + 1) % n;
                var v = lattice[i + j] * (P - fx) * (P - fy) + lattice[i1 + j] * fx * (P - fy) +
                        lattice[i + j1] * (P - fx) * fy + lattice[i1 + j1] * fx * fy;
                raw[x + y * SIDE] += v * scale;
            }
        }
    }
    // ranks: the positions sorted by value, ties by position (a stable radix sort, 8 bits a pass)
    var order = new Int32Array(N), next = new Int32Array(N), count = new Int32Array(256);
    for (var p = 0; p < N; ++p) order[p] = p;
    for (var shift = 0; shift < 24; shift += 8) {
        count.fill(0);
        for (p = 0; p < N; ++p) count[(raw[p] >> shift) & 255]++;
        for (var b = 0, sum = 0; b < 256; ++b) { var c = count[b]; count[b] = sum; sum += c; }
        for (p = 0; p < N; ++p) { var q = order[p]; next[count[(raw[q] >> shift) & 255]++] = q; }
        var swap = order; order = next; next = swap;
    }
    var t = new Uint8Array(N);
    for (var r = 0; r < N; ++r) t[order[r]] = r >> 8;
    tile = t;
    return t;
}

/**
 * The fill level of a dab of opacity `o` (Q15, 0–32768), 0–256: for paint `o` in 256ths, rounded; for
 * graphite ⌊√(2·o)⌋, i.e. √(o / 32768) in 256ths, exact whatever Math.sqrt's last bit (the root is
 * corrected in integers). @param {number} o @param {boolean} paint
 */
function grainFill(o, paint) {
    if (paint) return (o + 64) >> 7;
    var n = 2 * o, t = Math.floor(Math.sqrt(n));
    while (t * t > n) --t;
    while ((t + 1) * (t + 1) <= n) ++t;
    return t;
}

/** @type {Map<number, Uint16Array>} */
var rowsByKey = new Map();

/**
 * The A · k · s(f, g) terms (Q15) for grain `amount` (percent) and paint or graphite: FILLS rows of 256,
 * the row of fill level t at t · 256, indexed by the grain height. Made on first use. @param {number} amount
 * @param {boolean} paint
 */
function grainRows(amount, paint) {
    var key = paint ? -1 - amount : amount;
    var rows = rowsByKey.get(key);
    if (rows) return rows;
    var ramp = paint ? PAINT_RAMP : GRAPHITE_RAMP;
    rows = new Uint16Array(FILLS * SIDE);
    for (var t = 0; t < FILLS; ++t) {
        // the ramp is centred on the threshold t and narrows near the ends to stay within the heights, so
        // that exactly t / 256 of the paper is filled (its two halves balance) and the tone is kept
        var w = Math.min(ramp, 2 * t, 2 * (SIDE - t));
        var k = paint ? SIDE : t;                       // the tooth's strength, in 256ths
        for (var g = 0; g < SIDE; ++g) {
            var s = (w > 0) ? (t - g - 0.5) / w + 0.5 : (g < t) ? 1 : 0;
            s = (s < 0) ? 0 : (s > 1) ? 1 : s;
            rows[t * SIDE + g] = Math.round(amount * 32768 * k * s / (100 * SIDE));
        }
    }
    if (rowsByKey.size >= 16) rowsByKey.clear();        // a few presets' amounts; a peer's odd ones are bounded
    rowsByKey.set(key, rows);
    return rows;
}

export { grainTile, grainFill, grainRows, SIDE as GRAIN_SIDE, GRAIN_STAGGER };
