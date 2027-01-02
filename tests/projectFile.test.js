// Painting file (.paletta, "PLTP"): round trip, header-only reads, and the rejection of damaged files and of
// files of other versions.
import { describe, it, expect } from 'vitest';
import { encodeProject, decodeProject, readProjectInfo, ProjectFileError } from '../js/projectFile.js';
import { crc32 } from '../js/fileFormat.js';
import { SURFACES } from '../js/rendering/surface.js';

let seed = 99;
const rnd = (n) => { seed = (seed * 1103515245 + 12345) & 0x7fffffff; return seed % n; };
const PNG = new Blob([new Uint8Array([0x89, 0x50, 0x4e, 0x47, 1, 2, 3])], { type: 'image/png' });

// premultiplied pixels: each colour channel ≤ alpha; runs, so deflate and the delta filter have work to do
function randomLayer(w, h) {
  const px = new Uint32Array(w * h);
  for (let i = 0; i < px.length;) {
    const a = rnd(256), run = 1 + rnd(40);
    const v = ((a << 24) | (rnd(a + 1) << 16) | (rnd(a + 1) << 8) | rnd(a + 1)) >>> 0;
    for (let k = 0; k < run && i < px.length; k++) px[i++] = v;
  }
  return { opacity: rnd(0x10001), blendMode: rnd(12), visible: !!rnd(2), locked: !!rnd(2), colorBuffer: px, ID: rnd(0x7fffffff) * 2 };
}

function randomProject() {
  const width = 1 + rnd(97), height = 1 + rnd(61), n = 1 + rnd(8);
  return { name: 'Péinture ' + rnd(1000), width, height, bgColor: (0xff000000 | rnd(0x1000000)) >>> 0,
           paper: { surface: SURFACES[rnd(SURFACES.length)].id, texture: rnd(101) }, created: 1700000000000 + rnd(1e6),
           layers: Array.from({ length: n }, () => randomLayer(width, height)) };
}

function expectSame(decoded, project) {
  expect(decoded.meta).toMatchObject({ name: project.name, width: project.width, height: project.height, bgColor: project.bgColor,
                                       created: project.created });
  expect(decoded.meta.paper).toEqual(project.paper);
  expect(decoded.layers.length).toBe(project.layers.length);
  decoded.layers.forEach((l, i) => {
    const s = project.layers[i];
    expect({ id: l.id, opacity: l.opacity, blendMode: l.blendMode, visible: l.visible, locked: l.locked })
      .toEqual({ id: s.ID, opacity: s.opacity, blendMode: s.blendMode, visible: s.visible, locked: s.locked });
    expect(l.pixels.length).toBe(s.colorBuffer.length);
    expect(l.pixels.every((v, j) => v === s.colorBuffer[j])).toBe(true);
  });
}

const bytesOf = async (blob) => new Uint8Array(await blob.arrayBuffer());
const utf8 = (v) => new TextEncoder().encode(typeof v === 'string' ? v : JSON.stringify(v));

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

// A file of chosen section payloads with valid checksums.
function container(payloads, magic = 'PLTP', version = 1) {
  const parts = [new Uint8Array([...utf8(magic), version])];
  for (const p of payloads) {
    const len = new Uint8Array(4), crc = new Uint8Array(4);
    new DataView(len.buffer).setUint32(0, p.length, true);
    new DataView(crc.buffer).setUint32(0, crc32(p), true);
    parts.push(len, p, crc);
  }
  return new Blob(parts);
}

async function rejects(bytes, pattern, read = decodeProject) {
  let err = null;
  try { await read(new Blob([bytes])); } catch (e) { err = e; }
  expect(err).toBeInstanceOf(ProjectFileError);
  if (pattern) expect(err.message).toMatch(pattern);
}

describe('painting file', () => {
  it('crc32 matches the standard check value', () => {
    expect(crc32(new TextEncoder().encode('123456789'))).toBe(0xcbf43926);
  });

  it('random stacks round-trip bit-exactly, ids, properties and thumbnail included', async () => {
    for (let k = 0; k < 24; k++) {
      const p = randomProject();
      const blob = await encodeProject(p, PNG);
      const d = await decodeProject(blob);
      expectSame(d, p);
      expect(await bytesOf(d.thumb)).toEqual(await bytesOf(PNG));
      const info = await readProjectInfo(blob);
      expect(info).toMatchObject({ name: p.name, width: p.width, height: p.height, created: p.created });
      expect(info.thumb.size).toBe(PNG.size);
    }
  });

  it('starts with "PLTP" and version 1, then the header, the thumbnail and one section per layer', async () => {
    const p = randomProject();
    const bytes = await bytesOf(await encodeProject(p, PNG));
    expect([...bytes.subarray(0, 5)]).toEqual([0x50, 0x4c, 0x54, 0x50, 1]);
    const s = sections(bytes);
    expect(s.length).toBe(2 + p.layers.length);
    const header = JSON.parse(new TextDecoder().decode(s[0]));
    expect(Object.keys(header)).toEqual(['name', 'width', 'height', 'bgColor', 'paper', 'created', 'modified', 'layers']);
    expect(header.paper).toEqual(p.paper);
    expect(header.layers.map(l => Object.keys(l))).toEqual(p.layers.map(() => ['id', 'opacity', 'blendMode', 'visible', 'locked']));
    expect(s[1]).toEqual(await bytesOf(PNG));
  });

  it('encoding never changes the live layer', async () => {
    const p = randomProject(), copy = p.layers.map((l) => new Uint32Array(l.colorBuffer));
    await encodeProject(p, null);
    expect(p.layers.every((l, i) => l.colorBuffer.every((v, j) => v === copy[i][j]))).toBe(true);
  });

  it('up to 64 layers; more are refused', async () => {
    const make = (n) => ({ name: 'many', width: 2, height: 2, bgColor: 0xffffffff, paper: { surface: 'canvas', texture: 50 }, created: 7, layers: Array.from({ length: n }, () => randomLayer(2, 2)) });
    const p = make(64);
    expectSame(await decodeProject(await encodeProject(p, null)), p);
    await rejects(await bytesOf(await encodeProject(make(65), null)), /header is invalid/);
  });

  it('a file without a thumbnail lists with thumb null', async () => {
    const p = randomProject();
    expect((await readProjectInfo(await encodeProject(p, null))).thumb).toBe(null);
  });
});

describe('painting file: other versions, hostile and broken input', () => {
  const good = async () => bytesOf(await encodeProject({ name: 'x', width: 8, height: 4, bgColor: 0xffffffff,
    paper: { surface: 'coldpress', texture: 35 }, created: 5,
    layers: [randomLayer(8, 4), randomLayer(8, 4)] }, PNG));

  it('another magic (the old "PLTA" and zero-word paintings, a recording) or another version, with a clear error', async () => {
    const b = await good();
    const notOurs = /^This file is not a Paletta painting, or it was made by another version of Paletta\.$/;
    for (const start of [[0x50, 0x4c, 0x54, 0x41, 1], [0, 0, 0, 0, 1], [0x50, 0x4c, 0x54, 0x52, 1], [0x50, 0x4c, 0x54, 0x42, 1]]) {
      const old = b.slice(); old.set(start);
      await rejects(old, notOurs);
      await rejects(old, notOurs, readProjectInfo);
    }
    for (const version of [0, 2, 255]) {
      const other = b.slice(); other[4] = version;
      await rejects(other, /^This painting was made by another version of Paletta\.$/);
    }
    await rejects(new Uint8Array(0), notOurs);
    await rejects(new TextEncoder().encode('GIF89a......'), notOurs);
  });

  it('truncated anywhere; extra bytes at the end', async () => {
    const b = await good();
    for (let cut = 5; cut < b.length; cut += 11) await rejects(b.subarray(0, cut), /damaged/);
    await rejects(new Uint8Array([...b, 0]), /extra data/);
  });

  it('a flipped byte fails the checksum, the thumbnail\'s too', async () => {
    const b = await good();
    for (let at = 9; at < b.length - 4; at += 37) { const c = b.slice(); c[at] ^= 0x40; await rejects(c); }
    const headLen = new DataView(b.buffer).getUint32(5, true);
    const c = b.slice(); c[5 + 8 + headLen + 4 + 2] ^= 1;
    await rejects(c, /checksum/);
  });

  it('valid checksums but an invalid header or layer (known-bad inputs)', async () => {
    const s = sections(await good());
    const header = JSON.parse(new TextDecoder().decode(s[0]));
    const withHeader = (h) => container([utf8(h), ...s.slice(1)]);
    expect((await decodeProject(withHeader(header))).layers.length).toBe(2);                    // the control passes
    const bad = async (h) => rejects(await bytesOf(withHeader(h)), /header is invalid/);
    await bad({ ...header, width: 100000 });
    await bad({ ...header, height: 0 });
    await bad({ ...header, bgColor: -1 });
    await bad({ ...header, created: 'today' });
    // the paper is required, of a known surface, its texture a whole percent: no file without it opens
    const { paper, ...noPaper } = header;
    expect(paper).toEqual({ surface: 'coldpress', texture: 35 });
    await bad(noPaper);
    await bad({ ...header, paper: null });
    await bad({ ...header, paper: 'canvas' });
    await bad({ ...header, paper: { surface: 'rough', texture: 50 } });          // not (yet) a surface
    await bad({ ...header, paper: { surface: 'constructor', texture: 50 } });
    await bad({ ...header, paper: { texture: 50 } });
    await bad({ ...header, paper: { surface: 'canvas' } });
    await bad({ ...header, paper: { surface: 'canvas', texture: 101 } });
    await bad({ ...header, paper: { surface: 'canvas', texture: -1 } });
    await bad({ ...header, paper: { surface: 'canvas', texture: 12.5 } });
    await rejects(await bytesOf(withHeader(noPaper)), /header is invalid/, readProjectInfo);      // nor lists
    await bad({ ...header, layers: [] });
    await bad({ ...header, layers: [{ ...header.layers[0], id: undefined }, header.layers[1]] });   // every layer has its id
    await bad({ ...header, layers: [{ ...header.layers[0], blendMode: 99 }, header.layers[1]] });
    await bad({ ...header, layers: [{ ...header.layers[0], opacity: 0x10001 }, header.layers[1]] });
    await bad({ ...header, layers: [{ ...header.layers[0], visible: 1 }, header.layers[1]] });
    await rejects(await bytesOf(container([utf8('{nope'), ...s.slice(1)])), /header cannot be read/);
    // the layers no longer match the canvas, a layer missing, one more
    await rejects(await bytesOf(withHeader({ ...header, width: 4 })), /layers cannot be read/);
    await rejects(await bytesOf(container([s[0], s[1], s[2]])), /cut short/);
    await rejects(await bytesOf(container([...s, s[2]])), /extra data/);
  });

  it('a deflate bomb stops at the declared size', async () => {
    const big = new Uint8Array(4 * 8 * 4 * 64);              // 64× the canvas, all zeros: compresses tiny
    const bomb = new Uint8Array(await new Response(new Blob([big]).stream().pipeThrough(new CompressionStream('deflate-raw'))).arrayBuffer());
    const s = sections(await good());
    await rejects(await bytesOf(container([s[0], s[1], bomb, s[3]])), /layers cannot be read/);
  });
});
