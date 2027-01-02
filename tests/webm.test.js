// The WebM reader of the video export's voice (js/recording/webm.js): files laid out as MediaRecorder writes them
// (a Segment and Clusters of unknown size, SimpleBlocks), each block found with its time, and what it refuses.
import { describe, it, expect } from 'vitest';
import { readWebm } from '../js/recording/webm.js';

const OPUS_HEAD = Uint8Array.of(...[...'OpusHead'].map(c => c.charCodeAt(0)), 1, 2, 0x38, 0x01, 0x80, 0xbb, 0, 0, 0, 0, 0);

// an element: its ID's bytes, its size as an 8-byte number (or unknown), its content
const idBytes = (id) => { const out = []; for (let v = id; v; v = Math.floor(v / 256)) out.unshift(v & 0xff); return out; };
const uint = (n, len = 4) => Array.from({ length: len }, (_, i) => Math.floor(n / 256 ** (len - 1 - i)) & 0xff);
const size8 = (n) => [0x01, ...uint(n, 7)];
const UNKNOWN = [0x01, 0xff, 0xff, 0xff, 0xff, 0xff, 0xff, 0xff];
const el = (id, content, unknown = false) => [...idBytes(id), ...(unknown ? UNKNOWN : size8(content.length)), ...content];
const float = (x) => { const b = new Uint8Array(8); new DataView(b.buffer).setFloat64(0, x); return [...b]; };
const text = (s) => [...s].map(c => c.charCodeAt(0));
// a SimpleBlock of track `track` (a 1-byte number) at `rel` units from its cluster
const block = (track, rel, data, flags = 0x80) => el(0xa3, [0x80 | track, (rel >> 8) & 0xff, rel & 0xff, flags, ...data]);

function file({ scale = 1e6, laced = false } = {}) {
  const header = el(0x1a45dfa3, [...el(0x4282, text('webm')), ...el(0x4287, [4])]);
  const info = el(0x1549a966, el(0x2ad7b1, uint(scale)));
  const audio = el(0xae, [...el(0xd7, [1]), ...el(0x83, [2]), ...el(0x86, text('A_OPUS')), ...el(0x63a2, [...OPUS_HEAD]),
                          ...el(0xe1, [...el(0xb5, float(48000)), ...el(0x9f, [2])])]);
  const video = el(0xae, [...el(0xd7, [2]), ...el(0x83, [1]), ...el(0x86, text('V_VP9'))]);
  const tracks = el(0x1654ae6b, [...audio, ...video]);
  const cluster = (tc, blocks) => el(0x1f43b675, [...el(0xe7, uint(tc, 2)), ...blocks.flat()], true);
  const segment = [...info, ...el(0xec, [0, 0, 0]), ...tracks,                          // (a Void, skipped)
    ...cluster(0, [block(1, 0, [1, 1]), block(2, 0, [9]), block(1, 20, [2, 2], laced ? 0x82 : 0x80), block(1, 40, [3])]),
    ...cluster(60, [block(1, 0, [4]), ...el(0xa0, el(0xa1, [0x81, 0, 20, 0, 5])), block(1, -10, [6], 0)])];
  return Uint8Array.from([...header, ...el(0x18538067, segment, true)]);
}

describe('a WebM file read', () => {
  it('finds the tracks, their codec and the voice\'s rate and channels, and each block at its time', () => {
    const { tracks } = readWebm(file());
    expect(tracks.map(t => [t.number, t.type, t.codecId, t.codec])).toEqual([[1, 2, 'A_OPUS', 'opus'], [2, 1, 'V_VP9', 'vp09']]);
    const a = tracks[0];
    expect([a.sampleRate, a.channels, [...a.codecPrivate]]).toEqual([48000, 2, [...OPUS_HEAD]]);
    // µs: the cluster's time and the block's, in TimecodeScale units (1 ms); a BlockGroup's block is a key
    expect(a.blocks.map(b => [b.timestamp, b.key, [...b.data]])).toEqual([
      [0, true, [1, 1]], [20000, true, [2, 2]], [40000, true, [3]], [60000, true, [4]], [80000, true, [5]], [50000, false, [6]]]);
    expect(tracks[1].blocks.map(b => [b.timestamp, [...b.data]])).toEqual([[0, [9]]]);
  });

  it('reads times in the file\'s own TimecodeScale', () => {
    const { tracks } = readWebm(file({ scale: 500000 }));                // 0.5 ms a unit
    expect(tracks[0].blocks.map(b => b.timestamp)).toEqual([0, 10000, 20000, 30000, 40000, 25000]);
  });

  it('ends at a last block cut short (a recording stopped while it wrote)', () => {
    const b = file();
    const { tracks } = readWebm(b.subarray(0, b.length - 2));
    expect(tracks[0].blocks.length).toBe(5);
  });
});

describe('a WebM file the reader refuses (the voice is then decoded whole)', () => {
  it('not WebM', () => {
    expect(() => readWebm(Uint8Array.of(0, 0, 0, 0x20, 0x66, 0x74, 0x79, 0x70))).toThrow(/Not a WebM/);
    expect(() => readWebm(new Uint8Array(0))).toThrow(/Not a WebM/);
  });
  it('laced blocks', () => {
    expect(() => readWebm(file({ laced: true }))).toThrow(/laced/);
  });
  it('an element cut short', () => {
    const b = file();
    const tracksAt = b.findIndex((x, i) => x === 0x16 && b[i + 1] === 0x54 && b[i + 2] === 0xae && b[i + 3] === 0x6b);
    expect(() => readWebm(b.subarray(0, tracksAt + 30))).toThrow(/cut short/);
  });
  it('an element it skips, of unknown size', () => {
    const b = Uint8Array.from([...el(0x1a45dfa3, []), ...el(0x18538067, el(0x1c53bb6b, [1, 2], true), true)]);       // Cues
    expect(() => readWebm(b)).toThrow(/unknown size/);
  });
  it('a bad number', () => {
    const b = Uint8Array.from([...el(0x1a45dfa3, []), 0x00, 0x00]);
    expect(() => readWebm(b)).toThrow(/bad number/);
  });
});
