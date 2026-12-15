/* Copyright 2014, Blaise Tine. */

// A round brush's coverage mask, computed in plain arithmetic so that every browser gets the same
// bytes (Canvas2D anti-aliasing differs between engines, and two painters sharing a canvas must
// render each other's strokes identically).
//
// The mask of a brush `size` pixels wide is (size + 2)² bytes: a disc of radius size / 2 centred
// at (size / 2 + 1, size / 2 + 1), each pixel's coverage taken from 16 × 16 samples. Every value
// involved is a short binary fraction, so each distance is exact: a pixel whose farthest sample is
// inside is fully covered and one whose nearest sample is outside is empty, and only the rim's
// pixels are sampled one by one.

const S = 16;

/**
 * @param {number} size  the brush width in pixels (≥ 1)
 * @returns {Uint8Array} (size + 2)² coverage values, 0–255, row by row
 */
function discMask(size) {
    const width = size + 2;
    const radius = size / 2, c = radius + 1, r2 = radius * radius;
    const mask = new Uint8Array(width * width);
    // per pixel column (or row, by symmetry): the sample offsets' extreme squares
    const near = new Float64Array(width), far = new Float64Array(width);
    for (let x = 0; x < width; ++x) {
        let lo = Infinity, hi = 0;
        for (let s = 0; s < S; ++s) {
            const p = x + (s + 0.5) / S - c, q = p * p;
            if (q < lo) lo = q;
            if (q > hi) hi = q;
        }
        near[x] = lo;
        far[x] = hi;
    }
    const rows = new Float64Array(S);
    for (let y = 0; y < width; ++y) {
        for (let s = 0; s < S; ++s) {
            const p = y + (s + 0.5) / S - c;
            rows[s] = p * p;
        }
        for (let x = 0; x < width; ++x) {
            if (far[x] + far[y] <= r2) {
                mask[x + y * width] = 255;
            } else if (near[x] + near[y] <= r2) {
                let n = 0;
                for (let sy = 0; sy < S; ++sy) {
                    const qy = rows[sy];
                    for (let sx = 0; sx < S; ++sx) {
                        const px = x + (sx + 0.5) / S - c;
                        if (px * px + qy <= r2) n++;
                    }
                }
                mask[x + y * width] = Math.round((255 * n) / (S * S));
            }
        }
    }
    return mask;
}

// Shaped tips: a flat brush, a filbert, the side of a pencil's lead. A tip is `size` px wide across the
// stroke and thinner along it, and it turns with the stroke (the device steers it, see
// Device.__steerTip). Its mask has the disc's layout, so the dab code is the same for every tip: (size + 2)²
// bytes, centred at (size / 2 + 1, size / 2 + 1), each pixel's coverage from 16 × 16 samples.
//
// Directions are quantized to TIP_ANGLES over a half turn (each outline is symmetric under a half
// turn). Their cosines are literal constants, not Math.cos, so every browser builds the same bytes.
const Tip = Object.freeze({ ROUND: 0, FLAT: 1, FILBERT: 2, SIDE: 3 });

// Per tip: its outline (a rectangle, or an ellipse) and its thickness along the stroke over its width.
// Flat: square ends and corners; Filbert: a flat with a rounded end; Side: the long contact of a lead
// laid on the paper.
const TIP_SHAPES = [null, { rect: true, aspect: 0.3 }, { rect: false, aspect: 0.55 }, { rect: false, aspect: 0.35 }];

const TIP_ANGLES = 64;
const TIP_DOWN = 32;    // a stroke straight down the canvas: a tip that never moved (a tap) lies this way

// cos(kπ/64) for k = 0…32, as JavaScript prints Math.cos (the other quarter turn mirrors it)
const QUARTER_COS = [
    1, 0.9987954562051724, 0.9951847266721969, 0.989176509964781, 0.9807852804032304, 0.970031253194544,
    0.9569403357322088, 0.9415440651830208, 0.9238795325112867, 0.9039892931234433, 0.881921264348355,
    0.8577286100002721, 0.8314696123025452, 0.8032075314806449, 0.773010453362737, 0.7409511253549592,
    0.7071067811865476, 0.6715589548470184, 0.6343932841636455, 0.5956993044924335, 0.5555702330196023,
    0.5141027441932217, 0.4713967368259978, 0.4275550934302822, 0.38268343236508984,
    0.33688985339222005, 0.29028467725446233, 0.24298017990326398, 0.19509032201612833,
    0.14673047445536175, 0.09801714032956077, 0.049067674327418126, 0,
];

// The stroke direction of angle k (TIP_COS[k], TIP_SIN[k]), and its axis as a doubled angle (TIP_COS2,
// TIP_SIN2): opposite directions share an axis, so a brush scrubbing back and forth keeps its angle.
const TIP_COS = new Float64Array(TIP_ANGLES), TIP_SIN = new Float64Array(TIP_ANGLES);
const TIP_COS2 = new Float64Array(TIP_ANGLES), TIP_SIN2 = new Float64Array(TIP_ANGLES);
for (let k = 0; k < TIP_ANGLES; ++k) {
    const c = (k <= 32) ? QUARTER_COS[k] : -QUARTER_COS[64 - k];
    const s = (k <= 32) ? QUARTER_COS[32 - k] : QUARTER_COS[k - 32];
    TIP_COS[k] = c;
    TIP_SIN[k] = s;
    TIP_COS2[k] = c * c - s * s;
    TIP_SIN2[k] = 2 * c * s;
}

/** The angle nearest an axis given as a doubled angle (any length but 0). @param {number} ax @param {number} ay */
function tipAngle(ax, ay) {
    let best = 0, dot = -Infinity;
    for (let k = 0; k < TIP_ANGLES; ++k) {
        const d = ax * TIP_COS2[k] + ay * TIP_SIN2[k];
        if (d > dot) {
            dot = d;
            best = k;
        }
    }
    return best;
}

/**
 * A tip's half width (across the stroke) and half thickness (along it), in px. The thickness is at least
 * 2 px, so that dabs 1 px apart (up to √2 on a diagonal) still overlap.
 * @param {number} tip  @param {number} size
 */
function tipHalves(tip, size) {
    const a = size / 2;
    return { a, b: Math.min(a, Math.max(1, size * TIP_SHAPES[tip].aspect / 2)) };
}

/**
 * @param {number} tip   a Tip other than ROUND
 * @param {number} size  its width in px (≥ 1)
 * @param {number} k     its direction, 0…TIP_ANGLES − 1
 * @returns {Uint8Array} (size + 2)² coverage values, 0–255, row by row
 */
function tipMask(tip, size, k) {
    const width = size + 2, c0 = size / 2 + 1;
    const { a, b } = tipHalves(tip, size), rect = TIP_SHAPES[tip].rect;
    const a2 = a * a, b2 = b * b, ab2 = a2 * b2;
    const co = TIP_COS[k], si = TIP_SIN[k];
    // at (p, q) from the centre: u along the stroke (|u| ≤ b), v across it (|v| ≤ a)
    const inside = rect ? (p, q) => { const u = p * co + q * si, v = q * co - p * si; return u * u <= b2 && v * v <= a2; }
                        : (p, q) => { const u = p * co + q * si, v = q * co - p * si; return u * u * a2 + v * v * b2 <= ab2; };
    // a pixel's samples lie within ±e of its centre on each axis, so within ±h of it along u and v
    const e = (S - 1) / (2 * S), h = e * (Math.abs(co) + Math.abs(si)) + 1e-9;
    const mask = new Uint8Array(width * width);
    for (let y = 0; y < width; ++y) {
        const Y = y + 0.5 - c0;
        for (let x = 0; x < width; ++x) {
            const X = x + 0.5 - c0;
            const U = X * co + Y * si, V = Y * co - X * si;
            if (Math.abs(U) - h > b || Math.abs(V) - h > a) {
                continue;                               // every sample is beyond the outline's box
            }
            // the outline is convex: when the sample grid's corners are inside, every sample is
            if (inside(X - e, Y - e) && inside(X + e, Y - e) && inside(X - e, Y + e) && inside(X + e, Y + e)) {
                mask[x + y * width] = 255;
                continue;
            }
            let n = 0;
            for (let sy = 0; sy < S; ++sy) {
                const q = y + (sy + 0.5) / S - c0;
                for (let sx = 0; sx < S; ++sx) {
                    if (inside(x + (sx + 0.5) / S - c0, q)) n++;
                }
            }
            mask[x + y * width] = Math.round((255 * n) / (S * S));
        }
    }
    return mask;
}

export { discMask, Tip, TIP_SHAPES, TIP_ANGLES, TIP_DOWN, TIP_COS, TIP_SIN, tipAngle, tipHalves, tipMask };
