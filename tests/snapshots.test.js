// When the pre-roll's next snapshot is due (snapshots.js): the replay since the last one against what it would
// take, a minimum, and a maximum. The pictures themselves are checked in player.test.js.
import { describe, it, expect } from 'vitest';
import { SnapshotRecorder, strokeWork } from '../js/recording/snapshots.js';

const W = 320, H = 320;                 // 10 × 10 tiles
const device = { canvasWidth: W, canvasHeight: H, layers: [{ ID: 1 }, { ID: 2 }] };
let n = 0;
// a straight stroke on layer 1 over `tiles`, `len` px long with a brush of `size`
const stroke = (tiles, len, size = 10) => ({
  kind: 'stroke', id: 'h:' + (++n), layerId: 1, tiles, state: { brushSize: size },
  events: [0, 0, 0, size, 100, 32768, 0, len * 65536, 0, size, 100, 32768],
});

describe('snapshot spacing', () => {
  it('a stroke costs a fixed part and its length × its brush size', () => {
    expect(strokeWork(stroke([0], 0))).toBeCloseTo(0.3);
    expect(strokeWork(stroke([0], 1000, 20)) - strokeWork(stroke([0], 0, 20))).toBeCloseTo(0.0012 * 1000 * 20);
  });

  it('due once the replay since the last one pays for the tiles it would hold, and never under the minimum', () => {
    const k = new SnapshotRecorder(device, { every: 100, msPerKB: 8, max: Infinity });
    k.tileBytes = 1024;                                   // 1 KB a tile: 8 ms of replay each
    k.note(stroke([0, 1, 2], 1000, 4));                   // ~5 ms over 3 tiles (24 ms needed)
    expect(k.due).toBe(false);
    k.note(stroke([0, 1, 2], 4000, 4));                   // ~25 ms in all: under the 100 ms minimum
    expect(k.work).toBeGreaterThan(24);
    expect(k.due).toBe(false);
    for (let i = 0; i < 6; i++) k.note(stroke([0, 1, 2], 4000, 4));
    expect(k.work).toBeGreaterThan(100);
    expect(k.due).toBe(true);
    // the same replay over the whole canvas of both layers (200 tiles: 1600 ms needed) is not worth one
    const wide = new SnapshotRecorder(device, { every: 100, msPerKB: 8, max: Infinity });
    wide.tileBytes = 1024;
    wide.note({ kind: 'layer', id: 'h:x', action: 'merge', layerId: 2 });   // every tile
    for (let i = 0; i < 8; i++) wide.note(stroke([0, 1, 2], 4000, 4));
    expect(wide.due).toBe(false);
  });

  it('always due after the maximum, whatever the size', () => {
    const k = new SnapshotRecorder(device, { every: 100, msPerKB: 1e9, max: 500 });
    while (k.work < 400) k.note(stroke([0, 50, 99], 4000, 10));
    expect(k.due).toBe(false);
    while (k.work < 500) k.note(stroke([0, 50, 99], 4000, 10));
    expect(k.due).toBe(true);
  });
});
