// Recording container (.paletta-rec): round trip, header-only reads, and rejection of damaged files.
import { describe, it, expect } from 'vitest';
import { RecordingWriter, readRecording, readRecordingInfo, isRecordingFile, RecordingFileError } from '../js/recording/recordingFile.js';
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

describe('damaged recordings are rejected with a readable error', () => {
  it('wrong magic, a newer or unknown version', async () => {
    const bytes = await bytesOf(await make());
    const bad = bytes.slice(); bad[0] = 0x51;
    await rejects(new Blob([bad]), /not a Paletta recording/);
    const newer = bytes.slice(); newer[4] = 2;
    await rejects(new Blob([newer]), /newer version/);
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
    const last = bytes.slice(); last[bytes.length - 6] ^= 1;    // inside the audio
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
