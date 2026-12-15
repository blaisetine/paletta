// @ts-check
// The pre-roll: a recording painted once from start to end at full speed, on a canvas of its own (a worker:
// prerollWorker.js), taking snapshots as it goes (snapshots.js) for the player to seek from. A seek then
// starts from the last snapshot before its time instead of the start of its segment: the file holds none.

import { ReplayEngine } from './player.js';
import { SnapshotRecorder } from './snapshots.js';

/**
 * @typedef {{seg: number, index: number, t: number, blob: Blob, carry: any}} Snapshot  segment `seg` once `index` of
 *          its operations are applied (`t`: the last one's time in the segment; `carry`: the brush left then, sync.js)
 */

/**
 * Paints `recording` on `device`, segment after segment, calling onSnapshot with each snapshot in order (a
 * segment's own chain: each holds what changed since the one before, or since the segment's start project).
 * @param {any} device
 * @param {any} recording  as for ReplayEngine
 * @param {{onSnapshot: (s: Snapshot) => void, options?: {every?: number, msPerKB?: number, max?: number},
 *          layers?: any}} handlers  options: the snapshot spacing (SnapshotRecorder)
 */
export async function preroll(device, recording, { onSnapshot, options = {}, layers }) {
    const engine = new ReplayEngine(device, recording, layers ? { layers } : {});
    try {
        for (let k = 0; k < engine.segments.length; k++) {
            const ops = engine.segments[k].ops;
            await engine.load(k);
            const keys = new SnapshotRecorder(device, options);
            for (let i = 0; i < ops.length; i++) {
                engine.sync.applyNumbered(ops[i].op);
                keys.note(ops[i].op);
                if (keys.due) onSnapshot({ seg: k, index: i + 1, t: ops[i].t, blob: await keys.capture(), carry: engine.sync.carry });
            }
        }
    } finally {
        engine.detach();
    }
}
