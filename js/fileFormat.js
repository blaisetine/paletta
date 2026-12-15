// @ts-check
// The container of every Paletta file (projectFile.js, recording/recordingFile.js), little-endian:
//   magic[4] · u8 version · sections, each u32 length · payload[length] · u32 crc32(payload)
// A reader takes its own magic at VERSION and nothing else. Compressed payloads are deflate-raw.

export const VERSION = 1;
export const MAGIC = { painting: 'PLTP', recording: 'PLTR', bundle: 'PLTB' };
const START = 5;

/** @typedef {Uint8Array<ArrayBuffer>} Bytes */
/**
 * What a reader reports errors as.
 * @typedef {{magic: string, noun: string, Error: new (message: string) => Error}} Kind
 */

/** @type {Uint32Array | null} */
let crcTable = null;

/** @param {Uint8Array} bytes @param {number} [crc] running value from a previous call */
export function crc32(bytes, crc) {
    if (!crcTable) {
        crcTable = new Uint32Array(256);
        for (let n = 0; n < 256; ++n) {
            let c = n;
            for (let k = 0; k < 8; ++k) c = (c & 1) ? (0xedb88320 ^ (c >>> 1)) : (c >>> 1);
            crcTable[n] = c >>> 0;
        }
    }
    let c = (crc === undefined) ? 0xffffffff : (crc ^ 0xffffffff);
    for (let i = 0, n = bytes.length; i < n; ++i) c = crcTable[(c ^ bytes[i]) & 0xff] ^ (c >>> 8);
    return (c ^ 0xffffffff) >>> 0;
}

export const utf8 = (/** @type {string} */ s) => new TextEncoder().encode(s);

/** The magic and the version. @param {string} magic @returns {Bytes} */
export function fileStart(magic) {
    const head = new Uint8Array(START);
    head.set(utf8(magic));
    head[4] = VERSION;
    return head;
}

/** @param {number} v @returns {Bytes} */
function u32(v) {
    const b = new Uint8Array(4);
    new DataView(b.buffer).setUint32(0, v >>> 0, true);
    return b;
}

/** @param {Bytes} payload @returns {Bytes[]} */
export function section(payload) {
    return [u32(payload.length), payload, u32(crc32(payload))];
}

/** The magic a file starts with ('' when shorter). @param {Blob} blob */
export async function readMagic(blob) {
    const b = new Uint8Array(await blob.slice(0, 4).arrayBuffer());
    return b.length === 4 ? String.fromCharCode(b[0], b[1], b[2], b[3]) : '';
}

/**
 * Throws unless `bytes` (at least the file's first 5) start with the kind's magic at VERSION.
 * @param {Uint8Array} bytes @param {Kind} kind
 */
function checkStart(bytes, kind) {
    const magic = bytes.length >= START ? String.fromCharCode(bytes[0], bytes[1], bytes[2], bytes[3]) : '';
    if (magic !== kind.magic) {
        throw new kind.Error('This file is not a Paletta ' + kind.noun + ', or it was made by another version of Paletta.');
    }
    if (bytes[4] !== VERSION) throw new kind.Error('This ' + kind.noun + ' was made by another version of Paletta.');
}

/** @param {Kind} kind @param {string} what */
export const damaged = (kind, what) => new kind.Error('The ' + kind.noun + ' is damaged: ' + what + '.');

/** Reads a file's sections in order, checking each one's bounds and checksum. */
export class SectionReader {
    /** @param {Bytes} bytes  the whole file @param {Kind} kind */
    constructor(bytes, kind) {
        checkStart(bytes, kind);
        this.bytes = bytes;
        this.kind = kind;
        this.view = new DataView(bytes.buffer, bytes.byteOffset, bytes.byteLength);
        this.at = START;
    }

    /**
     * The next section's payload range. @param {number} [max]  its largest valid length
     * @returns {{start: number, end: number}}
     */
    range(max) {
        const { bytes, view, at } = this;
        if (at + 4 > bytes.length) throw damaged(this.kind, 'it is cut short');
        const length = view.getUint32(at, true);
        if (max !== undefined && length > max) throw damaged(this.kind, 'its header is too large');
        const start = at + 4, end = start + length;
        if (end + 4 > bytes.length) throw damaged(this.kind, 'it is cut short');
        if (crc32(bytes.subarray(start, end)) !== view.getUint32(end, true)) throw damaged(this.kind, 'a checksum does not match');
        this.at = end + 4;
        return { start, end };
    }

    /** The next section's payload (a view). @param {number} [max] */
    next(max) {
        const { start, end } = this.range(max);
        return this.bytes.subarray(start, end);
    }

    /** Throws when bytes follow the last section. */
    end() {
        if (this.at !== this.bytes.length) throw damaged(this.kind, 'it has extra data at the end');
    }
}

/**
 * The section of `blob` at byte `at`, read alone (the rest of the file is not read).
 * @param {Blob} blob @param {number} at @param {Kind} kind @param {number} max  its largest valid length
 * @returns {Promise<{payload: Bytes, end: number}>}  end: where the next section starts
 */
export async function readSectionAt(blob, at, kind, max) {
    const head = new Uint8Array(await blob.slice(at, at + 4).arrayBuffer());
    if (head.length < 4) throw damaged(kind, 'it is cut short');
    const length = new DataView(head.buffer).getUint32(0, true);
    if (length > max) throw damaged(kind, 'its header is too large');
    if (at + 8 + length > blob.size) throw damaged(kind, 'it is cut short');
    const bytes = new Uint8Array(await blob.slice(at + 4, at + 8 + length).arrayBuffer());
    const payload = bytes.subarray(0, length);
    if (crc32(payload) !== new DataView(bytes.buffer).getUint32(length, true)) throw damaged(kind, 'a checksum does not match');
    return { payload, end: at + 8 + length };
}

/** @param {Blob} blob @param {Kind} kind @returns {Promise<number>} where the first section starts */
export async function checkBlobStart(blob, kind) {
    checkStart(new Uint8Array(await blob.slice(0, START).arrayBuffer()), kind);
    return START;
}

/** @param {Uint8Array} bytes @param {Kind} kind @param {string} what */
export function parseJSON(bytes, kind, what) {
    try {
        return JSON.parse(new TextDecoder('utf-8', { fatal: true }).decode(bytes));
    } catch {
        throw damaged(kind, 'its ' + what + ' cannot be read');
    }
}

/** @param {Bytes} bytes @returns {Promise<Bytes>} */
export async function deflate(bytes) {
    const stream = new Blob([bytes]).stream().pipeThrough(new CompressionStream('deflate-raw'));
    return new Uint8Array(await new Response(stream).arrayBuffer());
}

/**
 * Inflates into exactly `length` bytes, failing as soon as the data would exceed it (a hostile file must
 * not expand without bound). @param {Bytes} bytes @param {number} length @param {Kind} kind @param {string} what
 */
export async function inflate(bytes, length, kind, what) {
    const out = new Uint8Array(length);
    const reader = new Blob([bytes]).stream().pipeThrough(new DecompressionStream('deflate-raw')).getReader();
    let offset = 0;
    try {
        for (;;) {
            const { done, value } = await reader.read();
            if (done) break;
            if (offset + value.length > length) throw new Error('long');
            out.set(value, offset);
            offset += value.length;
        }
    } catch {
        throw damaged(kind, 'its ' + what + ' cannot be read');
    } finally {
        reader.releaseLock();
    }
    if (offset !== length) throw damaged(kind, 'its ' + what + ' cannot be read');
    return out;
}

/**
 * A compressor fed as data comes (or once at the end): what it holds meanwhile is the compressed size.
 */
export class Deflater {
    constructor() {
        this.length = 0;            // the bytes written, before compression
        const cs = new CompressionStream('deflate-raw');
        this.writer = cs.writable.getWriter();
        this.out = new Response(cs.readable).arrayBuffer();
        this.out.catch(() => {});
    }

    /** @param {Bytes} bytes  not changed afterwards */
    write(bytes) {
        if (!bytes.length) return;
        this.length += bytes.length;
        this.writer.write(bytes).catch(() => {});      // a failure shows at finish()
    }

    /** @returns {Promise<Bytes>} */
    async finish() {
        await this.writer.close();
        return new Uint8Array(await this.out);
    }
}

export const isInt = (/** @type {any} */ v, /** @type {number} */ lo, /** @type {number} */ hi) => Number.isSafeInteger(v) && v >= lo && v <= hi;
