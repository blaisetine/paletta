// @ts-check
// Paletta recording file (.paletta-rec): a painting's events, not video.
//
// Little-endian:
//   "PREC"  u16 version
//   sections, in order: u32 length · payload[length] · u32 crc32(payload)
//     1. header, UTF-8 JSON {name, width, height, duration, audioType, created, opCount}
//        version 2 adds {ops: {encoding, length}, events: {count, encoding, length}, viewport?, start?, finalHash?,
//        solo?}: finalHash is
//        the picture's hash at the end (canvas.js pictureHash), what a replay of the input must paint
//     2. the initial project (a .paletta project file)
//     3. the operations, UTF-8 JSON [{t, op}, …]: op in wire form (canvas.js), t in ms since the start;
//        (version 2) deflate-raw compressed when header.ops.encoding says so (length: the JSON's byte length)
//     4. the audio (MediaRecorder output, type header.audioType), empty when there is none
//     5. (version 2) the events: UTF-8 JSON [[t, kind, …], …], deflate-raw compressed when
//        header.events.encoding says so (length: the JSON's byte length). What the painter did, beside
//        what it made: the view, the toolbar and the raw input (eventCapture.js has the kinds).
// Version 1 files (four sections, no events) are still read.
//
// Version 3 is a bundle of recordings, one file to share or keep:
//   1. header, UTF-8 JSON {name, width, height, created, duration, segments: [{duration, continues}], painting}
//   2. one section per segment: a whole version 1 or 2 file. A painting recorded in several sittings has a
//      segment per sitting; `continues` says it starts on the picture the one before ended on (else the
//      painting changed in between, unrecorded: the player shows a cut)
//   3. when header.painting, the painting as it is now (a .paletta project file)

import { crc32 } from '../projectFile.js';

const MAGIC = 'PREC';
const VERSION = 2;
const BUNDLE = 3;
const SECTIONS = { 1: 4, 2: 5 };
const MAX_SEGMENTS = 1 << 16;
const MAX_HEADER = 1 << 20;
const MAX_SECTION_BYTES = 1 << 30;      // a compressed section's JSON
const MAX_SIDE = 1 << 14;

class RecordingFileError extends Error {
    /** @param {string} message */
    constructor(message) {
        super(message);
        this.name = 'RecordingFileError';
    }
}

/**
 * @typedef {{name: string, width: number, height: number, duration: number, audioType: string,
 *            created: number, opCount: number, version: number, eventCount: number,
 *            viewport: {w: number, h: number, dpr: number} | null, start: any, finalHash: number | null, solo: boolean}} RecordingHeader
 * @typedef {{t: number, op: any}} RecordedOp
 * @typedef {any[]} RecordedEvent  [t, kind, …]
 * @typedef {{header: RecordingHeader, project: Blob, ops: RecordedOp[], audio: Blob | null, events: RecordedEvent[]}} Recording
 * @typedef {Uint8Array<ArrayBuffer>} Bytes
 * @typedef {{name: string, width: number, height: number, created: number, duration: number, version: number,
 *            audioType: string, segments: {duration: number, continues: boolean}[], painting: boolean}} BundleHeader
 */

/** @type {boolean | undefined} */
let deflateRaw;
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
 * Inflates into exactly `length` bytes, failing as soon as the data would exceed it.
 * @param {Bytes} bytes @param {number} length @param {string} what  the section, for the error
 */
async function inflate(bytes, length, what) {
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
        throw new RecordingFileError('The recording is damaged: its ' + what + ' cannot be read.');
    } finally {
        reader.releaseLock();
    }
    if (offset !== length) throw new RecordingFileError('The recording is damaged: its ' + what + ' cannot be read.');
    return out;
}

/** @param {number} v @returns {Bytes} */
function u32(v) {
    const b = new Uint8Array(4);
    new DataView(b.buffer).setUint32(0, v >>> 0, true);
    return b;
}

/** @param {Bytes} payload @returns {Bytes[]} */
function section(payload) {
    return [u32(payload.length), payload, u32(crc32(payload))];
}

/** The magic and the version. @param {number} version @returns {Bytes} */
function fileStart(version) {
    const head = new Uint8Array(6);
    head.set(new TextEncoder().encode(MAGIC));
    new DataView(head.buffer).setUint16(4, version, true);
    return head;
}

/** @param {Blob} blob @returns {Promise<Bytes>} */
async function bytesOf(blob) {
    return new Uint8Array(await blob.arrayBuffer());
}

class RecordingWriter {
    /** @param {{name: string, width: number, height: number, audio?: boolean}} options */
    constructor({ name, width, height, audio = false }) {
        this.name = name || 'Recording';
        this.width = width;
        this.height = height;
        this.audio = !!audio;
        /** @type {Blob | null} */
        this.project = null;
        this.created = Date.now();
        /** @type {string[]} */
        this._ops = [];
        this._lastT = 0;
        /** @type {RecordedEvent[]} */
        this._events = [];
        this._meta = {};
    }

    /**
     * What the painter did, beside the operations: [t, kind, …] in time order (a time never goes back).
     * @param {RecordedEvent[]} events
     */
    setEvents(events) {
        let last = 0;
        this._events = events.map((e) => {
            last = Math.max(last, Math.round(Number(e[0])) || 0);
            return [last, ...e.slice(1)];
        });
    }

    /** @param {{viewport?: {w: number, h: number, dpr: number}, start?: any, finalHash?: number, solo?: boolean}} meta */
    setMeta(meta) {
        this._meta = { ...this._meta, ...meta };
    }

    get opCount() {
        return this._ops.length;
    }

    /**
     * The canonical document at the start. May come after the first operations (the start's 'mark' is
     * numbered before the project is encoded): they are kept.
     * @param {Blob} projectBlob
     */
    start(projectBlob) {
        this.project = projectBlob;
    }

    /**
     * Serialized at once: later changes to the op object do not reach the recording.
     * @param {any} wireOp a numbered operation in wire form @param {number} t ms since the start
     */
    addOp(wireOp, t) {
        const at = Math.max(this._lastT, Math.round(Number(t)) || 0);    // times never go back
        this._lastT = at;
        this._ops.push(JSON.stringify({ t: at, op: wireOp }));
    }

    /**
     * @param {{audioBlob?: Blob | null, audioType?: string, duration?: number}} [options]
     * @returns {Promise<Blob>}
     */
    async finish({ audioBlob = null, audioType = '', duration = 0 } = {}) {
        if (!this.project) throw new Error('RecordingWriter: start() first');
        const audio = (this.audio && audioBlob && audioBlob.size) ? audioBlob : null;
        const enc = new TextEncoder();
        const eventsJSON = enc.encode(JSON.stringify(this._events));
        const opsJSON = enc.encode('[' + this._ops.join(',') + ']');
        const compress = hasCompression();
        const events = compress ? await deflate(eventsJSON) : eventsJSON;
        const ops = compress ? await deflate(opsJSON) : opsJSON;
        const encoding = compress ? 'deflate-raw' : 'json';
        const lastEvent = this._events.length ? this._events[this._events.length - 1][0] : 0;
        const header = {
            name: this.name, width: this.width, height: this.height,
            duration: Math.max(Math.round(Number(duration)) || 0, this._lastT, lastEvent),
            audioType: audio ? (audioType || audio.type || '') : '',
            created: this.created, opCount: this._ops.length,
            ops: { encoding, length: opsJSON.length },
            events: { count: this._events.length, encoding, length: eventsJSON.length },
            ...this._meta,
        };
        const parts = [
            fileStart(VERSION),
            ...section(enc.encode(JSON.stringify(header))),
            ...section(new Uint8Array(await this.project.arrayBuffer())),
            ...section(ops),
            ...section(audio ? new Uint8Array(await audio.arrayBuffer()) : new Uint8Array(0)),
            ...section(events),
        ];
        return new Blob(parts, { type: 'application/x-paletta-recording' });
    }
}

/** @param {Bytes} bytes @returns {number} the version */
function checkStart(bytes) {
    if (bytes.length < 6) throw new RecordingFileError('This is not a Paletta recording: the file is too short.');
    if (String.fromCharCode(bytes[0], bytes[1], bytes[2], bytes[3]) !== MAGIC) {
        throw new RecordingFileError('This is not a Paletta recording.');
    }
    const version = new DataView(bytes.buffer, bytes.byteOffset).getUint16(4, true);
    if (version > BUNDLE) throw new RecordingFileError('This recording was made by a newer version of Paletta.');
    if (!SECTIONS[version] && version !== BUNDLE) throw new RecordingFileError('This recording version (' + version + ') is not supported.');
    return version;
}

/**
 * Reads the section at `at`. @param {Bytes} bytes @param {number} at @param {number} [max]
 * @returns {{start: number, end: number}} the payload's byte range
 */
function readSection(bytes, at, max) {
    if (at + 4 > bytes.length) throw new RecordingFileError('The recording is damaged: it is cut short.');
    const view = new DataView(bytes.buffer, bytes.byteOffset);
    const length = view.getUint32(at, true);
    if (max !== undefined && length > max) throw new RecordingFileError('The recording is damaged: its header is too large.');
    const start = at + 4, end = start + length;
    if (end + 4 > bytes.length) throw new RecordingFileError('The recording is damaged: it is cut short.');
    if (crc32(bytes.subarray(start, end)) !== view.getUint32(end, true)) {
        throw new RecordingFileError('The recording is damaged: a checksum does not match.');
    }
    return { start, end };
}

/** @param {Bytes} bytes @param {string} what */
function parseJSON(bytes, what) {
    try {
        return JSON.parse(new TextDecoder('utf-8', { fatal: true }).decode(bytes));
    } catch {
        throw new RecordingFileError('The recording is damaged: its ' + what + ' cannot be read.');
    }
}

const isInt = (/** @type {any} */ v, /** @type {number} */ lo, /** @type {number} */ hi) => Number.isSafeInteger(v) && v >= lo && v <= hi;

/** @param {any} h @param {number} version @returns {RecordingHeader} */
function checkHeader(h, version) {
    const ok = h && typeof h === 'object' && typeof h.name === 'string' &&
               isInt(h.width, 1, MAX_SIDE) && isInt(h.height, 1, MAX_SIDE) &&
               typeof h.duration === 'number' && h.duration >= 0 && Number.isFinite(h.duration) &&
               typeof h.audioType === 'string' && typeof h.created === 'number' &&
               isInt(h.opCount, 0, Number.MAX_SAFE_INTEGER);
    const coded = (/** @type {any} */ c) => c && typeof c === 'object' && (c.encoding === 'json' || c.encoding === 'deflate-raw') &&
                                            isInt(c.length, 0, MAX_SECTION_BYTES);
    const ev = h && h.events, op = h && h.ops;
    const evOk = version < 2 || (coded(ev) && isInt(ev.count, 0, Number.MAX_SAFE_INTEGER) && coded(op));
    if (!ok || !evOk) throw new RecordingFileError('The recording is damaged: its header is invalid.');
    const vp = h.viewport;
    const viewport = vp && isInt(vp.w, 1, MAX_SIDE) && isInt(vp.h, 1, MAX_SIDE) && typeof vp.dpr === 'number' && vp.dpr > 0
        ? { w: vp.w, h: vp.h, dpr: vp.dpr } : null;
    return { name: h.name, width: h.width, height: h.height, duration: h.duration, audioType: h.audioType,
             created: h.created, opCount: h.opCount, version, eventCount: version < 2 ? 0 : ev.count, viewport,
             start: (h.start && typeof h.start === 'object') ? h.start : null,
             finalHash: Number.isSafeInteger(h.finalHash) ? h.finalHash : null, solo: h.solo === true,
             ...(version < 2 ? {} : { _events: { encoding: ev.encoding, length: ev.length },
                                      _ops: { encoding: op.encoding, length: op.length } }) };
}

/** @param {any} h @returns {BundleHeader} */
function checkBundleHeader(h) {
    const time = (/** @type {any} */ v) => typeof v === 'number' && Number.isFinite(v) && v >= 0;
    const segs = h && h.segments;
    const ok = h && typeof h === 'object' && typeof h.name === 'string' &&
               isInt(h.width, 1, MAX_SIDE) && isInt(h.height, 1, MAX_SIDE) && typeof h.created === 'number' &&
               time(h.duration) && typeof h.painting === 'boolean' &&
               Array.isArray(segs) && segs.length >= 1 && segs.length <= MAX_SEGMENTS &&
               segs.every((/** @type {any} */ s, /** @type {number} */ i) => s && time(s.duration) && typeof s.continues === 'boolean' && !(i === 0 && s.continues));
    if (!ok) throw new RecordingFileError('The recording is damaged: its header is invalid.');
    return { name: h.name, width: h.width, height: h.height, created: h.created, duration: h.duration, version: BUNDLE,
             audioType: '', segments: segs.map((/** @type {any} */ s) => ({ duration: s.duration, continues: s.continues })),
             painting: h.painting };
}

/**
 * The header only: reads the first bytes of the file, not the whole of it. A bundle (version 3) has its
 * own header (BundleHeader).
 * @param {Blob} blob @returns {Promise<any>} RecordingHeader, or BundleHeader
 */
async function readRecordingInfo(blob) {
    const start = new Uint8Array(await blob.slice(0, 10).arrayBuffer());
    const version = checkStart(start);
    if (start.length < 10) throw new RecordingFileError('The recording is damaged: it is cut short.');
    const length = new DataView(start.buffer).getUint32(6, true);
    if (length > MAX_HEADER || 10 + length + 4 > blob.size) {
        throw new RecordingFileError(length > MAX_HEADER ? 'The recording is damaged: its header is too large.'
                                                         : 'The recording is damaged: it is cut short.');
    }
    const bytes = new Uint8Array(await blob.slice(0, 10 + length + 4).arrayBuffer());
    const s = readSection(bytes, 6, MAX_HEADER);
    const json = parseJSON(bytes.subarray(s.start, s.end), 'header');
    if (version === BUNDLE) return checkBundleHeader(json);
    const header = /** @type {any} */ (checkHeader(json, version));
    delete header._events;
    delete header._ops;
    return header;
}

/**
 * One file for a painting's recordings (its sittings, in order), and the painting with them when given.
 * @param {{name?: string, width?: number, height?: number, created?: number}} meta  the first segment's by default
 * @param {{blob: Blob, continues?: boolean}[]} segments  version 1 or 2 files
 * @param {Blob | null} [painting]  a .paletta project file
 * @returns {Promise<Blob>}
 */
async function writeRecordingBundle(meta, segments, painting = null) {
    if (!segments.length || segments.length > MAX_SEGMENTS) throw new Error('writeRecordingBundle: 1 to ' + MAX_SEGMENTS + ' segments');
    const infos = await Promise.all(segments.map((s) => readRecordingInfo(s.blob)));
    if (infos.some((i) => i.version === BUNDLE)) throw new Error('writeRecordingBundle: a segment is a bundle');
    const first = infos[0];
    const header = {
        name: meta.name || first.name, width: meta.width || first.width, height: meta.height || first.height,
        created: meta.created || first.created,
        duration: infos.reduce((n, i) => n + i.duration, 0),
        segments: infos.map((i, k) => ({ duration: i.duration, continues: k > 0 && !!segments[k].continues })),
        painting: !!painting,
    };
    const parts = [fileStart(BUNDLE), ...section(new TextEncoder().encode(JSON.stringify(header)))];
    for (const s of segments) parts.push(...section(await bytesOf(s.blob)));
    if (painting) parts.push(...section(await bytesOf(painting)));
    return new Blob(parts, { type: 'application/x-paletta-recording' });
}

/**
 * Any recording file, split: its segments (one for a version 1 or 2 file, the file itself) and the
 * painting a bundle carries. Checks the bundle's checksums; a segment is read (and checked) by readRecording.
 * @param {Blob} blob
 * @returns {Promise<{info: any, segments: {blob: Blob, duration: number, continues: boolean}[], painting: Blob | null}>}
 */
async function readRecordingFile(blob) {
    const info = await readRecordingInfo(blob);
    if (info.version !== BUNDLE) return { info, segments: [{ blob, duration: info.duration, continues: false }], painting: null };
    const bytes = await bytesOf(blob);
    let at = readSection(bytes, 6, MAX_HEADER).end + 4;
    const segments = [];
    for (const s of info.segments) {
        const r = readSection(bytes, at);
        if (checkStart(bytes.subarray(r.start, r.end)) === BUNDLE) throw new RecordingFileError('The recording is damaged: a part of it is invalid.');
        segments.push({ blob: blob.slice(r.start, r.end, 'application/x-paletta-recording'), duration: s.duration, continues: s.continues });
        at = r.end + 4;
    }
    let painting = null;
    if (info.painting) {
        const r = readSection(bytes, at);
        painting = blob.slice(r.start, r.end, 'application/octet-stream');
        at = r.end + 4;
    }
    if (at !== bytes.length) throw new RecordingFileError('The recording is damaged: it has extra data at the end.');
    return { info, segments, painting };
}

/**
 * Reads and checks the whole file (one recording: version 1 or 2; readRecordingFile splits a bundle).
 * Rejects with a RecordingFileError whose message can be shown.
 * @param {Blob} blob @returns {Promise<Recording>}
 */
async function readRecording(blob) {
    const bytes = new Uint8Array(await blob.arrayBuffer());
    const version = checkStart(bytes);
    if (version === BUNDLE) throw new RecordingFileError('This file holds several recordings: import it in the gallery.');
    const ranges = [];
    let at = 6;
    for (let i = 0; i < SECTIONS[version]; i++) {
        const r = readSection(bytes, at, i === 0 ? MAX_HEADER : undefined);
        ranges.push(r);
        at = r.end + 4;
    }
    if (at !== bytes.length) throw new RecordingFileError('The recording is damaged: it has extra data at the end.');
    const header = checkHeader(parseJSON(bytes.subarray(ranges[0].start, ranges[0].end), 'header'), version);
    const opsBytes = bytes.subarray(ranges[2].start, ranges[2].end);
    const ops = parseJSON(version < 2 ? opsBytes : await decode(opsBytes, /** @type {any} */ (header)._ops, 'operations'), 'operations');
    if (!Array.isArray(ops) || ops.length !== header.opCount) {
        throw new RecordingFileError('The recording is damaged: its operations do not match its header.');
    }
    let last = 0;
    for (const e of ops) {
        if (!e || typeof e.t !== 'number' || !(e.t >= last) || !e.op || typeof e.op.kind !== 'string') {
            throw new RecordingFileError('The recording is damaged: an operation is invalid.');
        }
        last = e.t;
    }
    const project = blob.slice(ranges[1].start, ranges[1].end, 'application/octet-stream');
    const audio = (ranges[3].end > ranges[3].start) ? blob.slice(ranges[3].start, ranges[3].end, header.audioType) : null;
    const events = version < 2 ? [] : await readEvents(bytes.subarray(ranges[4].start, ranges[4].end), header);
    const clean = /** @type {any} */ ({ ...header });
    delete clean._events;
    delete clean._ops;
    return { header: clean, project, ops: ops.map((e) => ({ t: e.t, op: e.op })), audio, events };
}

/** A section's JSON bytes, inflated when it was compressed. @param {Bytes} payload @param {{encoding: string, length: number}} coding @param {string} what */
async function decode(payload, { encoding, length }, what) {
    if (encoding === 'deflate-raw') {
        if (!hasCompression()) throw new RecordingFileError('This browser cannot read this recording\'s ' + what + '.');
        return inflate(payload, length, what);
    }
    if (payload.length !== length) throw new RecordingFileError('The recording is damaged: its ' + what + ' do not match its header.');
    return payload;
}

/** @param {Bytes} payload @param {any} header @returns {Promise<RecordedEvent[]>} */
async function readEvents(payload, header) {
    const events = parseJSON(await decode(payload, header._events, 'events'), 'events');
    if (!Array.isArray(events) || events.length !== header.eventCount) {
        throw new RecordingFileError('The recording is damaged: its events do not match its header.');
    }
    let last = 0;
    for (const e of events) {
        if (!Array.isArray(e) || typeof e[0] !== 'number' || !(e[0] >= last) || typeof e[1] !== 'string') {
            throw new RecordingFileError('The recording is damaged: an event is invalid.');
        }
        last = e[0];
    }
    return events;
}

/** Whether a file starts like a recording (an import tells recordings from projects with it). @param {Blob} blob */
async function isRecordingFile(blob) {
    const start = new Uint8Array(await blob.slice(0, 4).arrayBuffer());
    return start.length === 4 && String.fromCharCode(start[0], start[1], start[2], start[3]) === MAGIC;
}

export { RecordingWriter, readRecording, readRecordingInfo, readRecordingFile, writeRecordingBundle, isRecordingFile, RecordingFileError };
