// @ts-check
// Paletta recording file (.paletta-rec): a painting's events, not video.
//
// Little-endian:
//   "PREC"  u16 version
//   sections, in order: u32 length · payload[length] · u32 crc32(payload)
//
// Version 3 (written now), 12 sections:
//    1. header, UTF-8 JSON {name, width, height, duration, audioType, created, opCount, viewport?, start?,
//       finalHash?, solo?, encoding, streams, events: {count, pointers}}: finalHash is the picture's
//       hash at the end (canvas.js pictureHash), what a replay of the input must paint; encoding ('deflate-raw'
//       or 'none') is how sections 4–12 are stored, streams their 9 byte lengths before it
//    2. the initial project (a .paletta project file)
//    3. the audio (MediaRecorder output, type header.audioType), empty when there is none
//    4. the operations, UTF-8 JSON [{t, op}, …]: op in wire form (canvas.js), t in ms since the start; a
//       stroke marked "@e" has its events in section 5 instead
//    5. those strokes' events, in order (codec.js writeStrokeEvents)
//    6. the events that are not pointer samples, UTF-8 JSON [[n, t, kind, …], …]: n pointer samples come
//       before each (eventCapture.js has the kinds)
//    7. the pointer samples: per sample, varints: t − the last t, type, id − the last id, pointerType, buttons
//    8–12. their x, y, pressure, tiltX and tiltY (codec.js encodeFloats: as float32 where that is exact)
//   Event times are whole ms and never go back.
//
// Version 2 (5 sections: header, project, operations JSON with every stroke's events, audio, events JSON
// [[t, kind, …], …], the JSON ones deflate-raw compressed when header.ops / header.events say so) and
// version 1 (the first four, uncompressed) are still read.
//
// Version 4 is a bundle of recordings, one file to share or keep:
//   1. header, UTF-8 JSON {name, width, height, created, duration, segments: [{duration, continues}], painting}
//   2. one section per segment: a whole version 1–3 file. A painting recorded in several sittings has a
//      segment per sitting; `continues` says it starts on the picture the one before ended on (else the
//      painting changed in between, unrecorded: the player shows a cut)
//   3. when header.painting, the painting as it is now (a .paletta project file)

import { crc32 } from '../projectFile.js';
import { ByteWriter, ByteReader, CodecError, strokeEventsEncodable, writeStrokeEvents, readStrokeEvents,
         encodeFloats, decodeFloats, isSmallInt } from './codec.js';
import { EventLog } from './eventLog.js';

const MAGIC = 'PREC';
const VERSION = 3;
const BUNDLE = 4;
const SECTIONS = { 1: 4, 2: 5, 3: 12 };
const STREAMS = 9;                      // version 3: sections 4–12
const FLOATS = ['x', 'y', 'pressure', 'tiltX', 'tiltY'];
const FLUSH = 1 << 18;                  // a stream is handed to its compressor in pieces of about this size
const MAX_SEGMENTS = 1 << 16;
const MAX_HEADER = 1 << 20;
const MAX_SECTION_BYTES = 1 << 30;      // a compressed section's content
const MAX_SIDE = 1 << 14;
const MAX_COUNT = Number.MAX_SAFE_INTEGER;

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
 * A stream compressed as it is written, in pieces (or kept as it is without compression): what a recording
 * holds while it runs is its compressed size.
 */
class Deflater {
    /** @param {boolean} compress */
    constructor(compress) {
        this.length = 0;            // the bytes written, before compression
        /** @type {Bytes[]} */
        this.chunks = [];
        /** @type {WritableStreamDefaultWriter<Bytes> | null} */
        this.writer = null;
        /** @type {Promise<ArrayBuffer> | null} */
        this.out = null;
        if (compress) {
            const cs = new CompressionStream('deflate-raw');
            this.writer = cs.writable.getWriter();
            this.out = new Response(cs.readable).arrayBuffer();
            this.out.catch(() => {});
        }
    }

    /** @param {Bytes} bytes  not changed afterwards */
    write(bytes) {
        if (!bytes.length) return;
        this.length += bytes.length;
        if (this.writer) this.writer.write(bytes).catch(() => {});     // a failure shows at finish()
        else this.chunks.push(bytes);
    }

    /** @returns {Promise<Bytes>} */
    async finish() {
        if (this.writer && this.out) {
            await this.writer.close();
            return new Uint8Array(await this.out);
        }
        return concat(this.chunks);
    }
}

/** @param {Uint8Array[]} parts @returns {Bytes} */
function concat(parts) {
    const out = new Uint8Array(parts.reduce((n, p) => n + p.length, 0));
    let at = 0;
    for (const p of parts) {
        out.set(p, at);
        at += p.length;
    }
    return out;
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

const utf8 = (/** @type {string} */ s) => new TextEncoder().encode(s);

/**
 * The events, encoded (sections 6–12): the pointer samples into columns, the rest (and a sample with a value
 * that does not fit them) as JSON with their place. Times become whole ms that never go back.
 * @param {RecordedEvent[] | EventLog} events
 */
function encodeEvents(events) {
    const log = events instanceof EventLog ? events : null;
    const list = /** @type {RecordedEvent[]} */ (log ? [] : events);
    const max = log ? log.pointers : list.length;
    const head = new ByteWriter(1 << 12);
    /** @type {Record<string, Float64Array>} */
    const cols = {};
    for (const c of FLOATS) cols[c] = new Float64Array(max);
    /** @type {any[][]} */
    const other = [];
    let last = 0, lastT = 0, lastId = 0, n = 0;
    const time = (/** @type {any} */ t) => (last = Math.max(last, Math.round(Number(t)) || 0));
    const sample = (t, type, id, ptype, x, y, pressure, tiltX, tiltY, buttons) => {
        t = time(t);
        head.svar(t - lastT);
        head.uvar(type);
        head.svar(id - lastId);
        head.uvar(ptype);
        head.svar(buttons);
        lastT = t;
        lastId = id;
        cols.x[n] = x; cols.y[n] = y; cols.pressure[n] = pressure; cols.tiltX[n] = tiltX; cols.tiltY[n] = tiltY;
        n++;
    };
    const fits = (/** @type {any[]} */ e) => e.length === 11 && isSmallInt(e[2]) && e[2] >= 0 && isSmallInt(e[3]) &&
        isSmallInt(e[4]) && e[4] >= 0 && isSmallInt(e[10]) && e.slice(5, 10).every((v) => typeof v === 'number');
    const rest = (/** @type {any[]} */ e) => { other.push([n, time(e[0]), ...e.slice(1)]); };
    if (log) {
        const p = log.p, at = log.otherAt;
        let k = 0;
        for (let i = 0; i <= log.pointers; i++) {
            while (k < log.other.length && at[k] <= i) rest(log.other[k++]);
            if (i < log.pointers) {
                sample(p.t.get(i), p.type.get(i), p.id.get(i), p.ptype.get(i), p.x.get(i), p.y.get(i),
                       p.pressure.get(i), p.tiltX.get(i), p.tiltY.get(i), p.buttons.get(i));
            }
        }
    } else {
        for (const e of list) {
            if (e[1] === 'p' && fits(e)) sample(e[0], e[2], e[3], e[4], e[5], e[6], e[7], e[8], e[9], e[10]);
            else rest(e);
        }
    }
    return {
        streams: [utf8(JSON.stringify(other)), head.view().slice(), ...FLOATS.map((c) => encodeFloats(cols[c], n))],
        others: other.length, pointers: n, last,
    };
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
        this._compress = hasCompression();
        this._opsOut = new Deflater(this._compress);
        this._opsText = '[';
        this._opCount = 0;
        this._lastT = 0;
        this._samples = new ByteWriter(1 << 16);
        this._samplesOut = new Deflater(this._compress);
        /** @type {RecordedEvent[] | EventLog} */
        this._events = [];
        this._meta = {};
    }

    /**
     * What the painter did, beside the operations: [t, kind, …] in time order, or the EventLog they are in.
     * @param {RecordedEvent[] | EventLog} events
     */
    setEvents(events) {
        this._events = events;
    }

    /** @param {{viewport?: {w: number, h: number, dpr: number}, start?: any, finalHash?: number, solo?: boolean}} meta */
    setMeta(meta) {
        this._meta = { ...this._meta, ...meta };
    }

    get opCount() {
        return this._opCount;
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
     * Encoded at once (later changes to the op object do not reach the recording) and compressed as the
     * recording goes. @param {any} wireOp a numbered operation in wire form @param {number} t ms since the start
     */
    addOp(wireOp, t) {
        const at = Math.max(this._lastT, Math.round(Number(t)) || 0);    // times never go back
        this._lastT = at;
        let op = wireOp;
        if (op && op.kind === 'stroke' && strokeEventsEncodable(op.events)) {
            writeStrokeEvents(this._samples, op.events);
            op = { ...op, '@e': 1 };
            delete op.events;
        }
        this._opsText += (this._opCount ? ',' : '') + JSON.stringify({ t: at, op });
        this._opCount++;
        if (this._opsText.length >= FLUSH) this._flushOps();
        if (this._samples.length >= FLUSH) this._flushSamples();
    }

    _flushOps() {
        this._opsOut.write(utf8(this._opsText));
        this._opsText = '';
    }

    _flushSamples() {
        this._samplesOut.write(this._samples.view().slice());
        this._samples.clear();
    }

    /**
     * @param {{audioBlob?: Blob | null, audioType?: string, duration?: number}} [options]
     * @returns {Promise<Blob>}
     */
    async finish({ audioBlob = null, audioType = '', duration = 0 } = {}) {
        if (!this.project) throw new Error('RecordingWriter: start() first');
        const audio = (this.audio && audioBlob && audioBlob.size) ? audioBlob : null;
        this._opsText += ']';
        this._flushOps();
        this._flushSamples();
        const ev = encodeEvents(this._events);
        const lengths = [this._opsOut.length, this._samplesOut.length, ...ev.streams.map((s) => s.length)];
        const compress = this._compress;
        const streams = [await this._opsOut.finish(), await this._samplesOut.finish(),
                         ...(await Promise.all(ev.streams.map((s) => (compress ? deflate(s) : s))))];
        const header = {
            name: this.name, width: this.width, height: this.height,
            duration: Math.max(Math.round(Number(duration)) || 0, this._lastT, ev.last),
            audioType: audio ? (audioType || audio.type || '') : '',
            created: this.created, opCount: this._opCount,
            encoding: compress ? 'deflate-raw' : 'none', streams: lengths,
            events: { count: ev.others, pointers: ev.pointers },
            ...this._meta,
        };
        /** @type {BlobPart[]} */
        const parts = [
            fileStart(VERSION),
            ...section(utf8(JSON.stringify(header))),
            ...section(await bytesOf(this.project)),
            ...section(audio ? await bytesOf(audio) : new Uint8Array(0)),
        ];
        for (const s of streams) parts.push(...section(s));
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

/** @param {Uint8Array} bytes @param {string} what */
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
               isInt(h.opCount, 0, MAX_COUNT);
    const coded = (/** @type {any} */ c) => c && typeof c === 'object' && (c.encoding === 'json' || c.encoding === 'deflate-raw') &&
                                            isInt(c.length, 0, MAX_SECTION_BYTES);
    const ev = h && h.events, op = h && h.ops;
    const v2ok = version !== 2 || (coded(ev) && isInt(ev.count, 0, MAX_COUNT) && coded(op));
    const v3ok = version !== 3 || ((h.encoding === 'none' || h.encoding === 'deflate-raw') &&
        Array.isArray(h.streams) && h.streams.length === STREAMS && h.streams.every((/** @type {any} */ n) => isInt(n, 0, MAX_SECTION_BYTES)) &&
        ev && isInt(ev.count, 0, MAX_COUNT) && isInt(ev.pointers, 0, MAX_COUNT));
    if (!ok || !v2ok || !v3ok) throw new RecordingFileError('The recording is damaged: its header is invalid.');
    const vp = h.viewport;
    const viewport = vp && isInt(vp.w, 1, MAX_SIDE) && isInt(vp.h, 1, MAX_SIDE) && typeof vp.dpr === 'number' && vp.dpr > 0
        ? { w: vp.w, h: vp.h, dpr: vp.dpr } : null;
    const header = { name: h.name, width: h.width, height: h.height, duration: h.duration, audioType: h.audioType,
                     created: h.created, opCount: h.opCount, version,
                     eventCount: version < 2 ? 0 : version === 2 ? ev.count : ev.count + ev.pointers, viewport,
                     start: (h.start && typeof h.start === 'object') ? h.start : null,
                     finalHash: Number.isSafeInteger(h.finalHash) ? h.finalHash : null, solo: h.solo === true };
    // how the sections are coded: for the reader, not part of the header it returns
    Object.defineProperty(header, 'coding', { enumerable: false, value: version === 2
        ? { events: { encoding: ev.encoding, length: ev.length }, ops: { encoding: op.encoding, length: op.length } }
        : version === 3 ? { encoding: h.encoding, streams: h.streams, others: ev.count, pointers: ev.pointers }
        : null });
    return header;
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
 * The header only: reads the first bytes of the file, not the whole of it. A bundle (version 4) has its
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
    return version === BUNDLE ? checkBundleHeader(json) : checkHeader(json, version);
}

/**
 * One file for a painting's recordings (its sittings, in order), and the painting with them when given.
 * @param {{name?: string, width?: number, height?: number, created?: number}} meta  the first segment's by default
 * @param {{blob: Blob, continues?: boolean}[]} segments  version 1–3 files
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
    const parts = [fileStart(BUNDLE), ...section(utf8(JSON.stringify(header)))];
    for (const s of segments) parts.push(...section(await bytesOf(s.blob)));
    if (painting) parts.push(...section(await bytesOf(painting)));
    return new Blob(parts, { type: 'application/x-paletta-recording' });
}

/**
 * Any recording file, split: its segments (one for a version 1–3 file, the file itself) and the painting
 * a bundle carries. Checks the bundle's checksums; a segment is read (and checked) by readRecording.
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
 * Reads and checks the whole file (one recording: version 1–3; readRecordingFile splits a bundle).
 * Rejects with a RecordingFileError whose message can be shown.
 * @param {Blob} blob
 * @param {{input?: boolean}} [options]  input: false leaves the pointer samples out of the events (a player
 *        needs the view and the toolbar, not the raw input)
 * @returns {Promise<Recording>}
 */
async function readRecording(blob, { input = true } = {}) {
    const bytes = await bytesOf(blob);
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
    const coding = /** @type {any} */ (header).coding;
    const sub = (/** @type {number} */ i) => bytes.subarray(ranges[i].start, ranges[i].end);
    const project = blob.slice(ranges[1].start, ranges[1].end, 'application/octet-stream');
    const audioAt = version < 3 ? 3 : 2;
    const audio = (ranges[audioAt].end > ranges[audioAt].start) ? blob.slice(ranges[audioAt].start, ranges[audioAt].end, header.audioType) : null;
    let ops, events;
    if (version < 3) {
        ops = parseJSON(version < 2 ? sub(2) : await decode(sub(2), coding.ops, 'operations'), 'operations');
        events = version < 2 ? [] : await readEventsJSON(sub(4), header, coding, input);
    } else {
        const streams = [];
        for (let i = 0; i < STREAMS; i++) {
            streams.push(await decode(sub(3 + i), { encoding: coding.encoding === 'none' ? 'json' : coding.encoding, length: coding.streams[i] },
                                      i < 2 ? 'operations' : 'events'));
        }
        ops = readOps(streams[0], streams[1]);
        events = readEvents(streams.slice(2), coding, input);
    }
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
    return { header, project, ops: ops.map((e) => ({ t: e.t, op: e.op })), audio, events };
}

/** A section's bytes, inflated when it was compressed. @param {Bytes} payload @param {{encoding: string, length: number}} coding @param {string} what */
async function decode(payload, { encoding, length }, what) {
    if (encoding === 'deflate-raw') {
        if (!hasCompression()) throw new RecordingFileError('This browser cannot read this recording\'s ' + what + '.');
        return inflate(payload, length, what);
    }
    if (payload.length !== length) throw new RecordingFileError('The recording is damaged: its ' + what + ' do not match its header.');
    return payload;
}

/** The operations (version 3): the JSON, each marked stroke given its events back. @param {Bytes} json @param {Bytes} samples */
function readOps(json, samples) {
    const ops = parseJSON(json, 'operations');
    if (!Array.isArray(ops)) throw new RecordingFileError('The recording is damaged: its operations cannot be read.');
    const r = new ByteReader(samples);
    try {
        for (const e of ops) {
            const op = e && e.op;
            if (op && op['@e'] === 1) {
                delete op['@e'];
                op.events = readStrokeEvents(r);
            }
        }
    } catch (e) {
        if (!(e instanceof CodecError)) throw e;
        throw new RecordingFileError('The recording is damaged: its operations cannot be read.');
    }
    if (!r.done) throw new RecordingFileError('The recording is damaged: its operations cannot be read.');
    return ops;
}

/** @param {any[]} events @param {RecordingHeader} header */
function checkEvents(events, header) {
    if (events.length !== header.eventCount) throw new RecordingFileError('The recording is damaged: its events do not match its header.');
}

/** @param {any[]} events */
function checkOrder(events) {
    let last = 0;
    for (const e of events) {
        if (!Array.isArray(e) || typeof e[0] !== 'number' || !(e[0] >= last) || typeof e[1] !== 'string') {
            throw new RecordingFileError('The recording is damaged: an event is invalid.');
        }
        last = e[0];
    }
}

/** Version 2: the events' JSON. @param {Bytes} payload @param {RecordingHeader} header @param {any} coding @param {boolean} input */
async function readEventsJSON(payload, header, coding, input) {
    const events = parseJSON(await decode(payload, coding.events, 'events'), 'events');
    if (!Array.isArray(events)) throw new RecordingFileError('The recording is damaged: its events cannot be read.');
    checkEvents(events, header);
    checkOrder(events);
    return input ? events : events.filter((e) => e[1] !== 'p');
}

/**
 * Version 3: the events from their streams (sections 6–12), in order.
 * @param {Bytes[]} streams @param {any} coding @param {boolean} input
 */
function readEvents(streams, coding, input) {
    const other = parseJSON(streams[0], 'events');
    const n = coding.pointers;
    if (!Array.isArray(other) || other.length !== coding.others) throw new RecordingFileError('The recording is damaged: its events do not match its header.');
    const bad = () => new RecordingFileError('The recording is damaged: an event is invalid.');
    let lastAt = 0;
    for (const e of other) {
        if (!Array.isArray(e) || !isInt(e[0], lastAt, n) || typeof e[1] !== 'number' || typeof e[2] !== 'string') throw bad();
        lastAt = e[0];
    }
    /** @type {any[][]} */
    const out = [];
    let k = 0;
    const flush = (/** @type {number} */ i) => { while (k < other.length && other[k][0] <= i) out.push(other[k++].slice(1)); };
    if (!input) {
        flush(n);
    } else {
        const r = new ByteReader(streams[1]);
        let t = 0, id = 0;
        try {
            const cols = streams.slice(2).map((s) => decodeFloats(s, n));
            for (let i = 0; i < n; i++) {
                flush(i);
                t += r.svar();
                const type = r.uvar();
                id += r.svar();
                const ptype = r.uvar(), buttons = r.svar();
                out.push([t, 'p', type, id, ptype, cols[0][i], cols[1][i], cols[2][i], cols[3][i], cols[4][i], buttons]);
            }
        } catch (e) {
            if (!(e instanceof CodecError)) throw e;
            throw new RecordingFileError('The recording is damaged: its events cannot be read.');
        }
        if (!r.done) throw new RecordingFileError('The recording is damaged: its events cannot be read.');
        flush(n);
    }
    checkOrder(out);
    return out;
}

/** Whether a file starts like a recording (an import tells recordings from projects with it). @param {Blob} blob */
async function isRecordingFile(blob) {
    const start = new Uint8Array(await blob.slice(0, 4).arrayBuffer());
    return start.length === 4 && String.fromCharCode(start[0], start[1], start[2], start[3]) === MAGIC;
}

export { RecordingWriter, readRecording, readRecordingInfo, readRecordingFile, writeRecordingBundle, isRecordingFile, RecordingFileError };
