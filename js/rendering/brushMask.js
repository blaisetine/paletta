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

export { discMask };
