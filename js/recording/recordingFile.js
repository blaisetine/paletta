// @ts-check
// Paletta recording file (.paletta-rec): a painting's events, not video.
//
// Little-endian:
//   "PREC"  u16 version
//   four sections, in order: u32 length · payload[length] · u32 crc32(payload)
//     1. header, UTF-8 JSON {name, width, height, duration, audioType, created, opCount}
//     2. the initial project (a .paletta project file)
//     3. the operations, UTF-8 JSON [{t, op}, …]: op in wire form (session.js), t in ms since the start
//     4. the audio (MediaRecorder output, type header.audioType), empty when there is none

import { crc32 } from '../projectFile.js';

const MAGIC = 'PREC';
const VERSION = 1;
const SECTIONS = 4;
const MAX_HEADER = 1 << 20;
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
 *            created: number, opCount: number}} RecordingHeader
 * @typedef {{t: number, op: any}} RecordedOp
 * @typedef {{header: RecordingHeader, project: Blob, ops: RecordedOp[], audio: Blob | null}} Recording
 * @typedef {Uint8Array<ArrayBuffer>} Bytes
 */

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
        const header = {
            name: this.name, width: this.width, height: this.height,
            duration: Math.max(Math.round(Number(duration)) || 0, this._lastT),
            audioType: audio ? (audioType || audio.type || '') : '',
            created: this.created, opCount: this._ops.length,
        };
        const enc = new TextEncoder();
        const head = new Uint8Array(6);
        head.set(enc.encode(MAGIC));
        new DataView(head.buffer).setUint16(4, VERSION, true);
        const parts = [
            head,
            ...section(enc.encode(JSON.stringify(header))),
            ...section(new Uint8Array(await this.project.arrayBuffer())),
            ...section(enc.encode('[' + this._ops.join(',') + ']')),
            ...section(audio ? new Uint8Array(await audio.arrayBuffer()) : new Uint8Array(0)),
        ];
        return new Blob(parts, { type: 'application/x-paletta-recording' });
    }
}

/** @param {Bytes} bytes */
function checkStart(bytes) {
    if (bytes.length < 6) throw new RecordingFileError('This is not a Paletta recording: the file is too short.');
    if (String.fromCharCode(bytes[0], bytes[1], bytes[2], bytes[3]) !== MAGIC) {
        throw new RecordingFileError('This is not a Paletta recording.');
    }
    const version = new DataView(bytes.buffer, bytes.byteOffset).getUint16(4, true);
    if (version > VERSION) throw new RecordingFileError('This recording was made by a newer version of Paletta.');
    if (version !== VERSION) throw new RecordingFileError('This recording version (' + version + ') is not supported.');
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

/** @param {any} h @returns {RecordingHeader} */
function checkHeader(h) {
    const ok = h && typeof h === 'object' && typeof h.name === 'string' &&
               isInt(h.width, 1, MAX_SIDE) && isInt(h.height, 1, MAX_SIDE) &&
               typeof h.duration === 'number' && h.duration >= 0 && Number.isFinite(h.duration) &&
               typeof h.audioType === 'string' && typeof h.created === 'number' &&
               isInt(h.opCount, 0, Number.MAX_SAFE_INTEGER);
    if (!ok) throw new RecordingFileError('The recording is damaged: its header is invalid.');
    return { name: h.name, width: h.width, height: h.height, duration: h.duration, audioType: h.audioType,
             created: h.created, opCount: h.opCount };
}

/**
 * The header only: reads the first bytes of the file, not the whole of it.
 * @param {Blob} blob @returns {Promise<RecordingHeader>}
 */
async function readRecordingInfo(blob) {
    const start = new Uint8Array(await blob.slice(0, 10).arrayBuffer());
    checkStart(start);
    if (start.length < 10) throw new RecordingFileError('The recording is damaged: it is cut short.');
    const length = new DataView(start.buffer).getUint32(6, true);
    if (length > MAX_HEADER || 10 + length + 4 > blob.size) {
        throw new RecordingFileError(length > MAX_HEADER ? 'The recording is damaged: its header is too large.'
                                                         : 'The recording is damaged: it is cut short.');
    }
    const bytes = new Uint8Array(await blob.slice(0, 10 + length + 4).arrayBuffer());
    const s = readSection(bytes, 6, MAX_HEADER);
    return checkHeader(parseJSON(bytes.subarray(s.start, s.end), 'header'));
}

/**
 * Reads and checks the whole file. Rejects with a RecordingFileError whose message can be shown.
 * @param {Blob} blob @returns {Promise<Recording>}
 */
async function readRecording(blob) {
    const bytes = new Uint8Array(await blob.arrayBuffer());
    checkStart(bytes);
    const ranges = [];
    let at = 6;
    for (let i = 0; i < SECTIONS; i++) {
        const r = readSection(bytes, at, i === 0 ? MAX_HEADER : undefined);
        ranges.push(r);
        at = r.end + 4;
    }
    if (at !== bytes.length) throw new RecordingFileError('The recording is damaged: it has extra data at the end.');
    const header = checkHeader(parseJSON(bytes.subarray(ranges[0].start, ranges[0].end), 'header'));
    const ops = parseJSON(bytes.subarray(ranges[2].start, ranges[2].end), 'operations');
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
    return { header, project, ops: ops.map((e) => ({ t: e.t, op: e.op })), audio };
}

/** Whether a file starts like a recording (an import tells recordings from projects with it). @param {Blob} blob */
async function isRecordingFile(blob) {
    const start = new Uint8Array(await blob.slice(0, 4).arrayBuffer());
    return start.length === 4 && String.fromCharCode(start[0], start[1], start[2], start[3]) === MAGIC;
}

export { RecordingWriter, readRecording, readRecordingInfo, isRecordingFile, RecordingFileError };
