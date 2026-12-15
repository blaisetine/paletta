// @ts-check
// Snapshots: the picture at points of a recording, so that a player seeking there starts from one instead of
// painting every stroke since the start of the recording's segment again (painting is what a seek spends its
// time on). The player's pre-roll (preroll.js) takes them as it paints the recording once; the file holds none.
//
// One is taken when enough painting work has gone by (an estimate from the strokes), at an operation's end.
// A snapshot holds what changed since the one before (or the segment's start project): the layers as they are
// (id, opacity, blend, visible, locked) and the 32 × 32 tiles painted since, deflate-raw compressed:
//   u32 length · UTF-8 JSON {w, h, layers: [{id, opacity, blendMode, visible, locked}], tiles: [[layer, key], …]}
//   · the tiles' pixels (Uint32, row after row), in that order
// A layer added since the one before starts empty: its painted tiles are enough (a layer coming any other
// way, a duplicate or an undone delete, makes a snapshot of every tile). Restoring snapshot k: the start
// project, then snapshots 1..k.
//
// A player may start from snapshot j for a time whose operations after j undo or redo none before j: the
// undo log (sync.js) is empty there.

import { decodeProject } from '../projectFile.js';

const SHIFT = 5;                        // tiles of 32 × 32, as the stroke's `tiles` (collab/journal.js)
const T = 1 << SHIFT;
// A snapshot is due once painting again since the last one would take at least SNAPSHOT_WORK (ms, as
// estimated below) and MS_PER_KB for each kilobyte the snapshot would take: each kilobyte must spare that
// much replay. Its size: the tiles it would hold × the bytes a tile took in this recording's snapshots so far.
export const SNAPSHOT_WORK = 1000;
export const MS_PER_KB = 4;
export const MAX_WORK = 5000;           // ... and always after this much: no seek replays longer
const TILE_BYTES = 400;                 // a deflated tile, before the recording's first snapshot tells
const UNDO_WORK = 100;                  // an undo or redo paints the strokes since its target again
const RECENT = 128;                     // strokes remembered for an undo or redo

/** @param {number} w */
const tilesAcross = (w) => (w + T - 1) >> SHIFT;

/**
 * The time (ms) a stroke takes to paint again: a fixed part and its path's length × the brush size (fitted on
 * the two test paintings replayed in Chromium on a server core: within 5 % over a painting; over any 2000
 * strokes, 5 % under to 80 % over, which only brings snapshots closer).
 * @param {any} op
 */
export function strokeWork(op) {
    const ev = op.events || [], size = Math.max(1, (op.state && op.state.brushSize) || 1);
    let dist = 0, samples = 0, px = 0, py = 0;
    for (let i = 0; i < ev.length;) {
        const tag = ev[i];
        if (tag === 0) {
            const x = ev[i + 1] / 65536, y = ev[i + 2] / 65536;
            if (samples) dist += Math.hypot(x - px, y - py);
            px = x;
            py = y;
            samples++;
            i += 5;
        } else {
            i += tag === 1 ? 2 : 9;        // CLEAN v, STATE a b c d e f g h
        }
    }
    return 0.3 + 0.0012 * dist * size;
}

/** @param {any} device */
function layersOf(device) {
    return device.layers.map((/** @type {any} */ l) => ({ id: l.ID, opacity: l.canonicalOpacity, blendMode: l.blendMode, visible: !!l.visible, locked: !!l.locked }));
}

/** @param {Uint8Array<ArrayBuffer>} bytes */
async function deflate(bytes) {
    const stream = new Blob([bytes]).stream().pipeThrough(new CompressionStream('deflate-raw'));
    return new Blob([await new Response(stream).arrayBuffer()]);
}

/** @param {Blob} blob @returns {Promise<Uint8Array>} */
async function inflate(blob) {
    const stream = blob.stream().pipeThrough(new DecompressionStream('deflate-raw'));
    return new Uint8Array(await new Response(stream).arrayBuffer());
}

export class SnapshotRecorder {
    /**
     * At the recording's start (the canvas as its project).
     * @param {any} device @param {{every?: number, msPerKB?: number, max?: number}} [options]  msPerKB 0: by `every` alone
     */
    constructor(device, { every = SNAPSHOT_WORK, msPerKB = MS_PER_KB, max = MAX_WORK } = {}) {
        this.device = device;
        this.every = every;
        this.msPerKB = msPerKB;
        this.max = max;
        this.tiles = 0;             // in `dirty`
        this.tileBytes = TILE_BYTES;
        this.work = 0;
        /** @type {Map<number, Set<number>>} layer id → tiles painted since the last snapshot */
        this.dirty = new Map();
        this.all = false;           // every layer's every tile
        /** the layer ids at the last snapshot */
        this.ids = new Set(device.layers.map((/** @type {any} */ l) => l.ID));
        /** @type {{id: string, layerId: number, tiles: number[], all?: boolean}[]} the last strokes (and layer actions
         *  changing pixels, all: true), for an undo or redo */
        this.recent = [];
        this.available = typeof CompressionStream !== 'undefined';
    }

    /** A numbered operation (wire form), applied to the canvas. */
    note(/** @type {any} */ op) {
        switch (op.kind) {
        case 'mark': case 'access':
            return;
        case 'stroke':
            this._paint(op.layerId, op.tiles || []);
            this.work += strokeWork(op);
            this._remember({ id: op.id, layerId: op.layerId, tiles: op.tiles || [] });
            return;
        case 'undo': case 'redo': {
            // the stroke and every one since are painted again (a layer action among them: anything may change)
            const at = this.recent.findIndex((s) => s.id === op.target);
            if (at < 0) this.all = true;
            for (const s of this.recent.slice(Math.max(at, 0))) {
                if (s.all) this.all = true;
                else this._paint(s.layerId, s.tiles);
            }
            this.work += UNDO_WORK;
            return;
        }
        case 'layer':
            // an id back: the pixels it had at the last snapshot are not its own
            if (op.action === 'add' && this.ids.has(op.newId)) this.all = true;
            // the layers kept as they are (a snapshot has them all); pixels change with the others
            if (!['add', 'move', 'visible', 'locked', 'opacity', 'blend', 'delete'].includes(op.action)) {
                this.all = true;
                this._remember({ id: op.id, layerId: -1, tiles: [], all: true });
            }
            return;
        default:
            this.all = true;
        }
    }

    _remember(/** @type {{id: string, layerId: number, tiles: number[], all?: boolean}} */ entry) {
        this.recent.push(entry);
        if (this.recent.length > RECENT) this.recent.shift();
    }

    _paint(/** @type {number} */ layerId, /** @type {Iterable<number>} */ tiles) {
        let set = this.dirty.get(layerId);
        if (!set) this.dirty.set(layerId, set = new Set());
        const before = set.size;
        for (const k of tiles) set.add(k);
        this.tiles += set.size - before;
    }

    /** Whether a snapshot is due. */
    get due() {
        if (!this.available || this.work < this.every) return false;
        if (!this.msPerKB || this.work >= this.max) return true;
        const d = this.device, all = tilesAcross(d.canvasWidth) * tilesAcross(d.canvasHeight);
        let tiles = this.tiles;
        if (this.all) tiles = all * d.layers.length;
        return this.work >= this.msPerKB * tiles * this.tileBytes / 1024;
    }

    /**
     * The snapshot now: what changed since the last one, copied at once (the canvas must be canonical: no
     * stroke of its own on it); compressed meanwhile. @returns {Promise<Blob>}
     */
    capture() {
        const d = this.device, w = d.canvasWidth, h = d.canvasHeight, across = tilesAcross(w), down = tilesAcross(h);
        const layers = layersOf(d);
        /** @type {[number, number][]} */
        const tiles = [];
        d.layers.forEach((/** @type {any} */ l, /** @type {number} */ i) => {
            if (this.all) {
                for (let k = 0; k < across * down; k++) tiles.push([i, k]);
            } else {
                for (const k of [...(this.dirty.get(l.ID) || [])].sort((a, b) => a - b)) if (k < across * down) tiles.push([i, k]);
            }
        });
        let bytes = 0;
        for (const [, k] of tiles) bytes += tileSize(k, w, h) * 4;
        const head = new TextEncoder().encode(JSON.stringify({ w, h, layers, tiles }));
        const out = new Uint8Array(4 + head.length + bytes);
        new DataView(out.buffer).setUint32(0, head.length, true);
        out.set(head, 4);
        const px = new Uint32Array(out.buffer, 0, out.length >> 2);
        let at = 4 + head.length;
        const aligned = at % 4 === 0;
        for (const [i, k] of tiles) {
            const buf = d.layers[i].colorBuffer, x0 = (k % across) << SHIFT, y0 = Math.floor(k / across) << SHIFT;
            const tw = Math.min(T, w - x0), th = Math.min(T, h - y0);
            for (let y = 0; y < th; y++) {
                const row = buf.subarray((y0 + y) * w + x0, (y0 + y) * w + x0 + tw);
                if (aligned) px.set(row, at >> 2);
                else out.set(new Uint8Array(row.buffer, row.byteOffset, tw * 4), at);
                at += tw * 4;
            }
        }
        this.ids = new Set(d.layers.map((/** @type {any} */ l) => l.ID));
        this.dirty = new Map();
        this.tiles = 0;
        this.all = false;
        this.work = 0;
        const n = tiles.length;
        return deflate(out).then((blob) => {
            if (n) this.tileBytes = (this.tileBytes + blob.size / n) / 2;     // what this painting's tiles take
            return blob;
        });
    }
}

/** @param {number} k @param {number} w @param {number} h */
function tileSize(k, w, h) {
    const across = tilesAcross(w), x0 = (k % across) << SHIFT, y0 = Math.floor(k / across) << SHIFT;
    return Math.max(0, Math.min(T, w - x0)) * Math.max(0, Math.min(T, h - y0));
}

/**
 * Puts the picture of the last of `snapshots` on `device`: the start project, then each snapshot in order.
 * @param {any} device @param {Blob} project  the segment's start
 * @param {{blob: Blob}[]} snapshots  the segment's first ones, up to the one wanted
 */
export async function restoreSnapshots(device, project, snapshots) {
    const state = await decodeProject(project);
    const { width: w, height: h } = state.meta;
    /** @type {import('../projectFile.js').LayerData[]} */
    let layers = state.layers.map((l) => ({ ...l, pixels: l.pixels.slice() }));
    for (const snapshot of snapshots) {
        const bytes = await inflate(snapshot.blob);
        const n = new DataView(bytes.buffer, bytes.byteOffset).getUint32(0, true);
        const head = JSON.parse(new TextDecoder().decode(bytes.subarray(4, 4 + n)));
        if (head.w !== w || head.h !== h) throw new Error('snapshot: another canvas size');
        const byId = new Map(layers.map((l) => [l.id, l]));
        layers = head.layers.map((/** @type {any} */ s) => ({
            id: s.id, opacity: s.opacity, blendMode: s.blendMode, visible: s.visible, locked: s.locked,
            pixels: byId.has(s.id) ? /** @type {any} */ (byId.get(s.id)).pixels : new Uint32Array(w * h),
        }));
        const across = tilesAcross(w);
        const src = bytes.slice(4 + n);             // aligned for Uint32 reads
        let word = 0;
        const px = new Uint32Array(src.buffer, 0, src.length >> 2);
        for (const [i, k] of head.tiles) {
            const buf = layers[i].pixels, x0 = (k % across) << SHIFT, y0 = Math.floor(k / across) << SHIFT;
            const tw = Math.min(T, w - x0), th = Math.min(T, h - y0);
            for (let y = 0; y < th; y++) {
                buf.set(px.subarray(word, word + tw), (y0 + y) * w + x0);
                word += tw;
            }
        }
        if (word * 4 !== src.length) throw new Error('snapshot: its tiles do not match');
    }
    device.loadProjectData({ meta: state.meta, layers });
}
