import { describe, it, expect } from 'vitest';
import { encodeProject, decodeProject, readProjectInfo, ProjectFileError, crc32 } from '../js/projectFile.js';
import { encodeProjectV0 } from './fixtures/projectV0.js';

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
  return { opacity: rnd(0x10001), blendMode: rnd(12), visible: !!rnd(2), locked: !!rnd(2), colorBuffer: px };
}

function randomProject() {
  const width = 1 + rnd(97), height = 1 + rnd(61), n = 1 + rnd(8);
  return { name: 'Péinture ' + rnd(1000), width, height, bgColor: (0xff000000 | rnd(0x1000000)) >>> 0,
           layers: Array.from({ length: n }, () => randomLayer(width, height)) };
}

function expectSame(decoded, project) {
  expect(decoded.meta).toMatchObject({ name: project.name, width: project.width, height: project.height, bgColor: project.bgColor });
  expect(decoded.layers.length).toBe(project.layers.length);
  decoded.layers.forEach((l, i) => {
    const s = project.layers[i];
    expect({ opacity: l.opacity, blendMode: l.blendMode, visible: l.visible, locked: l.locked })
      .toEqual({ opacity: s.opacity, blendMode: s.blendMode, visible: s.visible, locked: s.locked });
    expect(l.pixels.length).toBe(s.colorBuffer.length);
    expect(l.pixels.every((v, j) => v === s.colorBuffer[j])).toBe(true);
  });
}

describe('project file v1', () => {
  it('crc32 matches the standard check value', () => {
    expect(crc32(new TextEncoder().encode('123456789'))).toBe(0xcbf43926);
  });

  for (const [compress, filter] of [[true, true], [true, false], [false, true], [false, false]]) {
    it(`random stacks round-trip bit-exactly (compress=${compress}, filter=${filter})`, async () => {
      for (let k = 0; k < 12; k++) {
        const p = randomProject();
        const blob = await encodeProject(p, PNG, { compress, filter });
        const d = await decodeProject(blob);
        expectSame(d, p);
        expect(new Uint8Array(await d.thumb.arrayBuffer())).toEqual(new Uint8Array(await PNG.arrayBuffer()));
        const info = await readProjectInfo(blob);
        expect(info).toMatchObject({ name: p.name, width: p.width, height: p.height });
        expect(info.thumb.size).toBe(PNG.size);
      }
    });
  }

  it('encoding never changes the live layer', async () => {
    const p = randomProject(), copy = p.layers.map((l) => new Uint32Array(l.colorBuffer));
    await encodeProject(p, null);
    expect(p.layers.every((l, i) => l.colorBuffer.every((v, j) => v === copy[i][j]))).toBe(true);
  });

  it('a v0 painting with more layers than the cap still decodes (it must migrate)', async () => {
    const n = 65, p = { name: 'many', width: 2, height: 2, bgColor: 0xffffffff, layers: Array.from({ length: n }, () => randomLayer(2, 2)) };
    expectSame(await decodeProject(encodeProjectV0(p, PNG)), p);
  });

  it('more layers than the app adds still round-trip (a migrated v0 painting re-saves); past the guard is refused', async () => {
    const make = (n) => ({ name: 'many', width: 2, height: 2, bgColor: 0xffffffff, layers: Array.from({ length: n }, () => randomLayer(2, 2)) });
    const p = make(65);
    expectSame(await decodeProject(await encodeProject(p, null)), p);
    await expect(decodeProject(await encodeProject(make(257), null))).rejects.toThrow(/too many layers/);
  });

  it('a file without a thumbnail lists with thumb null', async () => {
    const p = randomProject();
    expect((await readProjectInfo(await encodeProject(p, null))).thumb).toBe(null);
  });
});

describe('project file v0 (as the old app wrote it)', () => {
  it('decodes bit-exactly, name, date and thumbnail included', async () => {
    for (let k = 0; k < 6; k++) {
      const p = randomProject();
      const date = new Date(2016, 9, 21);
      const blob = encodeProjectV0(p, PNG, date);
      const d = await decodeProject(blob);
      expect(d.version).toBe(0);
      expectSame(d, p);
      expect(d.meta.modified).toBe(date.getTime());
      expect(await readProjectInfo(blob)).toMatchObject({ name: p.name, width: p.width, height: p.height, modified: date.getTime() });
      expect(new Uint8Array(await d.thumb.arrayBuffer())).toEqual(new Uint8Array(await PNG.arrayBuffer()));
    }
  });
});

describe('project file: hostile and broken input', () => {
  const v1 = async () => new Uint8Array(await (await encodeProject({ name: 'x', width: 8, height: 4, bgColor: 0xffffffff,
    layers: [randomLayer(8, 4)] }, PNG)).arrayBuffer());
  const reject = async (bytes) => {
    await expect(decodeProject(new Blob([bytes]))).rejects.toBeInstanceOf(ProjectFileError);
  };
  const recrc = (b, at, len) => {                   // fix the CRC of the chunk at `at` after an edit
    const v = new DataView(b.buffer); v.setUint32(at + 8 + len, crc32(b.subarray(at, at + 8 + len).subarray(8), crc32(b.subarray(at, at + 4))), true);
  };

  it('bad magic, empty, future version', async () => {
    const b = await v1();
    await reject(new Uint8Array(0));
    await reject(new TextEncoder().encode('GIF89a......'));
    const future = b.slice(); new DataView(future.buffer).setUint16(4, 2, true); await reject(future);
  });

  it('truncated anywhere', async () => {
    const b = await v1();
    for (const cut of [9, 20, b.length >> 1, b.length - 13, b.length - 1]) await reject(b.subarray(0, cut));
  });

  it('a flipped byte fails the CRC', async () => {
    const b = await v1();
    for (const at of [14, 40, b.length - 20]) { const c = b.slice(); c[at] ^= 0x40; await reject(c); }
    // inside the thumbnail, opaque bytes only the CRC protects
    const thumbAt = 8 + 12 + new DataView(b.buffer).getUint32(12, true);
    expect(String.fromCharCode(...b.subarray(thumbAt, thumbAt + 4))).toBe('THMB');
    const c = b.slice(); c[thumbAt + 8 + 3] ^= 1; await reject(c);
  });

  it('oversized dimensions, missing META, wrong raw length, unknown encoding, zero layers', async () => {
    const b = await v1(), view = new DataView(b.buffer);
    const metaLen = view.getUint32(12, true);
    const meta = JSON.parse(new TextDecoder().decode(b.subarray(16, 16 + metaLen)));
    const withMeta = (m) => {
      const json = new TextEncoder().encode(JSON.stringify(m));
      const out = new Uint8Array(b.length - metaLen + json.length);
      out.set(b.subarray(0, 12)); new DataView(out.buffer).setUint32(12, json.length, true);
      out.set(json, 16); out.set(b.subarray(16 + metaLen), 16 + json.length);
      recrc(out, 8, json.length);
      return out;
    };
    await reject(withMeta({ ...meta, width: 100000 }));
    await reject(withMeta({ ...meta, height: 0 }));
    await reject(withMeta({ ...meta, width: 4 }));          // layers no longer match the canvas
    // META renamed: the first chunk is not META
    const renamed = b.slice(); renamed[8] = 'X'.charCodeAt(0); recrc(renamed, 8, metaLen); await reject(renamed);
    // LAYR raw length and encoding
    let at = 8; while (String.fromCharCode(...b.subarray(at, at + 4)) !== 'LAYR') at += 12 + view.getUint32(at + 4, true);
    const len = view.getUint32(at + 4, true);
    const raw = b.slice(); new DataView(raw.buffer).setUint32(at + 8 + 12, 4 * 8 * 4 * 2, true); recrc(raw, at, len); await reject(raw);
    const enc = b.slice(); enc[at + 8 + 8] = 7; recrc(enc, at, len); await reject(enc);
    const mode = b.slice(); new DataView(mode.buffer).setUint16(at + 8 + 4, 12, true); recrc(mode, at, len); await reject(mode);
    const opa = b.slice(); new DataView(opa.buffer).setUint32(at + 8, 0x10001, true); recrc(opa, at, len); await reject(opa);
    // drop the layer chunk entirely
    const noLayer = new Uint8Array(b.length - (12 + len)); noLayer.set(b.subarray(0, at)); noLayer.set(b.subarray(at + 12 + len), at);
    await reject(noLayer);
  });

  it('a deflate bomb stops at the declared size', async () => {
    const big = new Uint8Array(4 * 8 * 4 * 64);              // 64× the canvas, all zeros: compresses tiny
    const s = new Blob([big]).stream().pipeThrough(new CompressionStream('deflate-raw'));
    const bomb = new Uint8Array(await new Response(s).arrayBuffer());
    const b = await v1(), view = new DataView(b.buffer);
    let at = 8; while (String.fromCharCode(...b.subarray(at, at + 4)) !== 'LAYR') at += 12 + view.getUint32(at + 4, true);
    const len = view.getUint32(at + 4, true);
    const head = b.slice(at + 8, at + 8 + 16); head[9] = 0;  // no filter
    const payload = new Uint8Array(16 + bomb.length); payload.set(head); payload.set(bomb, 16);
    const out = new Uint8Array(b.length - len + payload.length);
    out.set(b.subarray(0, at + 8)); new DataView(out.buffer).setUint32(at + 4, payload.length, true);
    out.set(payload, at + 8); out.set(b.subarray(at + 8 + len), at + 8 + payload.length);
    recrc(out, at, payload.length);
    await expect(decodeProject(new Blob([out]))).rejects.toThrow(/larger than declared/);
  });

  it('v0: inconsistent header offsets and sizes are rejected', async () => {
    const p = { name: 'x', width: 8, height: 4, bgColor: 0xffffffff, layers: [randomLayer(8, 4)] };
    const b = new Uint8Array(await encodeProjectV0(p, PNG).arrayBuffer());
    const h = new Uint32Array(b.buffer, 0, 10);
    const bad = (edit) => { const c = b.slice(); edit(new Uint32Array(c.buffer, 0, 10)); return c; };
    await reject(bad((x) => { x[1] = 5000; }));
    await reject(bad((x) => { x[4] = 2; }));                 // layer count disagrees with the data
    const mode = b.slice(); new DataView(mode.buffer).setUint32(h[7] + 12, 99); await reject(mode);
    await reject(bad((x) => { x[7] = x[6] - 1; }));
    await reject(bad((x) => { x[8] = h[8] + 4; }));
    await reject(b.subarray(0, b.length - 1));
  });
});
