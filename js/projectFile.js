// @ts-check
/* Copyright 2014, Blaise Tine. */

// Paletta project file.
//
// v1, little-endian, chunked like PNG so that later versions can add chunks old readers skip:
//   "PLTA"  u16 version  u16 flags
//   chunk*: type[4]  u32 length  payload[length]  u32 crc32(type ‖ payload)
// Chunks: META (UTF-8 JSON, first), THMB (PNG, optional), LAYR (one per layer, bottom to top), END.
// LAYR: u32 opacity (Q16) · u16 blendMode · u16 flags (1 visible, 2 locked) · u8 compression
//       (0 none, 1 deflate-raw) · u8 filter (0 none, 1 byte delta to the previous pixel) · u16 0 ·
//       u32 raw length · data. Pixels are the premultiplied Uint32 values, stored exactly.
//
// v0 (2014–Phase 1) is still read: a native-endian u32[10] header, the name, a PNG thumbnail and
// big-endian layer records.

import { Globals } from './settings.js';
import { BlendMode } from './rendering/blendOps.js';

const MAGIC = 0x41544c50;           // "PLTA" read as a little-endian u32
const VERSION = 1;
const LAYR_HEADER = 16;
// The app adds at most Globals.MAX_LAYERS; files may hold more (v0 had no cap and must re-save),
// up to this allocation guard.
const FILE_MAX_LAYERS = 4 * Globals.MAX_LAYERS;

const COMPRESS_NONE = 0, COMPRESS_DEFLATE = 1;
const FILTER_NONE = 0, FILTER_DELTA = 1;

class ProjectFileError extends Error {
    /** @param {string} message */
    constructor(message) {
        super(message);
        this.name = 'ProjectFileError';
    }
}

/**
 * @typedef {{opacity: number, blendMode: number, visible: boolean, locked: boolean, pixels: Uint32Array, id: number}} LayerData
 * @typedef {{name: string, width: number, height: number, bgColor: number, created: number, modified: number, layerIDs: number[] | null}} ProjectMeta
 * @typedef {{name: string, width: number, height: number, created: number, modified: number, thumb: Blob | null}} ProjectInfo
 * @typedef {Uint8Array<ArrayBuffer>} Bytes
 */

/** @type {Uint32Array | null} */
let crcTable = null;

/** @param {Uint8Array} bytes @param {number} [crc] running value from a previous call */
function crc32(bytes, crc) {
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

/** @param {string} type */
function typeBytes(type) {
    return new Uint8Array([type.charCodeAt(0), type.charCodeAt(1), type.charCodeAt(2), type.charCodeAt(3)]);
}

/** @param {string} type @param {Bytes[]} parts @returns {Bytes[]} */
function chunk(type, parts) {
    const t = typeBytes(type);
    let length = 0, crc = crc32(t);
    for (const p of parts) {
        length += p.length;
        crc = crc32(p, crc);
    }
    const head = new DataView(new ArrayBuffer(4));
    head.setUint32(0, length, true);
    const tail = new DataView(new ArrayBuffer(4));
    tail.setUint32(0, crc, true);
    return [t, new Uint8Array(head.buffer), ...parts, new Uint8Array(tail.buffer)];
}

/** @type {boolean | undefined} */
let deflateRaw;
// Chrome 80–102 have CompressionStream without 'deflate-raw': probe the format, not the class.
function hasCompression() {
    if (deflateRaw === undefined) {
        try {
            new CompressionStream('deflate-raw');
            new DecompressionStream('deflate-raw');
            deflateRaw = true;
        } catch {
            deflateRaw = false;
        }
    }
    return deflateRaw;
}

/** @param {Bytes} bytes @returns {Promise<Bytes>} */
async function deflate(bytes) {
    const stream = new Blob([bytes]).stream().pipeThrough(new CompressionStream('deflate-raw'));
    return new Uint8Array(await new Response(stream).arrayBuffer());
}

/**
 * Inflates into a buffer of exactly `length` bytes, failing as soon as the data would exceed it
 * (a hostile file must not expand without bound).
 * @param {Bytes} bytes @param {number} length
 */
async function inflate(bytes, length) {
    const out = new Uint8Array(length);
    const reader = new Blob([bytes]).stream().pipeThrough(new DecompressionStream('deflate-raw')).getReader();
    let offset = 0;
    try {
        for (;;) {
            const { done, value } = await reader.read();
            if (done) break;
            if (offset + value.length > length) throw new ProjectFileError('Layer data is larger than declared.');
            out.set(value, offset);
            offset += value.length;
        }
    } catch (e) {
        if (e instanceof ProjectFileError) throw e;
        throw new ProjectFileError('Layer data is corrupt.');
    } finally {
        reader.releaseLock();
    }
    if (offset !== length) throw new ProjectFileError('Layer data is shorter than declared.');
    return out;
}

/** In place: each byte minus the same channel of the previous pixel. @param {Uint8Array} b */
function deltaEncode(b) {
    for (let i = b.length - 1; i >= 4; --i) b[i] = (b[i] - b[i - 4]) & 0xff;
}

/** @param {Uint8Array} b */
function deltaDecode(b) {
    for (let i = 4, n = b.length; i < n; ++i) b[i] = (b[i] + b[i - 4]) & 0xff;
}

// Pixels and the v0 header are stored as the host's Uint32 bytes; every browser is little-endian.
const LITTLE_ENDIAN = new Uint8Array(new Uint32Array([1]).buffer)[0] === 1;
function assertLittleEndian() {
    if (!LITTLE_ENDIAN) throw new ProjectFileError('Big-endian hosts are not supported.');
}

/** @param {Uint32Array} pixels @returns {Bytes} */
const pixelBytes = (pixels) => /** @type {Bytes} */ (new Uint8Array(pixels.buffer, pixels.byteOffset, pixels.byteLength));

/**
 * @param {{name: string, width: number, height: number, bgColor: number, created?: number,
 *          layers: {opacity: number, blendMode: number, visible: boolean, locked: boolean, colorBuffer: Uint32Array, ID: number}[]}} project
 * @param {Blob | null} thumb PNG
 * @param {{compress?: boolean, filter?: boolean, owned?: boolean}} [options]  owned: the layers' buffers are a copy the encoder may change
 * @returns {Promise<Blob>}
 */
async function encodeProject(project, thumb, options = {}) {
    assertLittleEndian();
    const compress = options.compress !== false && hasCompression();
    const filter = options.filter !== false;
    const now = Date.now();
    /** @type {BlobPart[]} */
    const parts = [];

    const head = new DataView(new ArrayBuffer(8));
    head.setUint32(0, MAGIC, true);
    head.setUint16(4, VERSION, true);
    parts.push(head.buffer);

    const meta = { name: project.name, width: project.width, height: project.height, bgColor: project.bgColor >>> 0,
                   created: project.created || now, modified: now, app: 'paletta',
                   layerIDs: project.layers.map(l => l.ID >>> 0) };
    parts.push(...chunk('META', [new TextEncoder().encode(JSON.stringify(meta))]));
    if (thumb) {
        parts.push(...chunk('THMB', [new Uint8Array(await thumb.arrayBuffer())]));
    }

    for (const layer of project.layers) {
        let data = pixelBytes(layer.colorBuffer);
        if (filter) {
            if (!options.owned) data = data.slice();             // never filter the live layer
            deltaEncode(data);
        }
        if (compress) data = await deflate(data);
        const h = new DataView(new ArrayBuffer(LAYR_HEADER));
        h.setUint32(0, layer.opacity >>> 0, true);
        h.setUint16(4, layer.blendMode, true);
        h.setUint16(6, (layer.visible ? 1 : 0) | (layer.locked ? 2 : 0), true);
        h.setUint8(8, compress ? COMPRESS_DEFLATE : COMPRESS_NONE);
        h.setUint8(9, filter ? FILTER_DELTA : FILTER_NONE);
        h.setUint32(12, layer.colorBuffer.byteLength, true);
        parts.push(...chunk('LAYR', [new Uint8Array(h.buffer), data]));
    }
    parts.push(...chunk('END ', []));
    return new Blob(parts, { type: 'application/x-paletta' });
}

/** @param {any} meta @returns {ProjectMeta} */
function checkMeta(meta) {
    const dim = (/** @type {any} */ v, /** @type {number} */ max) => Number.isInteger(v) && v >= 1 && v <= max;
    if (!meta || typeof meta !== 'object' || !dim(meta.width, Globals.MAX_CANVAS_WIDTH) || !dim(meta.height, Globals.MAX_CANVAS_HEIGHT)
     || !Number.isInteger(meta.bgColor)) {
        throw new ProjectFileError('The painting header is invalid.');
    }
    const layerIDs = Array.isArray(meta.layerIDs) && meta.layerIDs.every(Number.isInteger)
        ? meta.layerIDs.map(v => v >>> 0) : null;
    return { name: String(meta.name ?? 'untitled'), width: meta.width, height: meta.height, bgColor: meta.bgColor >>> 0,
             created: Number(meta.created) || 0, modified: Number(meta.modified) || 0, layerIDs };
}

/**
 * Walks the chunks of a v1 file held in memory and checks bounds and CRCs.
 * @param {Bytes} bytes @param {(type: string, payload: Bytes) => (boolean | void)} visit return true to stop
 */
function walkChunks(bytes, visit) {
    const view = new DataView(bytes.buffer, bytes.byteOffset, bytes.byteLength);
    if (bytes.length < 8 || view.getUint32(0, true) !== MAGIC) throw new ProjectFileError('This is not a Paletta painting.');
    if (view.getUint16(4, true) > VERSION) throw new ProjectFileError('This painting was saved by a newer version of Paletta.');
    let offset = 8, first = true;
    for (;;) {
        if (offset + 12 > bytes.length) throw new ProjectFileError('The painting file is truncated.');
        const type = String.fromCharCode(bytes[offset], bytes[offset + 1], bytes[offset + 2], bytes[offset + 3]);
        const length = view.getUint32(offset + 4, true);
        if (length > bytes.length - offset - 12) throw new ProjectFileError('The painting file is truncated.');
        const payload = bytes.subarray(offset + 8, offset + 8 + length);
        const crc = view.getUint32(offset + 8 + length, true);
        if (crc32(payload, crc32(bytes.subarray(offset, offset + 4))) !== crc) throw new ProjectFileError('The painting file is corrupt.');
        if (first && type !== 'META') throw new ProjectFileError('The painting header is missing.');
        first = false;
        offset += 12 + length;
        if (type === 'END ') return;
        if (visit(type, payload)) return;
    }
}

/** @param {Bytes} payload */
function parseMeta(payload) {
    try {
        return checkMeta(JSON.parse(new TextDecoder().decode(payload)));
    } catch (e) {
        if (e instanceof ProjectFileError) throw e;
        throw new ProjectFileError('The painting header is invalid.');
    }
}

/** @param {number} opacity @param {number} blendMode */
function checkLayerProps(opacity, blendMode) {
    if (opacity > 0x10000 || blendMode >= BlendMode.MAXVALUE) throw new ProjectFileError('A layer has an invalid opacity or blend mode.');
}

/** @param {Bytes} payload @param {ProjectMeta} meta @returns {Promise<LayerData>} */
async function parseLayer(payload, meta) {
    if (payload.length < LAYR_HEADER) throw new ProjectFileError('A layer record is truncated.');
    const h = new DataView(payload.buffer, payload.byteOffset, LAYR_HEADER);
    const flags = h.getUint16(6, true), compression = h.getUint8(8), filter = h.getUint8(9);
    const rawLength = h.getUint32(12, true);
    if (rawLength !== meta.width * meta.height * 4) throw new ProjectFileError('A layer does not match the canvas size.');
    if (compression > COMPRESS_DEFLATE || filter > FILTER_DELTA) throw new ProjectFileError('A layer uses an unknown encoding.');
    checkLayerProps(h.getUint32(0, true), h.getUint16(4, true));
    const data = payload.subarray(LAYR_HEADER);
    let bytes;
    if (compression === COMPRESS_DEFLATE) {
        if (!hasCompression()) throw new ProjectFileError('This browser cannot read compressed paintings.');
        bytes = await inflate(data, rawLength);
    } else {
        if (data.length !== rawLength) throw new ProjectFileError('A layer does not match the canvas size.');
        bytes = data.slice();
    }
    if (filter === FILTER_DELTA) deltaDecode(bytes);
    return { opacity: h.getUint32(0, true), blendMode: h.getUint16(4, true), visible: !!(flags & 1), locked: !!(flags & 2),
             pixels: new Uint32Array(bytes.buffer, bytes.byteOffset, rawLength >> 2), id: 0 };
}

/**
 * @param {Blob} blob
 * @returns {Promise<{meta: ProjectMeta, layers: LayerData[], thumb: Blob | null, version: number}>}
 */
async function decodeProject(blob) {
    assertLittleEndian();
    if (blob.size < 8) throw new ProjectFileError('This is not a Paletta painting.');
    const bytes = new Uint8Array(await blob.arrayBuffer());
    if (new DataView(bytes.buffer).getUint32(0, true) === 0) return decodeV0(bytes);
    /** @type {ProjectMeta | null} */
    let meta = null;
    /** @type {Blob | null} */
    let thumb = null;
    /** @type {Bytes[]} */
    const layerPayloads = [];
    walkChunks(bytes, (type, payload) => {
        if (type === 'META') meta = parseMeta(payload);
        else if (type === 'THMB') thumb = new Blob([payload], { type: 'image/png' });
        else if (type === 'LAYR') {
            if (layerPayloads.length === FILE_MAX_LAYERS) throw new ProjectFileError('The painting has too many layers.');
            layerPayloads.push(payload);
        }
    });
    const m = /** @type {ProjectMeta} */ (/** @type {unknown} */ (meta));
    if (layerPayloads.length === 0) throw new ProjectFileError('The painting has no layers.');
    const layers = [];
    for (let i = 0; i < layerPayloads.length; i++) {
        const ld = await parseLayer(layerPayloads[i], m);
        ld.id = (m.layerIDs && i < m.layerIDs.length) ? m.layerIDs[i] : (Math.random() * 0x100000000) >>> 0;
        layers.push(ld);
    }
    return { meta: m, layers, thumb, version: VERSION };
}

/**
 * Reads what the gallery lists without decoding any layer.
 * @param {Blob} blob @returns {Promise<ProjectInfo>}
 */
async function readProjectInfo(blob) {
    if (blob.size < 8) throw new ProjectFileError('This is not a Paletta painting.');
    const head = new DataView(await blob.slice(0, 8).arrayBuffer());
    if (head.getUint32(0, true) === 0) return readInfoV0(blob);
    // META and THMB come first: read up to the first LAYR, one slice per chunk.
    /** @type {ProjectMeta | null} */
    let meta = null;
    /** @type {Blob | null} */
    let thumb = null;
    let offset = 8;
    const prefix = [new Uint8Array(head.buffer)];
    for (;;) {
        if (offset + 12 > blob.size) throw new ProjectFileError('The painting file is truncated.');
        const ch = new DataView(await blob.slice(offset, offset + 8).arrayBuffer());
        const type = String.fromCharCode(ch.getUint8(0), ch.getUint8(1), ch.getUint8(2), ch.getUint8(3));
        const length = ch.getUint32(4, true);
        if (type === 'LAYR' || type === 'END ') break;
        if (length > blob.size - offset - 12) throw new ProjectFileError('The painting file is truncated.');
        prefix.push(new Uint8Array(await blob.slice(offset, offset + 12 + length).arrayBuffer()));
        offset += 12 + length;
    }
    // reuse the full validator on the prefix, terminated by a synthetic END
    const end = chunk('END ', []);
    const total = prefix.reduce((n, p) => n + p.length, 0) + end.reduce((n, p) => n + p.length, 0);
    const bytes = new Uint8Array(total);
    let o = 0;
    for (const p of [...prefix, ...end]) { bytes.set(p, o); o += p.length; }
    walkChunks(bytes, (type, payload) => {
        if (type === 'META') meta = parseMeta(payload);
        else if (type === 'THMB') thumb = new Blob([payload], { type: 'image/png' });
    });
    const m = /** @type {ProjectMeta} */ (/** @type {unknown} */ (meta));
    return { name: m.name, width: m.width, height: m.height, created: m.created, modified: m.modified, thumb };
}

// --- v0 ---

/** @param {Uint32Array} h @param {number} size */
function checkV0Header(h, size) {
    const ok = h[1] >= 1 && h[1] <= Globals.MAX_CANVAS_WIDTH && h[2] >= 1 && h[2] <= Globals.MAX_CANVAS_HEIGHT
            && h[4] >= 1 && 40 <= h[6] && h[6] <= h[7] && h[7] <= h[8] && h[8] <= size;
    if (!ok) throw new ProjectFileError('The painting file is corrupt.');
}

/** @param {Uint32Array} h */
function v0Date(h) {
    const d = h[5];
    return new Date((d >>> 16) & 0xffff, (d >>> 8) & 0xff, d & 0xff).getTime();
}

/** @param {Bytes} bytes */
function decodeV0(bytes) {
    if (bytes.length < 40) throw new ProjectFileError('The painting file is truncated.');
    const h = new Uint32Array(bytes.slice(0, 40).buffer);
    checkV0Header(h, bytes.length);
    const width = h[1], height = h[2], numLayers = h[4];
    const pixelsPerLayer = width * height;
    if (h[8] - h[7] !== numLayers * (16 + 4 * pixelsPerLayer)) throw new ProjectFileError('The painting file is corrupt.');
    const date = v0Date(h);
    const meta = { name: new TextDecoder().decode(bytes.subarray(40, h[6])), width, height, bgColor: h[3] >>> 0,
                   created: date, modified: date, layerIDs: null };
    const layers = [];
    for (let l = 0, at = h[7]; l < numLayers; ++l) {
        const rec = new DataView(bytes.buffer, bytes.byteOffset + at, 16);
        checkLayerProps(rec.getUint32(8), rec.getUint32(12));
        const pixels = new Uint32Array(bytes.slice(at + 16, at + 16 + 4 * pixelsPerLayer).buffer);
        for (let i = 0; i < pixels.length; ++i) {                // big-endian on disk
            const v = pixels[i];
            pixels[i] = ((v >>> 24) | ((v >>> 8) & 0xff00) | ((v << 8) & 0xff0000) | (v << 24)) >>> 0;
        }
        layers.push({ visible: !!rec.getUint32(0), locked: !!rec.getUint32(4), opacity: rec.getUint32(8), blendMode: rec.getUint32(12), pixels,
                      id: (Math.random() * 0x100000000) >>> 0 });
        at += 16 + 4 * pixelsPerLayer;
    }
    return { meta, layers, thumb: new Blob([bytes.subarray(h[6], h[7])], { type: 'image/png' }), version: 0 };
}

/** @param {Blob} blob @returns {Promise<ProjectInfo>} */
async function readInfoV0(blob) {
    if (blob.size < 40) throw new ProjectFileError('The painting file is truncated.');
    const h = new Uint32Array(await blob.slice(0, 40).arrayBuffer());
    checkV0Header(h, blob.size);
    const name = new TextDecoder().decode(await blob.slice(40, h[6]).arrayBuffer());
    return { name, width: h[1], height: h[2], created: v0Date(h), modified: v0Date(h), thumb: blob.slice(h[6], h[7], 'image/png') };
}

export { encodeProject, decodeProject, readProjectInfo, ProjectFileError, crc32 };
