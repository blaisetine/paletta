// Recording file (.paletta-rec) and the painting with its recording (.paletta, "PLTB"): round trip, header-only
// reads, sittings, the compact streams, and the rejection of damaged files and of files of other versions.
import { describe, it, expect } from 'vitest';
import { readFileSync, readdirSync } from 'node:fs';
import { RecordingWriter, readRecording, readRecordingInfo, joinRecording, splitRecording, writeBundle, readBundle,
         RecordingFileError } from '../js/recording/recordingFile.js';
import { crc32 } from '../js/fileFormat.js';
import { EventLog } from '../js/recording/eventLog.js';

const PROJECT = new Blob([new Uint8Array([0x50, 0x4c, 0x54, 0x50, 1, 0, 0, 0, 9, 8, 7, 6, 5])]);
const AUDIO = new Blob([new Uint8Array(Array.from({ length: 777 }, (_, i) => (i * 31) & 0xff))], { type: 'audio/webm;codecs=opus' });
const FOOTPRINT = new Float32Array([0, 1.5, -0, 255, 3.25, 7, 1e-7, 128, 64, 32, 16, 8]);      // brushSize 1: 2² cells × 3
const STATE = { tool: 0, color: 0x203040, pencilColor: 0x524d4c, mixing: 0, blending: 48, grain: 0, edge: 0, knifePickup: 0.05,
                dabSpacing: true, brushSize: 1 };
const OPS = [
  { kind: 'mark', id: 'h:0', seq: 1 },
  { kind: 'stroke', id: 'h:1', seq: 2, layerId: 7, tiles: [0, 1], state: { ...STATE, brushFootprint: FOOTPRINT },
    events: [0, 65536, 65536, 1, 16384, 32768], endDab: true, cancelled: false },
  { kind: 'layer', id: 'g:0', seq: 3, action: 'add', newId: 1234 },
  { kind: 'undo', id: 'h:2', seq: 4, target: 'h:1' },
];
const SITTING_SECTIONS = 13;

async function make({ audio = true, name = 'Ana & Sam été', ops = OPS, duration = 1500 } = {}) {
  const w = new RecordingWriter({ name, width: 320, height: 200, audio });
  w.start(PROJECT);
  ops.forEach((op, i) => w.addOp(op, i * 250.4));
  return w.finish({ audioBlob: AUDIO, audioType: AUDIO.type, duration });
}

const bytesOf = async (blob) => new Uint8Array(await blob.arrayBuffer());
const utf8 = (v) => new TextEncoder().encode(typeof v === 'string' ? v : JSON.stringify(v));
const json = (bytes) => JSON.parse(new TextDecoder().decode(bytes));
const deflate = async (bytes) => new Uint8Array(await new Response(new Blob([bytes]).stream().pipeThrough(new CompressionStream('deflate-raw'))).arrayBuffer());
const inflate = async (bytes) => new Uint8Array(await new Response(new Blob([bytes]).stream().pipeThrough(new DecompressionStream('deflate-raw'))).arrayBuffer());

async function rejects(blob, pattern, read = readRecording) {
  let err = null;
  try { await read(blob); } catch (e) { err = e; }
  expect(err).toBeInstanceOf(RecordingFileError);
  if (pattern) expect(err.message).toMatch(pattern);
}

// A file of chosen section payloads with valid checksums (for content-level checks).
function container(payloads, magic = 'PLTR', version = 1) {
  const parts = [new Uint8Array([...utf8(magic), version])];
  for (const p of payloads) {
    const len = new Uint8Array(4), crc = new Uint8Array(4);
    new DataView(len.buffer).setUint32(0, p.length, true);
    new DataView(crc.buffer).setUint32(0, crc32(p), true);
    parts.push(len, p, crc);
  }
  return new Blob(parts);
}

// The sections' payloads.
function sections(bytes) {
  const view = new DataView(bytes.buffer, bytes.byteOffset), out = [];
  for (let at = 5; at < bytes.length;) {
    const n = view.getUint32(at, true);
    out.push(bytes.slice(at + 4, at + 4 + n));
    at += 8 + n;
  }
  return out;
}

// A one-sitting file taken apart: its headers and its streams uncompressed; `build` puts one together again
// from edited parts (each stream compressed, its raw length in the sitting header).
async function parts(blob) {
  const s = sections(await bytesOf(blob));
  const raw = await Promise.all(s.slice(4).map(inflate));
  return {
    file: json(s[0]), sitting: json(s[1]), project: s[2], audio: s[3], raw,
    async build({ file = this.file, sitting = this.sitting, raw = this.raw, extra = [] } = {}) {
      const streams = await Promise.all(raw.map(deflate));
      return container([utf8(file), utf8({ ...sitting, streams: raw.map(r => r.length) }),
                        this.project, this.audio, ...streams, ...extra]);
    },
  };
}

describe('round trip', () => {
  it('keeps the header, the project bytes, the operations and the audio exactly', async () => {
    const blob = await make();
    const r = await readRecording(blob);
    expect(r.header).toEqual({ name: 'Ana & Sam été', width: 320, height: 200, duration: 1500, audioType: 'audio/webm;codecs=opus',
                               created: r.header.created, opCount: OPS.length, eventCount: 0, viewport: null, start: null,
                               finalHash: null, solo: false });
    expect(typeof r.header.created).toBe('number');
    expect(await bytesOf(r.project)).toEqual(await bytesOf(PROJECT));
    expect(r.ops.map(e => e.op)).toEqual(OPS);
    expect(r.ops[1].op.state.brushFootprint).toBeInstanceOf(Float32Array);
    expect(Object.is(r.ops[1].op.state.brushFootprint[2], -0)).toBe(true);                   // bit for bit
    expect(r.ops.map(e => e.t)).toEqual([0, 250, 501, 751]);
    expect(await bytesOf(r.audio)).toEqual(await bytesOf(AUDIO));
    expect(r.audio.type).toBe(AUDIO.type);
    expect(blob.type).toBe('application/x-paletta-recording');
  });

  it('starts with "PLTR" and version 1, then the file header and one sitting of 13 sections', async () => {
    const bytes = await bytesOf(await make());
    expect([...bytes.subarray(0, 5)]).toEqual([0x50, 0x4c, 0x54, 0x52, 1]);
    const s = sections(bytes);
    expect(s.length).toBe(1 + SITTING_SECTIONS);
    expect(json(s[0])).toEqual({ name: 'Ana & Sam été', created: json(s[0]).created, sittings: [{ duration: 1500, continues: false }] });
    expect(json(s[1]).streams.length).toBe(10);
  });

  it('without audio: an empty audio section, no audio type', async () => {
    const r = await readRecording(await make({ audio: false }));
    expect(r.audio).toBe(null);
    expect(r.header.audioType).toBe('');
  });

  it('readRecordingInfo reads the headers alone (the rest may be missing)', async () => {
    const blob = await make();
    const full = await readRecording(blob);
    expect(await readRecordingInfo(blob)).toEqual(full.header);
    const s = sections(await bytesOf(blob));
    expect(await readRecordingInfo(blob.slice(0, 5 + 8 + s[0].length + 8 + s[1].length))).toEqual(full.header);
  });

  it('an operation is encoded when added, times never go back, and ops may come before start()', async () => {
    const w = new RecordingWriter({ name: 'n', width: 4, height: 4 });
    const op = { kind: 'stroke', id: 'h:1', state: { ...STATE, brushFootprint: null }, events: [1] };
    w.addOp(op, 100);
    op.events.push(2);
    op.state.tool = 2;
    w.start(PROJECT);
    w.addOp({ kind: 'mark', id: 'h:2' }, 50);
    await expect(new RecordingWriter({ name: 'n', width: 4, height: 4 }).finish()).rejects.toThrow(/start/);
    const r = await readRecording(await w.finish());
    expect(r.ops[0].op.events).toEqual([1]);
    expect(r.ops[0].op.state.tool).toBe(0);
    expect(r.ops.map(e => e.t)).toEqual([100, 100]);
    expect(r.header.duration).toBe(100);
  });

  it('keeps the events, the viewport, the start state, the final hash and solo', async () => {
    const events = [[0, 'v', 1.5, 0.25, 400, 300, 820, 1180], [3, 'u', 'tool', 1], [3, 'u', 'color', 0xc03020],
                    [7.6, 'p', 0, 5, 1, 100.25, 200.5, 0.31, 0, 0, 1], [9, 'p', 1, 5, 1, 101, 201, 0.33, 0, 0, 1], [20, 'k', 0, 'z', 'KeyZ', 2]];
    const w = new RecordingWriter({ name: 'teach', width: 320, height: 200 });
    w.start(PROJECT);
    OPS.forEach((op, i) => w.addOp(op, i * 2));
    w.setEvents(events);
    w.setMeta({ viewport: { w: 820, h: 1180, dpr: 2 }, start: { tool: 0, color: 0x112233 }, finalHash: 0x9e3779b9, solo: true });
    const blob = await w.finish();
    const r = await readRecording(blob);
    expect(r.events).toEqual([[0, 'v', 1.5, 0.25, 400, 300, 820, 1180], [3, 'u', 'tool', 1], [3, 'u', 'color', 0xc03020],
                              [8, 'p', 0, 5, 1, 100.25, 200.5, 0.31, 0, 0, 1], [9, 'p', 1, 5, 1, 101, 201, 0.33, 0, 0, 1],
                              [20, 'k', 0, 'z', 'KeyZ', 2]]);
    expect(r.header).toMatchObject({ eventCount: 6, viewport: { w: 820, h: 1180, dpr: 2 }, start: { tool: 0, color: 0x112233 },
                                     finalHash: 0x9e3779b9, solo: true, duration: 20 });
    expect(await readRecordingInfo(blob)).toEqual(r.header);
  });
});

describe('the operations stream', () => {
  const stroke = (id, fields = {}, state = {}) => ({ kind: 'stroke', id, layerId: 7, tiles: [3, 1, 2], endDab: true, cancelled: false,
    events: [0, 65536, 65536, 9, 32768, 32768], ...fields, state: { ...STATE, brushFootprint: null, ...state } });

  it('a footprint is stored only where the stroke is not `carried`; each comes back bit for bit', async () => {
    const big = new Float32Array(3 * 3 * 3).map((_, i) => i * 0.37 - 3);
    const ops = [stroke('h:1', {}, { brushFootprint: FOOTPRINT }), stroke('h:2', { carried: true }, { brushFootprint: big, brushSize: 2 }),
                 stroke('h:3', {}, { color: 7 }), stroke('h:4', {}, { brushFootprint: big, brushSize: 2 })];
    const blob = await make({ ops });
    const r = await readRecording(blob);
    const got = r.ops.map(e => e.op);
    expect(got[0].state.brushFootprint).toEqual(FOOTPRINT);
    expect(got[1]).toEqual({ ...ops[1], tiles: [1, 2, 3], state: { ...ops[1].state, brushFootprint: null } });   // from the carry
    expect(got[2].state.brushFootprint).toBe(null);
    expect(got[2].carried).toBeUndefined();
    expect(got[3].state.brushFootprint).toEqual(big);
    const p = await parts(blob);
    expect(p.raw[2].length).toBe((FOOTPRINT.length + big.length) * 4);                      // two footprints, as float32
    const stored = json(p.raw[0]).map(e => e.op);
    expect(stored.map(op => op['@f'])).toEqual([1, undefined, undefined, 1]);
    expect(stored.every(op => !('brushFootprint' in op.state))).toBe(true);
  });

  it('tiles sorted as differences; a state as its changes from the stroke before; read back whole', async () => {
    const ops = [{ kind: 'mark', id: 'h:0', seq: 1 }, stroke('h:1', { tiles: [40, 2, 41, 7] }),
                 { kind: 'layer', id: 'h:2', action: 'add', newId: 9 },
                 stroke('h:3', { tiles: new Set([5, 4]) }, { color: 0x112233 }), stroke('h:4', { tiles: [] }, { color: 0x112233, mixing: 1 })];
    const r = await readRecording(await make({ ops }));
    expect(r.ops.map(e => e.op.tiles)).toEqual([undefined, [2, 7, 40, 41], undefined, [4, 5], []]);
    expect(r.ops[3].op.state).toEqual({ ...STATE, brushFootprint: null, color: 0x112233 });
    expect(r.ops[4].op.state).toEqual({ ...STATE, brushFootprint: null, color: 0x112233, mixing: 1 });
    const stored = json((await parts(await make({ ops }))).raw[0]).map(e => e.op);
    expect(stored[1].tiles).toEqual([2, 5, 33, 1]);
    expect(stored[1].state).toEqual(STATE);
    expect(stored[3].state).toEqual({ color: 0x112233 });
    expect(stored[4].state).toEqual({ mixing: 1 });
  });

  it('a preset\'s grain and edge (phase 2) are kept as the state\'s changes like the rest, and read back whole', async () => {
    const ops = [stroke('h:1'), stroke('h:2', {}, { tool: 1, grain: 100, edge: 50 }), stroke('h:3', {}, { tool: 1, grain: 75, edge: 50 }),
                 stroke('h:4', {}, { grain: 0 })];
    const blob = await make({ ops });
    const r = await readRecording(blob);
    expect(r.ops.map(e => [e.op.state.tool, e.op.state.grain, e.op.state.edge])).toEqual([[0, 0, 0], [1, 100, 50], [1, 75, 50], [0, 0, 0]]);
    expect(json((await parts(blob)).raw[0]).map(e => e.op.state).slice(1)).toEqual([{ tool: 1, grain: 100, edge: 50 }, { grain: 75 },
                                                                                    { tool: 0, grain: 0, edge: 0 }]);
  });

  it('many strokes alike take little room, and read back exactly', async () => {
    const ops = Array.from({ length: 300 }, (_, i) => stroke('h:' + i, { seq: i + 1, carried: i > 0, tiles: [i % 50, 60, 61, 62] },
      { brushFootprint: new Float32Array(48 * 48 * 3).fill(i), brushSize: 47 }));
    const blob = await make({ ops, audio: false });
    expect(blob.size).toBeLessThan(48 * 48 * 3 * 4 / 2 + 300 * 40);       // one footprint, a few bytes a stroke
    const r = await readRecording(blob);
    expect(r.ops.length).toBe(300);
    expect(r.ops[299].op).toEqual({ ...ops[299], tiles: [49, 60, 61, 62], state: { ...ops[299].state, brushFootprint: null } });
  });

  it('a stroke\'s events go to their own stream and come back exactly; a stroke whose events do not fit stays JSON', async () => {
    const s = stroke('h:7', { events: [1, 9, 0, 117309415, 34996216, 9, 32768, 32768, 0, 117355558, 34922012, 9, 32768, 8192, 2, -5, 0, 7, 1 << 40,
                                       0x4c4d52, 50, 25, 2, 0, 117355000, 35000000, -3, 40000, 20000, 1, 0] });
    const odd = stroke('h:8', { events: [0, 1.5, 2, 3, 4, 5] });
    const blob = await make({ ops: [OPS[0], s, odd, OPS[3]] });
    const r = await readRecording(blob);
    expect(r.ops.map(e => e.op)).toEqual([OPS[0], { ...s, tiles: [1, 2, 3] }, { ...odd, tiles: [1, 2, 3] }, OPS[3]]);
    expect(json((await parts(blob)).raw[0]).map(e => e.op['@e'])).toEqual([undefined, 1, undefined, undefined]);
  });
});

describe('the events streams', () => {
  const POINTERS = [[3, 'p', 0, 5, 1, 100.25, 200.5, 0.31, 0, 0, 1], [4, 'p', 1, 5, 1, 268.59212239583337, 1 / 3, 0.17000000178813934, -12, 30, 1],
                    [4, 'p', 1, 6, 2, -0.5, 1e-9, 0.5, 0, 0, 1], [9, 'p', 2, 5, 1, 101, 201, 0, 0, 0, 0]];
  const OTHERS = [[0, 'v', 1.5, 0.25, 400, 300, 820, 1180, 10, 20, 1], [4, 'u', 'tool', 1], [9, 'c', 101, 201, 1, 0], [12, 'k', 0, 'z', 'KeyZ', 2]];
  const ordered = [OTHERS[0], POINTERS[0], POINTERS[1], OTHERS[1], POINTERS[2], POINTERS[3], OTHERS[2], OTHERS[3]];

  async function write(events) {
    const w = new RecordingWriter({ name: 'ev', width: 320, height: 200 });
    w.start(PROJECT);
    OPS.forEach((op, i) => w.addOp(op, i * 3));
    w.setEvents(events);
    return w.finish({ duration: 50 });
  }

  it('pointer samples in columns, the rest as JSON, in their order; from an EventLog or from arrays', async () => {
    const fromArrays = await readRecording(await write(ordered));
    expect(fromArrays.events).toEqual(ordered);
    const log = new EventLog();
    for (const e of ordered) log.push(e.slice());
    log.finish(0);
    expect((await readRecording(await write(log))).events).toEqual(ordered);
    expect(fromArrays.header.eventCount).toBe(8);
    // the player's read: no pointer samples, the rest in order
    expect((await readRecording(await write(ordered), { input: false })).events).toEqual(OTHERS);
  });

  it('a sample with a value the columns cannot hold is kept exactly, in its place', async () => {
    const odd = [[1, 'p', 0, 'mouse-1', 0, 5, 5, 0.5, 0, 0, 1], [3, 'p', 1, 5, 1, null, 3, 0.5, 0, 0, 1], [3, 'p', 1, 5, 1, 4, 3, 0.5, 0, 0, 1.5]];
    const events = [ordered[0], odd[0], ordered[1], odd[1], odd[2], ordered[2]];
    expect((await readRecording(await write(events))).events).toEqual(events);
  });

  it('damaged streams are refused (known-bad inputs)', async () => {
    const p = await parts(await write(ordered));
    expect((await readRecording(await p.build())).events).toEqual(ordered);                       // the control passes
    const withStream = (i, bytes) => { const raw = p.raw.slice(); raw[i] = bytes; return p.build({ raw }); };
    await rejects(await p.build({ sitting: { ...p.sitting, pointers: 5 } }), /events cannot be read/);
    await rejects(await p.build({ sitting: { ...p.sitting, others: 3 } }), /do not match/);
    await rejects(await p.build({ sitting: { ...p.sitting, opCount: 3 } }), /do not match/);
    await rejects(await p.build({ extra: [new Uint8Array(0)] }), /extra data/);                     // a section more
    await rejects(await withStream(1, p.raw[1].slice(0, p.raw[1].length - 2)), /operations cannot be read/);
    await rejects(await withStream(1, new Uint8Array([...p.raw[1], 0])), /operations cannot be read/);
    await rejects(await withStream(4, new Uint8Array([...p.raw[4], 0])), /events cannot be read/);
    await rejects(await withStream(3, utf8([[2, 0, 'v'], [1, 4, 'u', 'tool', 1], [4, 9, 'c'], [4, 12, 'k']])), /event is invalid/);
    await rejects(await withStream(3, utf8([[0, 0, 'v'], [1, 4, 'u', 'tool', 1], [4, 9, 'c'], [4, 2, 'k']])), /event is invalid/);
    await rejects(await withStream(5, p.raw[5].slice(0, 8)), /events cannot be read/);
    await rejects(await withStream(5, new Uint8Array([...p.raw[5], 1])), /events cannot be read/);
  });

  it('damaged operations are refused (known-bad inputs)', async () => {
    const p = await parts(await make());
    expect((await readRecording(await p.build())).ops.length).toBe(OPS.length);                   // the control passes
    const ops = json(p.raw[0]);
    const withOps = (list, raw = p.raw) => p.build({ raw: [utf8(list), ...raw.slice(1)] });
    await rejects(await withOps([...ops.slice(0, 3), { t: 751 }]), /operation is invalid/);
    await rejects(await withOps([ops[0], ops[1], ops[2], { ...ops[3], t: 1 }]), /operation is invalid/);
    await rejects(await p.build({ raw: [utf8('{nope'), ...p.raw.slice(1)] }), /operations cannot be read/);
    await rejects(await withOps([ops[0], { ...ops[1], op: { ...ops[1].op, tiles: [1, -1] } }, ops[2], ops[3]]), /operations cannot be read/);
    await rejects(await withOps([ops[0], { ...ops[1], op: { ...ops[1].op, state: 5 } }, ops[2], ops[3]]), /operations cannot be read/);
    // a footprint's bytes: one fewer, one more, its size unknown
    const fp = (bytes) => p.build({ raw: [p.raw[0], p.raw[1], bytes, ...p.raw.slice(3)] });
    await rejects(await fp(p.raw[2].slice(0, -1)), /operations cannot be read/);
    await rejects(await fp(new Uint8Array([...p.raw[2], 0, 0, 0, 0])), /operations cannot be read/);
    const noSize = { ...ops[1], op: { ...ops[1].op, state: { ...ops[1].op.state, brushSize: undefined } } };
    await rejects(await withOps([ops[0], noSize, ops[2], ops[3]]), /operations cannot be read/);
  });
});

describe('files of other versions, damaged files', () => {
  it('another magic (the old "PREC" recordings, a painting, a bundle) or another version is refused, with a clear error', async () => {
    const bytes = await bytesOf(await make());
    const notOurs = /not a Paletta recording, or it was made by another version of Paletta/;
    for (const start of [[0x50, 0x52, 0x45, 0x43, 3, 0], [0x50, 0x52, 0x45, 0x43, 1, 0], [0x50, 0x4c, 0x54, 0x50, 1], [0x50, 0x4c, 0x54, 0x42, 1]]) {
      const old = bytes.slice(); old.set(start);
      await rejects(new Blob([old]), notOurs);
      await rejects(new Blob([old]), notOurs, readRecordingInfo);
      await rejects(new Blob([old]), notOurs, splitRecording);
    }
    for (const version of [0, 2, 3, 4, 255]) {
      const other = bytes.slice(); other[4] = version;
      await rejects(new Blob([other]), /^This recording was made by another version of Paletta\.$/);
    }
    await rejects(new Blob([new Uint8Array([0x50, 0x4c])]), notOurs);
    await rejects(PROJECT, notOurs);
  });

  it('truncated anywhere', async () => {
    const bytes = await bytesOf(await make());
    for (let n = 0; n < bytes.length; n += 7) await rejects(new Blob([bytes.subarray(0, n)]));
    await rejects(new Blob([bytes.subarray(0, bytes.length - 1)]), /cut short/);
  });

  it('a flipped byte in any section fails its checksum; extra bytes at the end are refused', async () => {
    const bytes = await bytesOf(await make());
    for (let at = 9; at < bytes.length - 4; at += 53) {
      const bad = bytes.slice(); bad[at] ^= 0x10;
      await rejects(new Blob([bad]));
    }
    const inside = bytes.slice(); inside[bytes.length - 300] ^= 1;
    await rejects(new Blob([inside]), /checksum/);
    await rejects(new Blob([bytes, new Uint8Array([0])]), /extra data/);
  });

  it('valid checksums but invalid headers (known-bad inputs)', async () => {
    const p = await parts(await make());
    expect((await readRecording(await p.build())).ops.length).toBe(OPS.length);                   // the control passes
    await rejects(container([utf8('{nope'), ...sections(await bytesOf(await p.build())).slice(1)]), /header cannot be read/);
    await rejects(await p.build({ file: { ...p.file, sittings: [{ duration: 1, continues: true }] } }), /header is invalid/);
    await rejects(await p.build({ file: { ...p.file, sittings: [] } }), /header is invalid/);
    await rejects(await p.build({ file: { ...p.file, name: 5 } }), /header is invalid/);
    await rejects(await p.build({ sitting: { ...p.sitting, width: 0 } }), /header is invalid/);
    await rejects(await p.build({ sitting: { ...p.sitting, solo: undefined } }), /header is invalid/);
    await rejects(await p.build({ sitting: { ...p.sitting, viewport: { w: 1, h: 1 } } }), /header is invalid/);
    const head = sections(await bytesOf(await p.build()));
    await rejects(container([...head.slice(0, 1 + SITTING_SECTIONS - 1)]), /cut short/);
  });
});

describe('sittings', () => {
  async function sitting({ duration, audio = false, name = 'sitting', id = 'h:1' }) {
    const w = new RecordingWriter({ name, width: 320, height: 200, audio });
    w.start(PROJECT);
    w.addOp(OPS[0], 0);
    w.addOp({ ...OPS[1], id }, duration / 2);
    return w.finish({ audioBlob: AUDIO, audioType: AUDIO.type, duration });
  }

  it('joined into one file, each keeps its sections byte for byte; split again, each reads alone', async () => {
    const a = await sitting({ duration: 1000, audio: true, name: 'Portrait' }), b = await sitting({ duration: 2500, id: 'h:2' });
    const c = await sitting({ duration: 400, id: 'h:3' });
    const joined = await joinRecording({}, [{ blob: a }, { blob: b, continues: true }, { blob: c, continues: false }]);
    const s = sections(await bytesOf(joined));
    expect(s.length).toBe(1 + 3 * SITTING_SECTIONS);
    expect(json(s[0])).toEqual({ name: 'Portrait', created: json(s[0]).created,
      sittings: [{ duration: 1000, continues: false }, { duration: 2500, continues: true }, { duration: 400, continues: false }] });
    for (const [k, blob] of [a, b, c].entries()) {
      expect(s.slice(1 + k * SITTING_SECTIONS, 1 + (k + 1) * SITTING_SECTIONS)).toEqual(sections(await bytesOf(blob)).slice(1));
    }
    await rejects(joined, /several sittings/);
    await rejects(joined, /several sittings/, readRecordingInfo);
    const split = await splitRecording(joined);
    expect(split.name).toBe('Portrait');
    expect(split.sittings.map(x => [x.duration, x.continues])).toEqual([[1000, false], [2500, true], [400, false]]);
    for (const [k, blob] of [a, b, c].entries()) {
      const [got, want] = [await readRecording(split.sittings[k].blob), await readRecording(blob)];
      expect(got.ops).toEqual(want.ops);
      expect(got.header).toEqual({ ...want.header, name: 'Portrait', created: got.header.created });
      expect(await bytesOf(got.project)).toEqual(await bytesOf(want.project));
    }
    expect(await bytesOf((await readRecording(split.sittings[0].blob)).audio)).toEqual(await bytesOf(AUDIO));
  });

  it('the first never continues; a file of one sitting splits into itself; joining needs files of one sitting', async () => {
    const a = await sitting({ duration: 10 });
    const one = await splitRecording(await joinRecording({ name: 'n' }, [{ blob: a, continues: true }]));
    expect(one.sittings.map(s => s.continues)).toEqual([false]);
    expect(one.name).toBe('n');
    expect((await splitRecording(a)).sittings.length).toBe(1);
    await expect(joinRecording({}, [])).rejects.toThrow();
    await expect(joinRecording({}, [{ blob: await joinRecording({}, [{ blob: a }, { blob: a }]) }])).rejects.toThrow(/several sittings/);
  });

  it('damaged files of several sittings are refused (known-bad inputs)', async () => {
    const a = await sitting({ duration: 100 }), b = await sitting({ duration: 200 });
    const A = sections(await bytesOf(a)).slice(1), B = sections(await bytesOf(b)).slice(1);
    const head = (h) => utf8({ name: 'x', created: 1, sittings: [{ duration: 100, continues: false }, { duration: 200, continues: true }], ...h });
    expect((await splitRecording(container([head(), ...A, ...B]))).sittings.length).toBe(2);          // the control passes
    await rejects(container([head(), ...A]), /cut short/, splitRecording);                              // a sitting missing
    await rejects(container([head(), ...A, ...B, ...B]), /extra data/, splitRecording);
    await rejects(container([head({ sittings: [{ duration: -1, continues: false }] }), ...A]), /header is invalid/, splitRecording);
    const good = await bytesOf(container([head(), ...A, ...B]));
    const flipped = good.slice(); flipped[good.length - 20] ^= 4;
    await rejects(new Blob([flipped]), /checksum/, splitRecording);
  });
});

describe('a painting with its recording ("PLTB")', () => {
  const PAINTING = new Blob([new Uint8Array([0x50, 0x4c, 0x54, 0x50, 1, 0, 0, 0, 42, 43, 44])]);

  it('keeps both byte for byte; neither reader takes the other\'s file', async () => {
    const rec = await make();
    const bundle = await writeBundle(PAINTING, rec);
    expect([...(await bytesOf(bundle)).subarray(0, 5)]).toEqual([0x50, 0x4c, 0x54, 0x42, 1]);
    const got = await readBundle(bundle);
    expect(await bytesOf(got.painting)).toEqual(await bytesOf(PAINTING));
    expect(await bytesOf(got.recording)).toEqual(await bytesOf(rec));
    await rejects(bundle, /not a Paletta recording/);
    await rejects(rec, /not a Paletta painting with its recording/, readBundle);
  });

  it('damaged or of another version: refused (known-bad inputs)', async () => {
    const bytes = await bytesOf(await writeBundle(PAINTING, await make()));
    const other = bytes.slice(); other[4] = 2;
    await rejects(new Blob([other]), /made by another version/, readBundle);
    await rejects(new Blob([bytes.subarray(0, bytes.length - 3)]), /cut short/, readBundle);
    await rejects(new Blob([bytes, new Uint8Array(1)]), /extra data/, readBundle);
  });
});

describe('the e2e fixture recordings', () => {
  const dir = new URL('../e2e/fixtures/recordings/', import.meta.url);
  const files = readdirSync(dir).filter(f => f.endsWith('.paletta-rec'));

  it('are in this format, alone, with the window and the picture at their end', async () => {
    expect(files.length).toBeGreaterThan(0);
    for (const f of files) {
      expect(f).not.toMatch(/_v\d/);
      const r = await readRecording(new Blob([readFileSync(new URL(f, dir))]));
      expect(r.header.solo).toBe(true);
      expect(Number.isSafeInteger(r.header.finalHash)).toBe(true);
      expect(r.header.viewport).not.toBe(null);
      expect(r.ops.length).toBe(r.header.opCount);
      expect(r.events.some(e => e[1] === 'p')).toBe(true);
    }
  });
});
