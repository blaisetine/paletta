// @ts-check
// Compact, exact encodings for a recording's streams (recordingFile.js): numbers as varints and deltas,
// floats as columns of bytes, so that deflate finds what repeats. Every value reads back exactly.

/** @typedef {Uint8Array<ArrayBuffer>} Bytes */

const LIMIT = 2 ** 50;                  // the integers encoded (and their deltas, 2^51) stay exact through zigzag
const BLOCK = 4096;                     // floats shuffled per block: a column streams in pieces

export class CodecError extends Error {}

/** A growable byte buffer. */
export class ByteWriter {
    /** @param {number} [size] */
    constructor(size = 1 << 12) {
        /** @type {Bytes} */
        this.buf = new Uint8Array(size);
        this.length = 0;
    }

    /** @param {number} n */
    _room(n) {
        if (this.length + n <= this.buf.length) return;
        let size = this.buf.length * 2;
        while (size < this.length + n) size *= 2;
        const buf = new Uint8Array(size);
        buf.set(this.buf.subarray(0, this.length));
        this.buf = buf;
    }

    /** An unsigned integer below 2^53. @param {number} v */
    uvar(v) {
        this._room(8);
        const b = this.buf;
        while (v >= 128) {
            b[this.length++] = (v % 128) | 128;
            v = Math.floor(v / 128);
        }
        b[this.length++] = v;
    }

    /** A signed integer, |v| < 2^52 (zigzag). @param {number} v */
    svar(v) {
        this.uvar(v < 0 ? -2 * v - 1 : 2 * v);
    }

    /** @param {Uint8Array} bytes */
    bytes(bytes) {
        this._room(bytes.length);
        this.buf.set(bytes, this.length);
        this.length += bytes.length;
    }

    /** The bytes written (a view: copy before writing more). @returns {Bytes} */
    view() {
        return this.buf.subarray(0, this.length);
    }

    clear() {
        this.length = 0;
    }
}

export class ByteReader {
    /** @param {Uint8Array} bytes */
    constructor(bytes) {
        this.buf = bytes;
        this.pos = 0;
    }

    get done() { return this.pos >= this.buf.length; }

    uvar() {
        let v = 0, scale = 1, b;
        do {
            if (this.pos >= this.buf.length) throw new CodecError('cut short');
            b = this.buf[this.pos++];
            v += (b & 127) * scale;
            scale *= 128;
            if (scale > 2 ** 56) throw new CodecError('number too long');
        } while (b & 128);
        if (v >= 2 ** 53) throw new CodecError('number too large');
        return v;
    }

    svar() {
        const u = this.uvar();
        return (u % 2) ? -(u + 1) / 2 : u / 2;
    }
}

const isSmallInt = (/** @type {any} */ v) => Number.isInteger(v) && v > -LIMIT && v < LIMIT;

// ── a stroke's events (device.js StrokeEvent): [0 SAMPLE x y size opacity depth] [1 CLEAN v] [2 STATE a b c d e f g h] … ──

const FIELDS = [5, 1, 8];               // the numbers after each tag

/** Whether `events` is records of known tags holding integers (else it stays JSON). @param {any} events */
export function strokeEventsEncodable(events) {
    if (!Array.isArray(events)) return false;
    for (let i = 0; i < events.length;) {
        const n = Number.isInteger(events[i]) ? FIELDS[events[i]] : undefined;
        if (n === undefined || i + n >= events.length) return false;
        for (let j = i; j <= i + n; j++) if (!isSmallInt(events[j])) return false;
        i += 1 + n;
    }
    return true;
}

/**
 * Appends a stroke's events: their count, then per record its tag and numbers, a sample's x and y as
 * the change from the sample before. @param {ByteWriter} w @param {number[]} events  strokeEventsEncodable
 */
export function writeStrokeEvents(w, events) {
    w.uvar(events.length);
    let x = 0, y = 0;
    for (let i = 0; i < events.length;) {
        const tag = events[i];
        w.uvar(tag);
        if (tag === 0) {
            w.svar(events[i + 1] - x);
            w.svar(events[i + 2] - y);
            x = events[i + 1];
            y = events[i + 2];
            w.svar(events[i + 3]);
            w.svar(events[i + 4]);
            w.svar(events[i + 5]);
        } else {
            for (let j = 1; j <= FIELDS[tag]; j++) w.svar(events[i + j]);
        }
        i += 1 + FIELDS[tag];
    }
}

/** @param {ByteReader} r @returns {number[]} */
export function readStrokeEvents(r) {
    const n = r.uvar();
    if (n > r.buf.length * 4 + 16) throw new CodecError('stroke too long');
    const out = new Array(n);
    let x = 0, y = 0, i = 0;
    while (i < n) {
        const tag = r.uvar(), k = FIELDS[tag];
        if (k === undefined || i + 1 + k > n) throw new CodecError('bad stroke event');
        out[i] = tag;
        if (tag === 0) {
            x += r.svar();
            y += r.svar();
            out[i + 1] = x;
            out[i + 2] = y;
            out[i + 3] = r.svar();
            out[i + 4] = r.svar();
            out[i + 5] = r.svar();
        } else {
            for (let j = 1; j <= k; j++) out[i + j] = r.svar();
        }
        i += 1 + k;
    }
    return out;
}

// ── float columns: per block, a flag byte (8: doubles, 4: every value of the block is a float32 exactly), then
//    each value XORed with the one before and its bytes split into planes (byte 0 of every value, then byte 1…) ──

const f32 = new Float32Array(1);

/**
 * @param {Float64Array} values @param {number} [count]  how many (from the start)
 * @returns {Bytes}
 */
export function encodeFloats(values, count = values.length) {
    const blocks = Math.ceil(count / BLOCK);
    const out = new ByteWriter(blocks + count * 8);
    for (let start = 0; start < count; start += BLOCK) {
        const n = Math.min(BLOCK, count - start);
        let single = true;
        for (let i = start; i < start + n && single; i++) {
            f32[0] = values[i];
            if (f32[0] !== values[i]) single = false;           // NaN too: doubles keep its bits
        }
        const w = single ? 4 : 8;
        const src = single ? new Uint8Array(Float32Array.from(values.subarray(start, start + n)).buffer)
                           : new Uint8Array(values.buffer, values.byteOffset + start * 8, n * 8);
        out.uvar(w);
        out._room(n * w);
        const base = out.length, dst = out.buf;
        for (let i = 0; i < n; i++) {
            const at = i * w, prev = at - w;
            for (let b = 0; b < w; b++) dst[base + b * n + i] = prev < 0 ? src[at + b] : src[at + b] ^ src[prev + b];
        }
        out.length += n * w;
    }
    return out.view().slice();
}

/**
 * @param {Uint8Array} bytes @param {number} count  the values the column holds
 * @returns {Float64Array}
 */
export function decodeFloats(bytes, count) {
    const out = new Float64Array(count);
    let at = 0;
    for (let start = 0; start < count; start += BLOCK) {
        const n = Math.min(BLOCK, count - start);
        const w = bytes[at++];
        if ((w !== 4 && w !== 8) || at + n * w > bytes.length) throw new CodecError('float column');
        const raw = new Uint8Array(n * w);
        for (let i = 0; i < n; i++) {
            const o = i * w, prev = o - w;
            for (let b = 0; b < w; b++) {
                const v = bytes[at + b * n + i];
                raw[o + b] = prev < 0 ? v : v ^ raw[prev + b];
            }
        }
        out.set(w === 4 ? new Float32Array(raw.buffer) : new Float64Array(raw.buffer), start);
        at += n * w;
    }
    if (at !== bytes.length) throw new CodecError('float column length');
    return out;
}

// ── a brush footprint (device.js __footprint): float32 values, as their (little-endian) bytes ──

/** @param {ByteWriter} w @param {Float32Array} footprint */
export function encodeFootprint(w, footprint) {
    w.bytes(new Uint8Array(footprint.buffer, footprint.byteOffset, footprint.byteLength));
}

/** @param {ByteReader} r @param {number} count  its values @returns {Float32Array} */
export function decodeFootprint(r, count) {
    const n = count * 4;
    if (r.pos + n > r.buf.length) throw new CodecError('cut short');
    const out = new Float32Array(count);
    new Uint8Array(out.buffer).set(r.buf.subarray(r.pos, r.pos + n));
    r.pos += n;
    return out;
}

/** A growable Float64Array. */
export class FloatColumn {
    constructor(size = 1024) {
        this.values = new Float64Array(size);
        this.length = 0;
    }

    /** @param {number} v */
    push(v) {
        if (this.length === this.values.length) {
            const values = new Float64Array(this.values.length * 2);
            values.set(this.values);
            this.values = values;
        }
        this.values[this.length++] = v;
    }

    get(/** @type {number} */ i) { return this.values[i]; }
}

export { isSmallInt };
