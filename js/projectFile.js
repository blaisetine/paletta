// @ts-check
/* Copyright 2012, Blaise Tine. */

// Paletta painting file (.paletta): the container of fileFormat.js with magic "PLTP", three kinds of section:
//   1. header, UTF-8 JSON {name, width, height, bgColor, paper: {surface, texture}, created, modified,
//      layers: [{id, opacity, blendMode, visible, locked}, …]}: bgColor the paper's colour, paper its surface
//      (rendering/surface.js) and texture in percent; layers bottom to top, opacity in Q16
//   2. the thumbnail (PNG), empty when there is none
//   3. one per layer, in the header's order: its premultiplied Uint32 pixels, stored exactly, each byte
//      minus the same channel of the previous pixel, deflate-raw

import { Globals } from './settings.js';
import { BlendMode } from './rendering/blendOps.js';
import { isPaper } from './rendering/surface.js';
import { MAGIC, fileStart, section, utf8, deflate, inflate, damaged, parseJSON, isInt, SectionReader,
         checkBlobStart, readSectionAt } from './fileFormat.js';

const MAX_HEADER = 1 << 20;

class ProjectFileError extends Error {
    /** @param {string} message */
    constructor(message) {
        super(message);
        this.name = 'ProjectFileError';
    }
}

/** @type {import('./fileFormat.js').Kind} */
const KIND = { magic: MAGIC.painting, noun: 'painting', Error: ProjectFileError };

/**
 * @typedef {{opacity: number, blendMode: number, visible: boolean, locked: boolean, pixels: Uint32Array, id: number}} LayerData
 * @typedef {import('./rendering/surface.js').Paper} Paper
 * @typedef {{name: string, width: number, height: number, bgColor: number, paper: Paper, created: number, modified: number}} ProjectMeta
 * @typedef {{name: string, width: number, height: number, created: number, modified: number, thumb: Blob | null}} ProjectInfo
 * @typedef {{id: number, opacity: number, blendMode: number, visible: boolean, locked: boolean}} LayerHeader
 * @typedef {Uint8Array<ArrayBuffer>} Bytes
 */

/** In place: each byte minus the same channel of the previous pixel. @param {Uint8Array} b */
function deltaEncode(b) {
    for (let i = b.length - 1; i >= 4; --i) b[i] = (b[i] - b[i - 4]) & 0xff;
}

/** @param {Uint8Array} b */
function deltaDecode(b) {
    for (let i = 4, n = b.length; i < n; ++i) b[i] = (b[i] + b[i - 4]) & 0xff;
}

// Pixels are stored as the host's Uint32 bytes; every browser is little-endian.
const LITTLE_ENDIAN = new Uint8Array(new Uint32Array([1]).buffer)[0] === 1;
function assertLittleEndian() {
    if (!LITTLE_ENDIAN) throw new ProjectFileError('Big-endian hosts are not supported.');
}

/** @param {Uint32Array} pixels @returns {Bytes} */
const pixelBytes = (pixels) => /** @type {Bytes} */ (new Uint8Array(pixels.buffer, pixels.byteOffset, pixels.byteLength));

/**
 * @param {{name: string, width: number, height: number, bgColor: number, paper: Paper, created?: number,
 *          layers: {opacity: number, blendMode: number, visible: boolean, locked: boolean, colorBuffer: Uint32Array, ID: number}[]}} project
 * @param {Blob | null} thumb PNG
 * @param {{owned?: boolean}} [options]  owned: the layers' buffers are a copy the encoder may change
 * @returns {Promise<Blob>}
 */
async function encodeProject(project, thumb, options = {}) {
    assertLittleEndian();
    const now = Date.now();
    const header = {
        name: project.name, width: project.width, height: project.height, bgColor: project.bgColor >>> 0,
        paper: { surface: project.paper.surface, texture: project.paper.texture },
        created: project.created || now, modified: now,
        layers: project.layers.map((l) => ({ id: l.ID >>> 0, opacity: l.opacity >>> 0, blendMode: l.blendMode,
                                            visible: !!l.visible, locked: !!l.locked })),
    };
    /** @type {BlobPart[]} */
    const parts = [fileStart(KIND.magic), ...section(utf8(JSON.stringify(header))),
                   ...section(thumb ? new Uint8Array(await thumb.arrayBuffer()) : new Uint8Array(0))];
    for (const layer of project.layers) {
        const data = options.owned ? pixelBytes(layer.colorBuffer) : pixelBytes(layer.colorBuffer).slice();  // never filter the live layer
        deltaEncode(data);
        parts.push(...section(await deflate(data)));
    }
    return new Blob(parts, { type: 'application/x-paletta' });
}

/** @param {any} h @returns {ProjectMeta & {layers: LayerHeader[]}} */
function checkHeader(h) {
    const time = (/** @type {any} */ v) => typeof v === 'number' && Number.isFinite(v) && v >= 0;
    const layer = (/** @type {any} */ l) => l && typeof l === 'object' && isInt(l.id, 0, 0xffffffff) && isInt(l.opacity, 0, 0x10000) &&
        isInt(l.blendMode, 0, BlendMode.MAXVALUE - 1) && typeof l.visible === 'boolean' && typeof l.locked === 'boolean';
    const ok = h && typeof h === 'object' && typeof h.name === 'string' &&
               isInt(h.width, 1, Globals.MAX_CANVAS_WIDTH) && isInt(h.height, 1, Globals.MAX_CANVAS_HEIGHT) &&
               isInt(h.bgColor, 0, 0xffffffff) && isPaper(h.paper) && time(h.created) && time(h.modified) &&
               Array.isArray(h.layers) && h.layers.length >= 1 && h.layers.length <= Globals.MAX_LAYERS && h.layers.every(layer);
    if (!ok) throw damaged(KIND, 'its header is invalid');
    return { name: h.name, width: h.width, height: h.height, bgColor: h.bgColor,
             paper: { surface: h.paper.surface, texture: h.paper.texture }, created: h.created, modified: h.modified,
             layers: h.layers.map((/** @type {any} */ l) => ({ id: l.id, opacity: l.opacity, blendMode: l.blendMode, visible: l.visible, locked: l.locked })) };
}

/**
 * @param {Blob} blob
 * @returns {Promise<{meta: ProjectMeta, layers: LayerData[], thumb: Blob | null}>}
 */
async function decodeProject(blob) {
    assertLittleEndian();
    const r = new SectionReader(new Uint8Array(await blob.arrayBuffer()), KIND);
    const { layers: heads, ...meta } = checkHeader(parseJSON(r.next(MAX_HEADER), KIND, 'header'));
    const png = r.next();
    const thumb = png.length ? new Blob([png], { type: 'image/png' }) : null;
    const payloads = heads.map(() => r.next());
    r.end();
    const length = meta.width * meta.height * 4;
    const layers = [];
    for (let i = 0; i < heads.length; i++) {
        const bytes = await inflate(payloads[i], length, KIND, 'layers');
        deltaDecode(bytes);
        layers.push({ ...heads[i], pixels: new Uint32Array(bytes.buffer, bytes.byteOffset, length >> 2) });
    }
    return { meta, layers, thumb };
}

/**
 * What the gallery lists: the header and the thumbnail, without reading any layer.
 * @param {Blob} blob @returns {Promise<ProjectInfo>}
 */
async function readProjectInfo(blob) {
    const head = await readSectionAt(blob, await checkBlobStart(blob, KIND), KIND, MAX_HEADER);
    const m = checkHeader(parseJSON(head.payload, KIND, 'header'));
    const png = (await readSectionAt(blob, head.end, KIND, blob.size)).payload;
    return { name: m.name, width: m.width, height: m.height, created: m.created, modified: m.modified,
             thumb: png.length ? new Blob([png], { type: 'image/png' }) : null };
}

export { encodeProject, decodeProject, readProjectInfo, ProjectFileError };
