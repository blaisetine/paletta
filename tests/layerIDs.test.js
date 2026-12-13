// Collaborative painting S2: stable layer IDs and canonical opacity.
// Layer IDs are random 32-bit values, stable across saves and loads; canonicalOpacity is the
// committed opacity, unchanged by the slider's live preview.
import { describe, it, expect } from 'vitest';
import { encodeProject, decodeProject } from '../js/projectFile.js';
import { setupPanel } from './helpers.js';

describe('layer IDs', () => {
  it('new layers get random IDs — not a sequential counter starting from 0', () => {
    const { lp } = setupPanel(4);
    const ids = lp.layers.map(l => l.ID);
    expect(ids.every(id => typeof id === 'number' && id >= 0 && id <= 0xffffffff)).toBe(true);
    expect(new Set(ids).size).toBe(4);
    // A per-device counter would produce [0,1,2,3]; random values almost certainly differ.
    expect(ids).not.toEqual([0, 1, 2, 3]);
  });

  it('IDs survive a project file round-trip', async () => {
    const { lp, doc } = setupPanel(3);
    const before = lp.layers.map(l => l.ID);
    const blob = await encodeProject({ name: 'x', width: doc.width, height: doc.height,
                                       bgColor: 0xffffffff, layers: doc.layers }, null);
    const decoded = await decodeProject(blob);
    expect(decoded.layers.map(l => l.id)).toEqual(before);
  });

  it('a file without layerIDs in META assigns unique IDs on load', async () => {
    // Simulate an old file: encode, strip layerIDs from the META JSON, re-wrap.
    const { doc } = setupPanel(2);
    const blob = await encodeProject({ name: 'x', width: doc.width, height: doc.height,
                                       bgColor: 0xffffffff, layers: doc.layers }, null);
    // Patch the META chunk: parse, remove layerIDs, re-encode.
    const bytes = new Uint8Array(await blob.arrayBuffer());
    const view = new DataView(bytes.buffer);
    const metaLen = view.getUint32(12, true);
    const meta = JSON.parse(new TextDecoder().decode(bytes.subarray(16, 16 + metaLen)));
    delete meta.layerIDs;
    const newMeta = new TextEncoder().encode(JSON.stringify(meta));
    const out = new Uint8Array(bytes.length - metaLen + newMeta.length);
    out.set(bytes.subarray(0, 12));
    new DataView(out.buffer).setUint32(12, newMeta.length, true);
    out.set(newMeta, 16);
    out.set(bytes.subarray(16 + metaLen), 16 + newMeta.length);
    // Fix the META chunk CRC.
    const { crc32 } = await import('../js/projectFile.js');
    const crcVal = crc32(out.subarray(16, 16 + newMeta.length), crc32(out.subarray(8, 12)));
    new DataView(out.buffer).setUint32(16 + newMeta.length, crcVal, true);
    const decoded = await decodeProject(new Blob([out]));
    expect(decoded.layers.length).toBe(2);
    expect(decoded.layers.every(l => typeof l.id === 'number')).toBe(true);
    expect(decoded.layers[0].id).not.toBe(decoded.layers[1].id);
  });
});

describe('canonicalOpacity', () => {
  it('equals opacity after setLayerOpacity', () => {
    const { lp } = setupPanel(1);
    const layer = lp.layers[0];
    lp.setLayerOpacity(0, 0x8000);
    expect(layer.opacity).toBe(0x8000);
    expect(layer.canonicalOpacity).toBe(0x8000);
  });

  it('stays at the committed value while opacity is changed for preview', () => {
    const { lp } = setupPanel(1);
    const layer = lp.layers[0];
    lp.setLayerOpacity(0, 0x10000);
    const committed = layer.canonicalOpacity;
    // Simulate a slider preview (START/MOVE events change layer.opacity directly).
    layer.opacity = 0x8000;
    expect(layer.canonicalOpacity).toBe(committed);
    expect(layer.opacity).not.toBe(layer.canonicalOpacity);
    // After commit via setLayerOpacity, both are in sync.
    lp.setLayerOpacity(0, 0x8000);
    expect(layer.canonicalOpacity).toBe(0x8000);
    expect(layer.opacity).toBe(0x8000);
  });

  it('merge uses canonicalOpacity, not the preview opacity', () => {
    const { lp } = setupPanel(2, 4, 4);
    const src = lp.layers[1];
    lp.setLayerOpacity(1, 0x8000);
    // Simulate an in-progress opacity drag: layer.opacity is a preview value, not committed.
    src.opacity = 0x4000;
    // The merge should use canonicalOpacity (0x8000), not the preview (0x4000).
    // We verify by checking the merged result matches the blend with 0x8000 opacity.
    src.colorBuffer.fill(0xffffffff);
    lp.layers[0].colorBuffer.fill(0x00000000);
    lp.mergeLayer(1);
    // At 50% opacity (0x8000) of solid white onto black: each channel ≈ 0x80.
    const result = lp.layers[0].colorBuffer[0];
    const alpha = (result >>> 24) & 0xff;
    expect(alpha).toBeGreaterThan(0x70);
    expect(alpha).toBeLessThan(0x90);
  });
});
