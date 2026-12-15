// @ts-check
// Paletta recording file (.paletta-rec): a painting's events, not video. The container of fileFormat.js
// with magic "PLTR":
//    1. header, UTF-8 JSON {name, created, sittings: [{duration, continues}, …]}: a painting recorded in
//       several sittings has one per sitting; `continues` says it starts on the picture the one before
//       ended on (else the painting changed in between, unrecorded: the player shows a cut). The first
//       never continues.
//   then for each sitting, 13 sections:
//    1. its header, UTF-8 JSON {width, height, audioType, opCount, others, pointers, streams, viewport,
//       start, finalHash, solo}: finalHash is the picture's hash at the end (canvas.js pictureHash), what a
//       replay of the input must paint; streams the 10 byte lengths of sections 4–13 before compression
//    2. the start project (a .paletta file)
//    3. the audio (MediaRecorder output, type audioType), empty when there is none
//    4. the operations, UTF-8 JSON [{t, op}, …]: t in ms since the start, op as numbered (canvas.js wire
//       form) but: `tiles` sorted, each after the first as the difference from the one before; a stroke's
//       `state` only the fields that differ from the stroke before's, without brushFootprint (a stroke
//       marked "@f" has it in section 6, one `carried` starts from the brush the stroke before left:
//       sync.js; else it has none); a stroke marked "@e" has its events in section 5
//    5. those strokes' events, in order (codec.js writeStrokeEvents)
//    6. those strokes' footprints, in order: (brushSize + 1)² × 3 float32 each (codec.js encodeFootprint)
//    7. the `others` events that are not pointer samples, UTF-8 JSON [[n, t, kind, …], …]: n pointer samples
//       come before each (eventCapture.js has the kinds)
//    8. the `pointers` pointer samples: per sample, varints: t − the last t, type, id − the last id,
//       pointerType, buttons
//    9–13. their x, y, pressure, tiltX and tiltY (codec.js encodeFloats)
//   Sections 4–13 are deflate-raw. Event times are whole ms and never go back.
// The writer makes a file of one sitting, compressing as the painting goes; the gallery keeps each sitting
// so, and joins them into one file to export.
//
// A painting with its recording (.paletta, magic "PLTB"): 1. the painting (a .paletta file), 2. its
// recording (a .paletta-rec file).

import { MAGIC, fileStart, section, utf8, deflate, inflate, damaged, parseJSON, isInt, SectionReader, Deflater,
         checkBlobStart, readSectionAt } from '../fileFormat.js';
import { ByteWriter, ByteReader, CodecError, strokeEventsEncodable, writeStrokeEvents, readStrokeEvents,
         encodeFloats, decodeFloats, encodeFootprint, decodeFootprint, isSmallInt } from './codec.js';
import { EventLog } from './eventLog.js';

const STREAMS = 10;                     // a sitting's sections 4–13
const OPS = 0, STROKE_EVENTS = 1, FOOTPRINTS = 2;   // the streams of the operations; the events' follow
const SITTING_SECTIONS = 3 + STREAMS;
const FLOATS = ['x', 'y', 'pressure', 'tiltX', 'tiltY'];
const FLUSH = 1 << 18;                  // a stream is handed to its compressor in pieces of about this size
const MAX_SITTINGS = 1 << 16;
const MAX_HEADER = 1 << 20;
const MAX_SECTION_BYTES = 1 << 30;      // a compressed section's content
const MAX_SIDE = 1 << 14;
const MAX_COUNT = Number.MAX_SAFE_INTEGER;
const TYPE = 'application/x-paletta-recording';

class RecordingFileError extends Error {
    /** @param {string} message */
    constructor(message) {
        super(message);
        this.name = 'RecordingFileError';
    }
}

/** @type {import('../fileFormat.js').Kind} */
const KIND = { magic: MAGIC.recording, noun: 'recording', Error: RecordingFileError };
/** @type {import('../fileFormat.js').Kind} */
const BUNDLE = { magic: MAGIC.bundle, noun: 'painting with its recording', Error: RecordingFileError };

/**
 * @typedef {{name: string, width: number, height: number, duration: number, audioType: string,
 *            created: number, opCount: number, eventCount: number,
 *            viewport: {w: number, h: number, dpr: number} | null, start: any, finalHash: number | null, solo: boolean}} RecordingHeader
 * @typedef {{t: number, op: any}} RecordedOp
 * @typedef {any[]} RecordedEvent  [t, kind, …]
 * @typedef {{header: RecordingHeader, project: Blob, ops: RecordedOp[], audio: Blob | null, events: RecordedEvent[]}} Recording
 * @typedef {{name: string, created: number, sittings: {duration: number, continues: boolean}[]}} FileHeader
 * @typedef {{width: number, height: number, audioType: string, opCount: number, others: number, pointers: number,
 *            streams: number[], viewport: {w: number, h: number, dpr: number} | null, start: any, finalHash: number | null,
 *            solo: boolean}} SittingHeader
 * @typedef {Uint8Array<ArrayBuffer>} Bytes
 */

/** @param {Blob} blob @returns {Promise<Bytes>} */
async function bytesOf(blob) {
    return new Uint8Array(await blob.arrayBuffer());
}

/** @param {FileHeader} header @returns {Bytes[]} the file's start and its header */
function fileHead(header) {
    return [fileStart(KIND.magic), ...section(utf8(JSON.stringify(header)))];
}

/** Tiles sorted, each after the first as the difference from the one before. @param {Iterable<number>} tiles */
function tileDeltas(tiles) {
    const t = Array.from(tiles).sort((a, b) => a - b);
    for (let i = t.length - 1; i > 0; i--) t[i] -= t[i - 1];
    return t;
}

/** The fields of `state` that differ from `before`'s. @param {Record<string, any>} state @param {Record<string, any>} before */
function changes(state, before) {
    /** @type {Record<string, any>} */
    const out = {};
    for (const k of Object.keys(state)) if (state[k] !== before[k]) out[k] = state[k];
    return out;
}

/**
 * The events, encoded (sections 7–13): the pointer samples into columns, the rest (and a sample with a value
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
        this._opsOut = new Deflater();
        this._opsText = '[';
        this._opCount = 0;
        this._lastT = 0;
        this._samples = new ByteWriter(1 << 16);
        this._samplesOut = new Deflater();
        this._footprints = new ByteWriter(1 << 16);
        this._footprintsOut = new Deflater();
        /** @type {Record<string, any>} the last stroke's state */
        this._state = {};
        /** @type {RecordedEvent[] | EventLog} */
        this._events = [];
        /** @type {{viewport?: {w: number, h: number, dpr: number} | null, start?: any, finalHash?: number | null, solo?: boolean}} */
        this._meta = {};
    }

    /**
     * What the painter did, beside the operations: [t, kind, …] in time order, or the EventLog they are in.
     * @param {RecordedEvent[] | EventLog} events
     */
    setEvents(events) {
        this._events = events;
    }

    /** @param {{viewport?: {w: number, h: number, dpr: number} | null, start?: any, finalHash?: number | null, solo?: boolean}} meta */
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
     * recording goes. @param {any} op a numbered operation, as applied (sync.js: a stroke's `carried` is
     * known once it is) @param {number} t ms since the start
     */
    addOp(op, t) {
        const at = Math.max(this._lastT, Math.round(Number(t)) || 0);    // times never go back
        this._lastT = at;
        const out = { ...op };
        delete out.carried;
        if (op.tiles) out.tiles = tileDeltas(op.tiles);
        if (op.kind === 'stroke') {
            const { brushFootprint, ...state } = op.state;
            out.state = changes(state, this._state);
            this._state = state;
            if (op.carried) {
                out.carried = true;
            } else if (brushFootprint) {
                encodeFootprint(this._footprints, brushFootprint);
                out['@f'] = 1;
            }
            if (strokeEventsEncodable(op.events)) {
                writeStrokeEvents(this._samples, op.events);
                out['@e'] = 1;
                delete out.events;
            }
        }
        this._opsText += (this._opCount ? ',' : '') + JSON.stringify({ t: at, op: out });
        this._opCount++;
        if (this._opsText.length >= FLUSH) this._flushOps();
        if (this._samples.length >= FLUSH) this._flush(this._samples, this._samplesOut);
        if (this._footprints.length >= FLUSH) this._flush(this._footprints, this._footprintsOut);
    }

    _flushOps() {
        this._opsOut.write(utf8(this._opsText));
        this._opsText = '';
    }

    /** @param {ByteWriter} bytes @param {Deflater} out */
    _flush(bytes, out) {
        out.write(bytes.view().slice());
        bytes.clear();
    }

    /**
     * A file of one sitting.
     * @param {{audioBlob?: Blob | null, audioType?: string, duration?: number}} [options]
     * @returns {Promise<Blob>}
     */
    async finish({ audioBlob = null, audioType = '', duration = 0 } = {}) {
        if (!this.project) throw new Error('RecordingWriter: start() first');
        const audio = (this.audio && audioBlob && audioBlob.size) ? audioBlob : null;
        this._opsText += ']';
        this._flushOps();
        this._flush(this._samples, this._samplesOut);
        this._flush(this._footprints, this._footprintsOut);
        const ev = encodeEvents(this._events);
        const ops = [this._opsOut, this._samplesOut, this._footprintsOut];
        const lengths = [...ops.map((d) => d.length), ...ev.streams.map((s) => s.length)];
        const streams = [...(await Promise.all(ops.map((d) => d.finish()))), ...(await Promise.all(ev.streams.map(deflate)))];
        const m = this._meta;
        /** @type {SittingHeader} */
        const sitting = {
            width: this.width, height: this.height, audioType: audio ? (audioType || audio.type || '') : '',
            opCount: this._opCount, others: ev.others, pointers: ev.pointers, streams: lengths,
            viewport: m.viewport || null, start: m.start || null, finalHash: m.finalHash ?? null, solo: !!m.solo,
        };
        const header = {
            name: this.name, created: this.created,
            sittings: [{ duration: Math.max(Math.round(Number(duration)) || 0, this._lastT, ev.last), continues: false }],
        };
        /** @type {BlobPart[]} */
        const parts = [
            ...fileHead(header),
            ...section(utf8(JSON.stringify(sitting))),
            ...section(await bytesOf(this.project)),
            ...section(audio ? await bytesOf(audio) : new Uint8Array(0)),
        ];
        for (const s of streams) parts.push(...section(s));
        return new Blob(parts, { type: TYPE });
    }
}

/** @param {any} h @returns {FileHeader} */
function checkFileHeader(h) {
    const time = (/** @type {any} */ v) => typeof v === 'number' && Number.isFinite(v) && v >= 0;
    const s = h && h.sittings;
    const ok = h && typeof h === 'object' && typeof h.name === 'string' && time(h.created) &&
               Array.isArray(s) && s.length >= 1 && s.length <= MAX_SITTINGS &&
               s.every((/** @type {any} */ x, /** @type {number} */ i) => x && time(x.duration) && typeof x.continues === 'boolean' && !(i === 0 && x.continues));
    if (!ok) throw damaged(KIND, 'its header is invalid');
    return { name: h.name, created: h.created,
             sittings: s.map((/** @type {any} */ x) => ({ duration: x.duration, continues: x.continues })) };
}

/** @param {any} h @returns {SittingHeader} */
function checkSittingHeader(h) {
    const vp = h && h.viewport;
    const ok = h && typeof h === 'object' && isInt(h.width, 1, MAX_SIDE) && isInt(h.height, 1, MAX_SIDE) &&
               typeof h.audioType === 'string' && isInt(h.opCount, 0, MAX_COUNT) &&
               isInt(h.others, 0, MAX_COUNT) && isInt(h.pointers, 0, MAX_COUNT) &&
               Array.isArray(h.streams) && h.streams.length === STREAMS && h.streams.every((/** @type {any} */ n) => isInt(n, 0, MAX_SECTION_BYTES)) &&
               (vp === null || (vp && isInt(vp.w, 1, MAX_SIDE) && isInt(vp.h, 1, MAX_SIDE) && typeof vp.dpr === 'number' && vp.dpr > 0)) &&
               (h.start === null || (h.start && typeof h.start === 'object')) &&
               (h.finalHash === null || Number.isSafeInteger(h.finalHash)) && typeof h.solo === 'boolean';
    if (!ok) throw damaged(KIND, 'its header is invalid');
    return { width: h.width, height: h.height, audioType: h.audioType, opCount: h.opCount, others: h.others, pointers: h.pointers,
             streams: h.streams, viewport: vp ? { w: vp.w, h: vp.h, dpr: vp.dpr } : null, start: h.start, finalHash: h.finalHash, solo: h.solo };
}

/** A one-sitting file's header for its callers. @param {FileHeader} file @param {SittingHeader} s @returns {RecordingHeader} */
function recordingHeader(file, s) {
    if (file.sittings.length !== 1) throw new RecordingFileError('This recording has several sittings: import it in the gallery.');
    return { name: file.name, width: s.width, height: s.height, duration: file.sittings[0].duration, audioType: s.audioType,
             created: file.created, opCount: s.opCount, eventCount: s.others + s.pointers, viewport: s.viewport, start: s.start,
             finalHash: s.finalHash, solo: s.solo };
}

/**
 * The header of a file of one sitting: reads its first bytes, not the whole of it.
 * @param {Blob} blob @returns {Promise<RecordingHeader>}
 */
async function readRecordingInfo(blob) {
    const head = await readSectionAt(blob, await checkBlobStart(blob, KIND), KIND, MAX_HEADER);
    const file = checkFileHeader(parseJSON(head.payload, KIND, 'header'));
    const sitting = await readSectionAt(blob, head.end, KIND, MAX_HEADER);
    return recordingHeader(file, checkSittingHeader(parseJSON(sitting.payload, KIND, 'header')));
}

/**
 * Reads and checks a whole file of one sitting (splitRecording splits one of several). Rejects with a
 * RecordingFileError whose message can be shown.
 * @param {Blob} blob
 * @param {{input?: boolean}} [options]  input: false leaves the pointer samples out of the events (a player
 *        needs the view and the toolbar, not the raw input)
 * @returns {Promise<Recording>}
 */
async function readRecording(blob, { input = true } = {}) {
    const r = new SectionReader(await bytesOf(blob), KIND);
    const file = checkFileHeader(parseJSON(r.next(MAX_HEADER), KIND, 'header'));
    if (file.sittings.length !== 1) throw new RecordingFileError('This recording has several sittings: import it in the gallery.');
    const sitting = checkSittingHeader(parseJSON(r.next(MAX_HEADER), KIND, 'header'));
    const header = recordingHeader(file, sitting);
    const project = r.range(), audio = r.range();
    const payloads = [];
    for (let i = 0; i < STREAMS; i++) payloads.push(r.next());
    r.end();
    const streams = [];
    for (let i = 0; i < STREAMS; i++) streams.push(await inflate(payloads[i], sitting.streams[i], KIND, i <= FOOTPRINTS ? 'operations' : 'events'));
    const ops = readOps(streams[OPS], streams[STROKE_EVENTS], streams[FOOTPRINTS]);
    if (ops.length !== header.opCount) throw damaged(KIND, 'its operations do not match its header');
    let last = 0;
    for (const e of ops) {
        if (!e || typeof e.t !== 'number' || !(e.t >= last) || !e.op || typeof e.op.kind !== 'string') {
            throw damaged(KIND, 'an operation is invalid');
        }
        last = e.t;
    }
    return {
        header,
        project: blob.slice(project.start, project.end, 'application/x-paletta'),
        ops: ops.map((e) => ({ t: e.t, op: e.op })),
        audio: audio.end > audio.start ? blob.slice(audio.start, audio.end, header.audioType) : null,
        events: readEvents(streams.slice(FOOTPRINTS + 1), sitting, input),
    };
}

/**
 * The operations as numbered: the JSON, tiles and strokes' states made whole, each marked stroke given its
 * events and footprint back. @param {Bytes} json @param {Bytes} samples @param {Bytes} footprints @returns {any[]}
 */
function readOps(json, samples, footprints) {
    const ops = parseJSON(json, KIND, 'operations');
    const bad = () => damaged(KIND, 'its operations cannot be read');
    if (!Array.isArray(ops)) throw bad();
    const events = new ByteReader(samples), fps = new ByteReader(footprints);
    /** @type {Record<string, any>} */
    let state = {};
    try {
        for (const e of ops) {
            const op = e && e.op;
            if (!op || typeof op !== 'object') continue;        // rejected below
            if (op.tiles !== undefined) {
                if (!Array.isArray(op.tiles) || !op.tiles.every((/** @type {any} */ v, /** @type {number} */ i) => isInt(v, i ? 0 : -MAX_COUNT, MAX_COUNT))) throw bad();
                for (let i = 1; i < op.tiles.length; i++) op.tiles[i] += op.tiles[i - 1];
            }
            if (op.kind !== 'stroke') continue;
            if (!op.state || typeof op.state !== 'object') throw bad();
            state = op.state = { ...state, ...op.state };
            state.brushFootprint = null;
            if (op['@f'] === 1) {
                if (!isInt(state.brushSize, 0, MAX_SIDE)) throw bad();
                state.brushFootprint = decodeFootprint(fps, (state.brushSize + 1) ** 2 * 3);
                delete op['@f'];
            }
            if (op['@e'] === 1) {
                delete op['@e'];
                op.events = readStrokeEvents(events);
            }
        }
    } catch (e) {
        if (!(e instanceof CodecError)) throw e;
        throw bad();
    }
    if (!events.done || !fps.done) throw bad();
    return ops;
}

/**
 * The events from their streams (sections 7–13), in order.
 * @param {Bytes[]} streams @param {SittingHeader} sitting @param {boolean} input
 */
function readEvents(streams, sitting, input) {
    const other = parseJSON(streams[0], KIND, 'events');
    const n = sitting.pointers;
    if (!Array.isArray(other) || other.length !== sitting.others) throw damaged(KIND, 'its events do not match its header');
    const bad = () => damaged(KIND, 'an event is invalid');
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
            throw damaged(KIND, 'its events cannot be read');
        }
        if (!r.done) throw damaged(KIND, 'its events cannot be read');
        flush(n);
    }
    let last = 0;
    for (const e of out) {
        if (!(e[0] >= last)) throw bad();
        last = e[0];
    }
    return out;
}

/**
 * One file for a recording's sittings, in order: each one's sections are copied as they are.
 * @param {{name?: string}} meta  the first sitting's name by default
 * @param {{blob: Blob, continues?: boolean}[]} sittings  files of one sitting each
 * @returns {Promise<Blob>}
 */
async function joinRecording(meta, sittings) {
    if (!sittings.length || sittings.length > MAX_SITTINGS) throw new Error('joinRecording: 1 to ' + MAX_SITTINGS + ' sittings');
    /** @type {BlobPart[]} */
    const bodies = [];
    /** @type {FileHeader['sittings']} */
    const list = [];
    let first = null;
    for (const [k, s] of sittings.entries()) {
        const head = await readSectionAt(s.blob, await checkBlobStart(s.blob, KIND), KIND, MAX_HEADER);
        const file = checkFileHeader(parseJSON(head.payload, KIND, 'header'));
        if (file.sittings.length !== 1) throw new Error('joinRecording: a file of several sittings');
        first = first || file;
        list.push({ duration: file.sittings[0].duration, continues: k > 0 && !!s.continues });
        bodies.push(s.blob.slice(head.end));
    }
    const f = /** @type {FileHeader} */ (first);
    return new Blob([...fileHead({ name: meta.name || f.name, created: f.created, sittings: list }), ...bodies], { type: TYPE });
}

/**
 * A recording file split into files of one sitting each (to store, or to play), with each one's
 * continuity. Checks every checksum; a sitting's content is read (and checked) by readRecording.
 * @param {Blob} blob
 * @returns {Promise<{name: string, created: number, sittings: {blob: Blob, duration: number, continues: boolean}[]}>}
 */
async function splitRecording(blob) {
    const r = new SectionReader(await bytesOf(blob), KIND);
    const file = checkFileHeader(parseJSON(r.next(MAX_HEADER), KIND, 'header'));
    const sittings = file.sittings.map((s) => {
        const start = r.at;
        for (let i = 0; i < SITTING_SECTIONS; i++) r.range(i === 0 ? MAX_HEADER : undefined);
        const head = fileHead({ name: file.name, created: file.created, sittings: [{ duration: s.duration, continues: false }] });
        return { blob: new Blob([...head, blob.slice(start, r.at)], { type: TYPE }), duration: s.duration, continues: s.continues };
    });
    r.end();
    return { name: file.name, created: file.created, sittings };
}

/**
 * A painting and its recording, in one file. @param {Blob} painting  a .paletta file
 * @param {Blob} recording  a .paletta-rec file @returns {Promise<Blob>}
 */
async function writeBundle(painting, recording) {
    return new Blob([fileStart(BUNDLE.magic), ...section(await bytesOf(painting)), ...section(await bytesOf(recording))],
                    { type: 'application/x-paletta' });
}

/** @param {Blob} blob @returns {Promise<{painting: Blob, recording: Blob}>} each still to be read */
async function readBundle(blob) {
    const r = new SectionReader(await bytesOf(blob), BUNDLE);
    const painting = r.range(), recording = r.range();
    r.end();
    return { painting: blob.slice(painting.start, painting.end, 'application/x-paletta'),
             recording: blob.slice(recording.start, recording.end, TYPE) };
}

export { RecordingWriter, readRecording, readRecordingInfo, joinRecording, splitRecording, writeBundle, readBundle,
         RecordingFileError };
