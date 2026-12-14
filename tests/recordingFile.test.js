// Recording container (.paletta-rec): round trip, header-only reads, and rejection of damaged files.
import { describe, it, expect } from 'vitest';
import { RecordingWriter, readRecording, readRecordingInfo, readRecordingFile, writeRecordingBundle, isRecordingFile, RecordingFileError } from '../js/recording/recordingFile.js';
import { crc32 } from '../js/projectFile.js';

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
    expect(r.header).toMatchObject({ version: 2, eventCount: 6, viewport: { w: 820, h: 1180, dpr: 2 },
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
    const newer = bytes.slice(); newer[4] = 4;
    await rejects(new Blob([newer]), /newer version/);
    const bundle = bytes.slice(); bundle[4] = 3;                  // a bundle is split by readRecordingFile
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
    const last = bytes.slice(); last[bytes.length - 6] ^= 1;    // inside the events, the last section
    await rejects(new Blob([last]), /checksum/);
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
    expect(info).toMatchObject({ version: 3, name: 'Portrait', width: 320, height: 200, duration: 3900, painting: true,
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
    expect((await readRecordingFile(container([head(), A, B], 3))).segments.length).toBe(2);            // the control passes
    expect((await readRecordingFile(container([head({ painting: true }), A, B, P], 3))).painting).not.toBe(null);
    await refused(container([head({ segments: [{ duration: 100, continues: true }] }), A], 3), /header is invalid/);
    await refused(container([head({ segments: [] })], 3), /header is invalid/);
    await refused(container([head({ segments: [{ duration: -1, continues: false }] }), A], 3), /header is invalid/);
    await refused(container([head({ painting: 'yes' }), A, B], 3), /header is invalid/);
    await refused(container([head(), A], 3), /cut short/);                                                  // a segment missing
    await refused(container([head({ painting: true }), A, B], 3), /cut short/);                             // the painting missing
    await refused(container([head(), A, B, P], 3), /extra data/);
    await refused(container([head(), A, await bytesOf(container([head(), A, B], 3))], 3), /part of it is invalid/);
    await refused(container([head(), A, new Uint8Array([1, 2, 3, 4, 5, 6, 7])], 3), /not a Paletta recording/);
    const good = await bytesOf(container([head(), A, B], 3));
    const flipped = good.slice(); flipped[good.length - 20] ^= 4;
    await refused(new Blob([flipped]), /checksum/);
  });
});
