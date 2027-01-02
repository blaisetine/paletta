// The MP4 writer of the video export (js/recording/mp4Mux.js): the file read back box by box (tests/mp4Reader.js),
// its sample tables against the chunks given, and what it refuses. The reader's own checks are tried on broken
// files, so that a file it reads is one a player can.
import { describe, it, expect } from 'vitest';
import { Mp4Writer, aacConfig } from '../js/recording/mp4Mux.js';
import { readMp4, readBoxes, entryBox } from './mp4Reader.js';

const FPS = 30;
const AVCC = Uint8Array.of(1, 0x64, 0, 0x1f, 0xff, 0xe1, 0, 4, 0x67, 0x64, 0, 0x1f, 1, 0, 2, 0x68, 0xee);
const OPUS_HEAD = Uint8Array.of(...[...'OpusHead'].map(c => c.charCodeAt(0)), 1, 2, 0x38, 0x01, 0x80, 0xbb, 0, 0, 0, 0, 0);
const SRGB = { primaries: 'bt709', transfer: 'iec61966-2-1', matrix: 'bt709', fullRange: true };

const frameAt = (i) => Math.round(i * 1e6 / FPS);
// a chunk's bytes: its track and index, so that each sample can be found again where the tables say it is
const payload = (tag, i, size) => Uint8Array.from({ length: size }, (_, k) => (k === 0 ? tag : k === 1 ? i & 0xff : k === 2 ? i >> 8 : (i * 7 + k) & 0xff));
const videoChunk = (i, every = 60) => ({ type: i % every === 0 ? 'key' : 'delta', timestamp: frameAt(i), duration: frameAt(i + 1) - frameAt(i),
                                         data: payload(0x56, i, i % every === 0 ? 900 + i : 40 + (i % 13)) });
const opusChunk = (i) => ({ type: 'key', timestamp: i * 20000, duration: 20000, data: payload(0x41, i, 30 + (i % 5)) });

async function bytesOf(blob) { return new Uint8Array(await blob.arrayBuffer()); }

function writer(audio = null) {
  const w = new Mp4Writer({ video: { codec: 'avc1', width: 1100, height: 760, timescale: FPS * 1000 }, audio });
  w.configure('video', { description: AVCC, colorSpace: SRGB });
  return w;
}

/** The samples of a track read back against the chunks written, byte for byte. */
function expectSamples(b, track, chunks, timescale) {
  expect(track.samples.length).toBe(chunks.length);
  track.samples.forEach((s, i) => {
    const c = chunks[i];
    expect(s.size, 'sample ' + i + ' size').toBe(c.data.length);
    expect([...b.subarray(s.offset, s.offset + s.size)], 'sample ' + i + ' bytes').toEqual([...c.data]);
    expect(s.time, 'sample ' + i + ' time').toBe(Math.round(c.timestamp * timescale / 1e6));
    expect(s.duration, 'sample ' + i + ' duration').toBe(Math.round(c.duration * timescale / 1e6));
  });
}

describe('an MP4 written from encoded chunks', () => {
  it('holds a video track whose tables match the chunks: one frame every 1000 units of 1/30000 s, keyframes marked', async () => {
    const w = writer(), chunks = [];
    for (let i = 0; i < 95; i++) { chunks.push(videoChunk(i)); w.add('video', chunks[i]); }
    const b = await bytesOf(w.finish());
    const f = readMp4(b);
    expect(f.boxes.map(x => x.type)).toEqual(['ftyp', 'moov', 'mdat']);          // the movie before the samples
    expect([f.major, ...f.brands]).toEqual(['isom', 'isom', 'iso2', 'avc1', 'mp41']);      // major, then compatible
    expect(f.tracks.length).toBe(1);
    const v = f.tracks[0];
    expect([v.handler, v.timescale, v.duration, v.width, v.height, v.entry.type]).toEqual(['vide', 30000, 95000, 1100, 760, 'avc1']);
    expectSamples(b, v, chunks, 30000);
    expect(v.samples.map((s, i) => s.time - i * 1000).every(d => d === 0)).toBe(true);
    expect(v.samples.filter(s => s.sync).map(s => s.time)).toEqual([0, 60000]);
    expect(f.movie).toEqual({ timescale: 1000, duration: Math.round(95 * 1000 / 30) });
    expect(v.tkDuration).toBe(f.movie.duration);
    expect([...entryBox(b, v.entry, 'avcC')]).toEqual([...AVCC]);
    expect([...entryBox(b, v.entry, 'colr')]).toEqual([...'nclx'].map(c => c.charCodeAt(0)).concat([0, 1, 0, 13, 0, 1, 0x80]));
    expect([...entryBox(b, v.entry, 'pasp')]).toEqual([0, 0, 0, 1, 0, 0, 0, 1]);
    // the visual entry's own size fields
    const dv = new DataView(b.buffer, b.byteOffset);
    expect([dv.getUint16(v.entry.body + 24), dv.getUint16(v.entry.body + 26)]).toEqual([1100, 760]);
    // the samples are all of mdat, nothing else in it
    expect(v.samples[0].offset).toBe(f.mdat.body);
    const last = v.samples[v.samples.length - 1];
    expect(last.offset + last.size).toBe(f.mdat.end);
  });

  it('interleaves an Opus track as the chunks come, each run of one track a chunk of the file, dOps from the OpusHead', async () => {
    const w = writer({ codec: 'Opus', sampleRate: 48000, channels: 2 });
    w.configure('audio', { description: OPUS_HEAD });
    const video = [], audio = [];
    // 2 s: the audio half a second ahead of the video, as the export feeds it
    for (let i = 0, a = 0; i < 60; i++) {
      while (a * 20000 < frameAt(i) + 500000 && a < 100) { audio.push(opusChunk(a)); w.add('audio', audio[a++]); }
      video.push(videoChunk(i, 30));
      w.add('video', video[i]);
    }
    const b = await bytesOf(w.finish());
    const f = readMp4(b);
    const [v, s] = f.tracks;
    expect([s.handler, s.timescale, s.duration, s.entry.type]).toEqual(['soun', 48000, 100 * 960, 'Opus']);
    expectSamples(b, v, video, 30000);
    expectSamples(b, s, audio, 48000);
    expect(s.samples.every((x, i) => x.time === i * 960 && x.duration === 960)).toBe(true);
    const dv = new DataView(b.buffer, b.byteOffset);
    expect([dv.getUint16(s.entry.body + 16), dv.getUint16(s.entry.body + 18), dv.getUint32(s.entry.body + 24) / 0x10000]).toEqual([2, 16, 48000]);
    // Version 0, 2 channels, PreSkip 312, 48000 Hz, no gain, mapping family 0 (big-endian)
    expect([...entryBox(b, s.entry, 'dOps')]).toEqual([0, 2, 0x01, 0x38, 0, 0, 0xbb, 0x80, 0, 0, 0]);
    // interleaved: both tracks in several chunks, their samples between each other's
    const order = [...v.samples.map(x => ['v', x.offset]), ...s.samples.map(x => ['a', x.offset])].sort((x, y) => x[1] - y[1]).map(x => x[0]).join('');
    expect(order.match(/(v+|a+)/g).length).toBeGreaterThan(4);
    expect(s.edit).toBe(null);
  });

  it('writes AAC with its AudioSpecificConfig in esds, and leaves out the encoder delay with an edit list', async () => {
    const w = writer({ codec: 'mp4a', sampleRate: 48000, channels: 1, bitrate: 96000 });
    const asc = aacConfig(48000, 1);
    expect([...asc]).toEqual([0x11, 0x88]);                                     // AAC-LC, 48 kHz (index 3), mono
    w.configure('audio', { description: asc });
    w.setAudioDelay(2112);
    const audio = [];
    for (let i = 0; i < 30; i++) w.add('video', videoChunk(i));
    for (let a = 0; a < 50; a++) {
      audio.push({ type: 'key', timestamp: Math.round(a * 1024 * 1e6 / 48000), duration: Math.round(1024 * 1e6 / 48000), data: payload(0x61, a, 200) });
      w.add('audio', audio[a]);
    }
    const b = await bytesOf(w.finish());
    const f = readMp4(b), s = f.tracks[1];
    expect(s.entry.type).toBe('mp4a');
    expect(s.samples.every((x, i) => x.time === i * 1024 && x.duration === 1024)).toBe(true);
    expect(s.samples.every(x => x.size === 200)).toBe(true);                    // one size for all: stsz without a table
    expectSamples(b, s, audio, 48000);
    const esds = entryBox(b, s.entry, 'esds');
    // version/flags, ES_Descriptor (3) > DecoderConfigDescriptor (4: MPEG-4 audio 0x40, audio stream 0x15) > DecoderSpecificInfo (5)
    expect([...esds.subarray(0, 4)]).toEqual([0, 0, 0, 0]);
    expect(esds[4]).toBe(3);
    const dcd = esds.indexOf(4, 6);
    expect([esds[dcd + 2], esds[dcd + 3]]).toEqual([0x40, 0x15]);
    const dsi = esds.indexOf(5, dcd + 2 + 13);
    expect([...esds.subarray(dsi, dsi + 4)]).toEqual([5, 2, 0x11, 0x88]);
    expect([...esds.subarray(esds.length - 3)]).toEqual([6, 1, 2]);              // SLConfigDescriptor
    const presented = Math.round((50 * 1024 - 2112) * 1000 / 48000);
    expect(s.edit).toEqual({ duration: presented, mediaTime: 2112 });
    expect(s.tkDuration).toBe(presented);
  });

  it('offsets every chunk from the file start in co64 when the file passes 4 GB', async () => {
    const w = writer();
    for (let i = 0; i < 3; i++) w.add('video', videoChunk(i));
    const base = 0x100000000 + 12345;                   // (the movie box as it would be made for such a file)
    const moov = w._moov(base, true), boxes = readBoxes(moov);
    const stbl = boxes[0].children.find(x => x.type === 'trak').children.find(x => x.type === 'mdia')
      .children.find(x => x.type === 'minf').children.find(x => x.type === 'stbl');
    expect(stbl.children.map(x => x.type)).toEqual(['stsd', 'stts', 'stss', 'stsc', 'stsz', 'co64']);
    const co64 = stbl.children.find(x => x.type === 'co64'), dv = new DataView(moov.buffer, moov.byteOffset);
    expect(dv.getUint32(co64.body + 4)).toBe(1);                                // one chunk: the 3 samples in a row
    expect(dv.getUint32(co64.body + 8) * 0x100000000 + dv.getUint32(co64.body + 12)).toBe(base);
  });
});

describe('the MP4 writer refuses what would play wrong', () => {
  const opus = { codec: 'Opus', sampleRate: 48000, channels: 1 };
  const cases = [
    ['a video that does not start with a keyframe', (w) => w.add('video', { ...videoChunk(1), timestamp: 0 }), /keyframe/],
    ['a video that does not start at 0', (w) => w.add('video', { ...videoChunk(0), timestamp: 1000 }), /start at 0/],
    ['a frame at the time of the one before', (w) => { w.add('video', videoChunk(0)); w.add('video', { ...videoChunk(1), timestamp: 0 }); }, /out of order/],
    ['a frame before the one before', (w) => { w.add('video', videoChunk(0)); w.add('video', videoChunk(2)); w.add('video', videoChunk(1)); }, /out of order/],
    ['an empty sample', (w) => w.add('video', { ...videoChunk(0), data: new Uint8Array(0) }), /empty/],
    ['audio with a gap', (w) => { w.add('audio', opusChunk(0)); w.add('audio', opusChunk(2)); }, /contiguous/],
    ['audio overlapping', (w) => { w.add('audio', opusChunk(0)); w.add('audio', { ...opusChunk(1), timestamp: 10000 }); }, /contiguous/],
    ['audio not starting at 0', (w) => w.add('audio', opusChunk(1)), /contiguous/],
    ['audio without a duration', (w) => w.add('audio', { ...opusChunk(0), duration: null }), /duration/],
    ['a decoder description that changes', (w) => { w.add('video', videoChunk(0)); w.configure('video', { description: Uint8Array.of(1, 2, 3) }); }, /changed/],
    ['a track without samples', (w) => { w.add('video', videoChunk(0)); w.finish(); }, /No audio samples/],
    ['a sample after the end', (w) => { w.add('video', videoChunk(0)); w.add('audio', opusChunk(0)); w.finish(); w.add('video', videoChunk(1)); }, /finished/],
  ];
  for (const [name, run, error] of cases) {
    it(name, () => {
      const w = writer(opus);
      expect(() => run(w)).toThrow(error);
    });
  }

  it('a video without its decoder description, an unknown codec', () => {
    const w = new Mp4Writer({ video: { codec: 'avc1', width: 2, height: 2, timescale: 30000 } });
    w.add('video', videoChunk(0));
    expect(() => w.finish()).toThrow(/description/);
    expect(() => new Mp4Writer({ video: { codec: 'vp09', width: 2, height: 2, timescale: 30000 } })).toThrow(/Unknown video codec/);
    expect(() => new Mp4Writer({ video: { codec: 'avc1', width: 2, height: 2, timescale: 30000 }, audio: { codec: 'vorbis' } })).toThrow(/Unknown audio codec/);
    expect(() => aacConfig(12345, 2)).toThrow(/No AAC configuration/);
  });
});

describe('the MP4 reader refuses broken files', () => {
  async function good() {
    const w = writer({ codec: 'Opus', sampleRate: 48000, channels: 1 });
    w.configure('audio', { description: OPUS_HEAD });
    for (let i = 0; i < 10; i++) { w.add('video', videoChunk(i)); w.add('audio', opusChunk(i)); }
    return bytesOf(w.finish());
  }
  const at = (b, path) => {
    let list = readBoxes(b), box = null;
    for (const type of path) { box = list.filter(x => x.type === type[0])[type[1] || 0]; list = box.children; }
    return box;
  };
  const edit = async (change) => { const b = await good(); change(b, new DataView(b.buffer)); return b; };

  it('reads the good one', async () => {
    expect(readMp4(await good()).tracks.map(t => t.samples.length)).toEqual([10, 10]);
  });
  it('a file cut short', async () => {
    const b = await good();
    expect(() => readMp4(b.subarray(0, b.length - 5))).toThrow(/beyond its parent/);
  });
  it('a box larger than its parent', async () => {
    const b = await edit((b, dv) => { const m = at(b, [['moov'], ['mvhd']]); dv.setUint32(m.start, m.end - m.start + 4000); });
    expect(() => readMp4(b)).toThrow(/beyond its parent/);
  });
  it('a box smaller than its header', async () => {
    const b = await edit((b, dv) => { dv.setUint32(at(b, [['moov'], ['mvhd']]).start, 4); });
    expect(() => readMp4(b)).toThrow(/smaller than its header/);
  });
  it('stsz counting other samples than stts', async () => {
    const b = await edit((b, dv) => { const s = at(b, [['moov'], ['trak'], ['mdia'], ['minf'], ['stbl'], ['stsz']]); dv.setUint32(s.body + 8, 9); });
    expect(() => readMp4(b)).toThrow(/stts counts 10 samples, stsz 9/);
  });
  it('a chunk offset outside mdat', async () => {
    const b = await edit((b, dv) => { const s = at(b, [['moov'], ['trak', 1], ['mdia'], ['minf'], ['stbl'], ['stco']]); dv.setUint32(s.body + 8, 10); });
    expect(() => readMp4(b)).toThrow(/outside mdat|overlap/);
  });
  it('samples sharing bytes', async () => {
    const b = await edit((b, dv) => {
      const v = at(b, [['moov'], ['trak', 0], ['mdia'], ['minf'], ['stbl'], ['stco']]), a = at(b, [['moov'], ['trak', 1], ['mdia'], ['minf'], ['stbl'], ['stco']]);
      dv.setUint32(a.body + 8, dv.getUint32(v.body + 8));
    });
    expect(() => readMp4(b)).toThrow(/overlap/);
  });
  it('an mdhd duration other than the samples\'', async () => {
    const b = await edit((b, dv) => { const m = at(b, [['moov'], ['trak'], ['mdia'], ['mdhd']]); dv.setUint32(m.body + 16, 1); });
    expect(() => readMp4(b)).toThrow(/mdhd says 1/);
  });
});
