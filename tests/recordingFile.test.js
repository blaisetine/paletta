// Recording container (.paletta-rec): round trip, header-only reads, and rejection of damaged files.
import { describe, it, expect } from 'vitest';
import { RecordingWriter, readRecording, readRecordingInfo, readRecordingFile, writeRecordingBundle, isRecordingFile, RecordingFileError } from '../js/recording/recordingFile.js';
import { crc32 } from '../js/projectFile.js';
import { EventLog } from '../js/recording/eventLog.js';
import { readFileSync } from 'node:fs';

const PROJECT = new Blob([new Uint8Array([0x50, 0x4c, 0x54, 0x41, 1, 0, 0, 0, 9, 8, 7, 6, 5])]);
const AUDIO = new Blob([new Uint8Array(Array.from({ length: 777 }, (_, i) => (i * 31) & 0xff))], { type: 'audio/webm;codecs=opus' });
const OPS = [
  { kind: 'mark', id: 'h:0', seq: 1 },
  { kind: 'stroke', id: 'h:1', seq: 2, layerId: 7, tiles: [0, 1], state: { tool: 1, brushFootprint: 'AAAA' }, events: [0, 65536, 65536, 1, 0.5], endDab: true, cancelled: false },
  { kind: 'layer', id: 'g:0', seq: 3, action: 'add', newId: 1234 },
  { kind: 'undo', id: 'h:2', seq: 4, target: 'h:1' },
];

async function make({ audio = true, name = 'Ana & Sam été' } = {}) {
  const w = new RecordingWriter({ name, width: 320, height: 200, audio });
  w.start(PROJECT);
  OPS.forEach((op, i) => w.addOp(op, i * 250.4));
  return w.finish({ audioBlob: AUDIO, audioType: AUDIO.type, duration: 1500 });
}

const bytesOf = async (blob) => new Uint8Array(await blob.arrayBuffer());

async function rejects(blob, pattern) {
  let err = null;
  try { await readRecording(blob); } catch (e) { err = e; }
  expect(err).toBeInstanceOf(RecordingFileError);
  if (pattern) expect(err.message).toMatch(pattern);
}

// A container with chosen section payloads and valid checksums (for content-level checks).
function container(sections, version = 1) {
  const parts = [new Uint8Array([0x50, 0x52, 0x45, 0x43, version & 0xff, version >> 8])];
  for (const p of sections) {
    const len = new Uint8Array(4), crc = new Uint8Array(4);
    new DataView(len.buffer).setUint32(0, p.length, true);
    new DataView(crc.buffer).setUint32(0, crc32(p), true);
    parts.push(len, p, crc);
  }
  return new Blob(parts);
}
// The sections' payload ranges.
function sections(bytes) {
  const view = new DataView(bytes.buffer, bytes.byteOffset), out = [];
  for (let at = 6; at < bytes.length;) {
    const n = view.getUint32(at, true);
    out.push({ start: at + 4, end: at + 4 + n });
    at += 8 + n;
  }
  return out;
}
const utf8 = (v) => new TextEncoder().encode(typeof v === 'string' ? v : JSON.stringify(v));
const HEADER = { name: 'x', width: 10, height: 10, duration: 0, audioType: '', created: 1, opCount: 1 };

describe('recording container round trip', () => {
  it('keeps the header, the project bytes, the operations and the audio exactly', async () => {
    const blob = await make();
    const r = await readRecording(blob);
    expect(r.header).toMatchObject({ name: 'Ana & Sam été', width: 320, height: 200, duration: 1500,
                                     audioType: 'audio/webm;codecs=opus', opCount: OPS.length });
    expect(typeof r.header.created).toBe('number');
    expect(await bytesOf(r.project)).toEqual(await bytesOf(PROJECT));
    expect(r.ops.map(e => e.op)).toEqual(OPS);
    expect(r.ops.map(e => e.t)).toEqual([0, 250, 501, 751]);
    expect(await bytesOf(r.audio)).toEqual(await bytesOf(AUDIO));
    expect(r.audio.type).toBe(AUDIO.type);
    expect(await isRecordingFile(blob)).toBe(true);
    expect(await isRecordingFile(PROJECT)).toBe(false);
  });

  it('without audio: no audio section content, empty audio type', async () => {
    const r = await readRecording(await make({ audio: false }));
    expect(r.audio).toBe(null);
    expect(r.header.audioType).toBe('');
  });

  it('readRecordingInfo reads the header alone (the rest may be missing)', async () => {
    const blob = await make();
    const full = await readRecording(blob);
    expect(await readRecordingInfo(blob)).toEqual(full.header);
    const headLen = new DataView((await bytesOf(blob)).buffer).getUint32(6, true);
    expect(await readRecordingInfo(blob.slice(0, 6 + 4 + headLen + 4))).toEqual(full.header);
  });

  it('an operation is frozen when added, times never go back, and ops may come before start()', async () => {
    const w = new RecordingWriter({ name: 'n', width: 4, height: 4 });
    const op = { kind: 'stroke', id: 'h:1', events: [1] };
    w.addOp(op, 100);
    op.events.push(2);
    w.start(PROJECT);
    w.addOp({ kind: 'mark', id: 'h:2' }, 50);
    await expect(new RecordingWriter({ name: 'n', width: 4, height: 4 }).finish()).rejects.toThrow(/start/);
    const r = await readRecording(await w.finish());
    expect(r.ops[0].op.events).toEqual([1]);
    expect(r.ops.map(e => e.t)).toEqual([100, 100]);
    expect(r.header.duration).toBe(100);
  });
});

describe('version 2: the events beside the operations', () => {
  const EVENTS = [[0, 'v', 1.5, 0.25, 400, 300, 820, 1180], [3, 'u', 'tool', 1], [3, 'u', 'color', 0xc03020],
                  [7.6, 'p', 0, 5, 1, 100.25, 200.5, 0.31, 0, 0, 1], [9, 'p', 1, 5, 1, 101, 201, 0.33, 0, 0, 1], [20, 'k', 0, 'z', 'KeyZ', 2]];

  it('keeps the events (compressed), the viewport, the start state, the final hash and solo', async () => {
    const w = new RecordingWriter({ name: 'teach', width: 320, height: 200 });
    w.start(PROJECT);
    OPS.forEach((op, i) => w.addOp(op, i * 2));
    w.setEvents(EVENTS);
    w.setMeta({ viewport: { w: 820, h: 1180, dpr: 2 }, start: { tool: 0, color: 0x112233 }, finalHash: 0x9e3779b9, solo: true });
    const blob = await w.finish();
    const r = await readRecording(blob);
    expect(r.events).toEqual([[0, 'v', 1.5, 0.25, 400, 300, 820, 1180], [3, 'u', 'tool', 1], [3, 'u', 'color', 0xc03020],
                              [8, 'p', 0, 5, 1, 100.25, 200.5, 0.31, 0, 0, 1], [9, 'p', 1, 5, 1, 101, 201, 0.33, 0, 0, 1],
                              [20, 'k', 0, 'z', 'KeyZ', 2]]);
    expect(r.header).toMatchObject({ version: 3, eventCount: 6, viewport: { w: 820, h: 1180, dpr: 2 },
                                     start: { tool: 0, color: 0x112233 }, finalHash: 0x9e3779b9, solo: true, duration: 20 });
    expect(r.header._events).toBeUndefined();
    expect(r.header._ops).toBeUndefined();
    expect(await readRecordingInfo(blob)).toEqual(r.header);
  });

  it('the operations are compressed: many alike take little room, and read back exactly', async () => {
    const w = new RecordingWriter({ name: 'many', width: 320, height: 200 });
    w.start(PROJECT);
    const op = { kind: 'stroke', id: 'h:1', layerId: 7, tiles: [0, 1, 2, 3], events: Array.from({ length: 200 }, (_, i) => i % 7) };
    for (let i = 0; i < 300; i++) w.addOp({ ...op, seq: i + 1 }, i);
    const blob = await w.finish();
    const json = JSON.stringify(Array.from({ length: 300 }, (_, i) => ({ t: i, op: { ...op, seq: i + 1 } }))).length;
    expect(blob.size).toBeLessThan(json / 10);
    const r = await readRecording(blob);
    expect(r.ops.length).toBe(300);
    expect(r.ops[299]).toEqual({ t: 299, op: { ...op, seq: 300 } });
  });

  it('a version 1 file (four sections, no events) still reads, with no events', async () => {
    const v1 = [utf8(HEADER), new Uint8Array([1]), utf8([{ t: 0, op: { kind: 'mark' } }]), new Uint8Array(0)];
    const r = await readRecording(container(v1, 1));
    expect(r.events).toEqual([]);
    expect(r.header).toMatchObject({ version: 1, eventCount: 0, viewport: null, finalHash: null, solo: false });
  });

  it('events that do not match the header, go back in time or are malformed are refused (known-bad inputs)', async () => {
    const events = [[0, 'u', 'tool', 1], [5, 'p', 0]];
    const OPS = utf8([{ t: 0, op: { kind: 'mark' } }]);
    const ops = { encoding: 'json', length: OPS.length };
    const H2 = (ev) => utf8({ ...HEADER, ops, events: { count: ev.length, encoding: 'json', length: utf8(ev).length } });
    const v2 = (header, ev) => container([header, new Uint8Array([1]), OPS, new Uint8Array(0), utf8(ev)], 2);
    expect((await readRecording(v2(H2(events), events))).events).toEqual(events);      // the control passes
    await rejects(v2(utf8({ ...HEADER, ops, events: { count: 3, encoding: 'json', length: utf8(events).length } }), events), /do not match/);
    // the operations' entry: needed, and their length checked
    await rejects(v2(utf8({ ...HEADER, events: { count: 2, encoding: 'json', length: utf8(events).length } }), events), /header is invalid/);
    await rejects(v2(utf8({ ...HEADER, ops: { ...ops, length: ops.length + 1 }, events: { count: 2, encoding: 'json', length: utf8(events).length } }), events),
                  /operations do not match/);
    const back = [[5, 'u', 'tool', 1], [1, 'p', 0]];
    await rejects(v2(H2(back), back), /event is invalid/);
    const noKind = [[0, 3]];
    await rejects(v2(H2(noKind), noKind), /event is invalid/);
    await rejects(v2(utf8(HEADER), events), /header is invalid/);                     // version 2 needs the events entry
    await rejects(container([H2(events), new Uint8Array([1]), OPS, new Uint8Array(0)], 2), /cut short/);
  });
});

describe('damaged recordings are rejected with a readable error', () => {
  it('wrong magic, a newer or unknown version', async () => {
    const bytes = await bytesOf(await make());
    const bad = bytes.slice(); bad[0] = 0x51;
    await rejects(new Blob([bad]), /not a Paletta recording/);
    const newer = bytes.slice(); newer[4] = 5;
    await rejects(new Blob([newer]), /newer version/);
    const bundle = bytes.slice(); bundle[4] = 4;                  // a bundle is split by readRecordingFile
    await rejects(new Blob([bundle]), /several recordings/);
    const zero = bytes.slice(); zero[4] = 0;
    await rejects(new Blob([zero]), /not supported/);
    await rejects(new Blob([new Uint8Array([0x50, 0x52])]), /too short/);
    await expect(readRecordingInfo(new Blob([bad]))).rejects.toBeInstanceOf(RecordingFileError);
  });

  it('truncated anywhere', async () => {
    const bytes = await bytesOf(await make());
    for (let n = 0; n < bytes.length; n += 7) await rejects(new Blob([bytes.subarray(0, n)]));
    await rejects(new Blob([bytes.subarray(0, bytes.length - 1)]), /cut short/);
  });

  it('a flipped byte in any section fails its checksum; extra bytes at the end are refused', async () => {
    const bytes = await bytesOf(await make());
    for (let at = 10; at < bytes.length - 4; at += 53) {
      const bad = bytes.slice(); bad[at] ^= 0x10;
      await rejects(new Blob([bad]));
    }
    const largest = sections(bytes).sort((a, b) => (b.end - b.start) - (a.end - a.start))[0];
    const inside = bytes.slice(); inside[(largest.start + largest.end) >> 1] ^= 1;     // inside a section's payload
    await rejects(new Blob([inside]), /checksum/);
    await rejects(new Blob([bytes, new Uint8Array([0])]), /extra data/);
  });

  it('valid checksums but invalid content (known-bad inputs)', async () => {
    const good = [utf8(HEADER), new Uint8Array([1]), utf8([{ t: 0, op: { kind: 'mark' } }]), new Uint8Array(0)];
    expect((await readRecording(container(good))).ops.length).toBe(1);       // the control passes
    await rejects(container([utf8('{nope'), ...good.slice(1)]), /header/);
    await rejects(container([utf8({ ...HEADER, width: 0 }), ...good.slice(1)]), /header is invalid/);
    await rejects(container([utf8({ ...HEADER, opCount: 2 }), ...good.slice(1)]), /do not match/);
    await rejects(container([good[0], good[1], utf8('[{"t":0}]'), good[3]]), /operation is invalid/);
    await rejects(container([utf8({ ...HEADER, opCount: 2 }), good[1], utf8([{ t: 5, op: { kind: 'a' } }, { t: 1, op: { kind: 'b' } }]), good[3]]),
                  /operation is invalid/);
    await rejects(container(good.slice(0, 3)), /cut short/);
  });
});

describe('version 3: a bundle of segments, with the painting', () => {
  const PAINTING = new Blob([new Uint8Array([0x50, 0x4c, 0x54, 0x41, 1, 0, 0, 0, 42, 43, 44])]);

  async function segment({ duration, audio = false, name = 'sitting' }) {
    const w = new RecordingWriter({ name, width: 320, height: 200, audio });
    w.start(PROJECT);
    w.addOp(OPS[0], 0);
    w.addOp(OPS[1], duration / 2);
    return w.finish({ audioBlob: AUDIO, audioType: AUDIO.type, duration });
  }

  it('keeps every segment byte for byte, their continuity and the painting; each segment reads alone', async () => {
    const a = await segment({ duration: 1000, audio: true, name: 'Portrait' }), b = await segment({ duration: 2500 }), c = await segment({ duration: 400 });
    const bundle = await writeRecordingBundle({}, [{ blob: a }, { blob: b, continues: true }, { blob: c, continues: false }], PAINTING);
    expect(await isRecordingFile(bundle)).toBe(true);
    const info = await readRecordingInfo(bundle);
    expect(info).toMatchObject({ version: 4, name: 'Portrait', width: 320, height: 200, duration: 3900, painting: true,
                                 segments: [{ duration: 1000, continues: false }, { duration: 2500, continues: true }, { duration: 400, continues: false }] });
    const parts = await readRecordingFile(bundle);
    expect(parts.segments.length).toBe(3);
    for (const [i, blob] of [a, b, c].entries()) expect(await bytesOf(parts.segments[i].blob)).toEqual(await bytesOf(blob));
    expect(parts.segments.map(s => s.continues)).toEqual([false, true, false]);
    expect(await bytesOf(parts.painting)).toEqual(await bytesOf(PAINTING));
    const first = await readRecording(parts.segments[0].blob);
    expect(await bytesOf(first.audio)).toEqual(await bytesOf(AUDIO));
    expect((await readRecording(parts.segments[1].blob)).header.duration).toBe(2500);
    await rejects(bundle, /several recordings/);
  });

  it('the first segment never continues; without a painting there is none; a plain file is one segment', async () => {
    const a = await segment({ duration: 10 });
    const parts = await readRecordingFile(await writeRecordingBundle({ name: 'n' }, [{ blob: a, continues: true }]));
    expect(parts.segments.map(s => s.continues)).toEqual([false]);
    expect(parts.painting).toBe(null);
    expect(parts.info.name).toBe('n');
    const plain = await readRecordingFile(a);
    expect(plain.segments.length).toBe(1);
    expect(plain.segments[0].blob).toBe(a);
    expect(plain.painting).toBe(null);
    await expect(writeRecordingBundle({}, [])).rejects.toThrow();
    await expect(writeRecordingBundle({}, [{ blob: await writeRecordingBundle({}, [{ blob: a }]) }])).rejects.toThrow(/bundle/);
  });

  it('damaged bundles are refused (known-bad inputs)', async () => {
    const a = await segment({ duration: 100 }), b = await segment({ duration: 200 });
    const A = await bytesOf(a), B = await bytesOf(b), P = await bytesOf(PAINTING);
    const head = (h) => utf8({ name: 'x', width: 10, height: 10, created: 1, duration: 300, painting: false,
                               segments: [{ duration: 100, continues: false }, { duration: 200, continues: true }], ...h });
    const split = (blob) => readRecordingFile(blob).then(() => null, (e) => e);
    const refused = async (blob, pattern) => {
      const e = await split(blob);
      expect(e).toBeInstanceOf(RecordingFileError);
      expect(e.message).toMatch(pattern);
    };
    expect((await readRecordingFile(container([head(), A, B], 4))).segments.length).toBe(2);            // the control passes
    expect((await readRecordingFile(container([head({ painting: true }), A, B, P], 4))).painting).not.toBe(null);
    await refused(container([head({ segments: [{ duration: 100, continues: true }] }), A], 4), /header is invalid/);
    await refused(container([head({ segments: [] })], 4), /header is invalid/);
    await refused(container([head({ segments: [{ duration: -1, continues: false }] }), A], 4), /header is invalid/);
    await refused(container([head({ painting: 'yes' }), A, B], 4), /header is invalid/);
    await refused(container([head(), A], 4), /cut short/);                                                  // a segment missing
    await refused(container([head({ painting: true }), A, B], 4), /cut short/);                             // the painting missing
    await refused(container([head(), A, B, P], 4), /extra data/);
    await refused(container([head(), A, await bytesOf(container([head(), A, B], 4))], 4), /part of it is invalid/);
    await refused(container([head(), A, new Uint8Array([1, 2, 3, 4, 5, 6, 7])], 4), /not a Paletta recording/);
    const good = await bytesOf(container([head(), A, B], 4));
    const flipped = good.slice(); flipped[good.length - 20] ^= 4;
    await refused(new Blob([flipped]), /checksum/);
  });
});

describe('version 3: compact streams, exact', () => {
  const STROKE = { kind: 'stroke', id: 'h:7', seq: 2, layerId: 3, tiles: [4, 5], state: { tool: 0, brushSize: 12 }, endDab: true, cancelled: false,
                   events: [1, 9, 0, 117309415, 34996216, 9, 32768, 0, 117355558, 34922012, 9, 32768, 2, -5, 0, 7, 1 << 40,
                            0, 117355000, 35000000, -3, 40000, 1, 0] };
  const POINTERS = [[3, 'p', 0, 5, 1, 100.25, 200.5, 0.31, 0, 0, 1], [4, 'p', 1, 5, 1, 268.59212239583337, 1 / 3, 0.17000000178813934, -12, 30, 1],
                    [4, 'p', 1, 6, 2, -0.5, 1e-9, 0.5, 0, 0, 1], [9, 'p', 2, 5, 1, 101, 201, 0, 0, 0, 0]];
  const OTHERS = [[0, 'v', 1.5, 0.25, 400, 300, 820, 1180, 10, 20, 1], [4, 'u', 'tool', 1], [9, 'c', 101, 201, 1, 0], [12, 'k', 0, 'z', 'KeyZ', 2]];
  const ordered = [OTHERS[0], POINTERS[0], POINTERS[1], OTHERS[1], POINTERS[2], POINTERS[3], OTHERS[2], OTHERS[3]];

  async function write(events, { ops = [OPS[0], STROKE, OPS[2]] } = {}) {
    const w = new RecordingWriter({ name: 'v3', width: 320, height: 200 });
    w.start(PROJECT);
    ops.forEach((op, i) => w.addOp(op, i * 3));
    w.setEvents(events);
    return w.finish({ duration: 50 });
  }

  it('a stroke\'s events go to their own stream and come back exactly; a stroke that does not fit stays JSON', async () => {
    const odd = { ...STROKE, id: 'h:8', events: [0, 1.5, 2, 3, 4] };       // not whole numbers: kept as they are
    const r = await readRecording(await write([], { ops: [OPS[0], STROKE, odd, OPS[3]] }));
    expect(r.ops.map(e => e.op)).toEqual([OPS[0], STROKE, odd, OPS[3]]);
    expect(r.ops[1].op['@e']).toBeUndefined();
  });

  it('pointer samples in columns, the rest as JSON, in their order; from an EventLog or from arrays', async () => {
    const fromArrays = await readRecording(await write(ordered));
    expect(fromArrays.events).toEqual(ordered);
    const log = new EventLog();
    for (const e of ordered) log.push(e.slice());
    log.finish(0);
    expect((await readRecording(await write(log))).events).toEqual(ordered);
    expect(fromArrays.header).toMatchObject({ version: 3, eventCount: 8 });
    // the player's read: no pointer samples, the rest in order
    expect((await readRecording(await write(ordered), { input: false })).events).toEqual(OTHERS);
  });

  it('a sample with a value the columns cannot hold is kept exactly, in its place', async () => {
    const odd = [[1, 'p', 0, 'mouse-1', 0, 5, 5, 0.5, 0, 0, 1], [3, 'p', 1, 5, 1, null, 3, 0.5, 0, 0, 1], [3, 'p', 1, 5, 1, 4, 3, 0.5, 0, 0, 1.5]];
    const events = [ordered[0], odd[0], ordered[1], odd[1], odd[2], ordered[2]];
    expect((await readRecording(await write(events))).events).toEqual(events);
  });

  it('a version 2 recording made by the app reads, and written again in version 3 it is the same and smaller', async () => {
    const v2 = new Blob([readFileSync(new URL('../e2e/fixtures/recordings/sketch_4_layers_zoom.paletta-rec', import.meta.url))]);
    const a = await readRecording(v2);
    expect(a.header.version).toBe(2);
    const w = new RecordingWriter({ name: a.header.name, width: a.header.width, height: a.header.height });
    w.start(a.project);
    for (const e of a.ops) w.addOp(e.op, e.t);
    w.setEvents(a.events);
    w.setMeta({ viewport: a.header.viewport, start: a.header.start, finalHash: a.header.finalHash, solo: a.header.solo });
    const v3 = await w.finish({ duration: a.header.duration });
    const b = await readRecording(v3);
    expect(b.ops).toEqual(a.ops);
    expect(b.events).toEqual(a.events);
    expect(b.header).toMatchObject({ ...a.header, version: 3, created: b.header.created });
    expect(v3.size).toBeLessThan(v2.size * 0.75);
  });

  it('damaged streams are refused (known-bad inputs)', async () => {
    const good = await bytesOf(await write(ordered));
    const secs = sections(good);
    const header = JSON.parse(new TextDecoder().decode(good.subarray(secs[0].start, secs[0].end)));
    const rebuild = (h, payloads) => container([utf8(h), ...payloads], 3);
    const payloads = secs.slice(1).map(r => good.slice(r.start, r.end));
    expect((await readRecording(rebuild(header, payloads))).events).toEqual(ordered);              // the control passes
    await rejects(rebuild({ ...header, streams: header.streams.slice(1) }, payloads), /header is invalid/);
    await rejects(rebuild({ ...header, events: { ...header.events, pointers: 5 } }, payloads), /events cannot be read/);
    await rejects(rebuild({ ...header, events: { ...header.events, count: 3 } }, payloads), /do not match/);
    await rejects(rebuild(header, [...payloads, new Uint8Array(0)]), /extra data/);                // a section more
    // uncompressed streams, edited: a stroke's events cut short, extra sample bytes, a place that goes back
    const plain = { ...header, encoding: 'none' };
    const raw = await Promise.all(payloads.map(async (p, i) => (i >= 2 && i < 11) ? new Uint8Array(await new Response(
      new Blob([p]).stream().pipeThrough(new DecompressionStream('deflate-raw'))).arrayBuffer()) : p));
    expect((await readRecording(rebuild(plain, raw))).events).toEqual(ordered);                       // the control passes
    const withStream = (i, bytes) => { const r = raw.slice(); r[2 + i] = bytes; const h = { ...plain, streams: plain.streams.slice() }; h.streams[i] = bytes.length; return rebuild(h, r); };
    await rejects(withStream(1, raw[3].slice(0, raw[3].length - 2)), /operations cannot be read/);
    await rejects(withStream(1, new Uint8Array([...raw[3], 0])), /operations cannot be read/);
    await rejects(withStream(3, new Uint8Array([...raw[5], 0])), /events cannot be read/);
    await rejects(withStream(2, utf8(JSON.stringify([[2, 0, 'v'], [1, 4, 'u', 'tool', 1], [4, 9, 'c'], [4, 12, 'k']]))), /event is invalid/);
    await rejects(withStream(2, utf8(JSON.stringify([[0, 0, 'v'], [1, 4, 'u', 'tool', 1], [4, 9, 'c'], [4, 2, 'k']]))), /event is invalid/);
    await rejects(withStream(4, raw[6].slice(0, 8)), /events cannot be read/);
    await rejects(withStream(4, new Uint8Array([...raw[6], 1])), /events cannot be read/);
  });
});
