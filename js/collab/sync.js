// Host sequencer and per-device sync state.
//
// Each device has a SyncPeer that:
//   1. Tracks tiles touched by each tentative stroke (for commute checking).
//   2. Maintains a TileJournal: before-images of every tile written since the last canonical op.
//   3. When a numbered op arrives:
//      - Fast path: commutes with all pending → promote it, clear its journal entries.
//      - Redraw: restore the journal, apply canonical op, replay remaining pending ops.
//
// Ops commute when they are on different layers, or touch disjoint tiles of the same layer,
// or one is a metadata change (layer opacity / blend / visibility) and the other is a stroke.
//
// For S3 (in-memory transport): the host assigns sequence numbers synchronously. The same op
// struct is passed to both devices, so tile sets computed on one device are reused on the other
// (tile coverage is determined by the stroke path and brush size, both of which are the same on
// both devices given the same events and canvas dimensions).

import { TileJournal } from './journal.js';

/** @typedef {{ id: string, state: any, events: any[], endDab: boolean|null, cancelled: boolean, layerId: number, tiles: Set<number> }} SyncOp */

export class SyncPeer {
    /**
     * @param {object} device
     * @param {object} layer
     * @param {string} authorId   short string identifier, unique across the session
     */
    constructor(device, layer, authorId) {
        this.device = device;
        this.layer = layer;
        this.authorId = authorId;
        this.opCounter = 0;
        this.journal = new TileJournal(device.canvasWidth, device.canvasHeight);
        /** @type {SyncOp[]} */
        this.pending = [];
        this._remoteCtx = device.createStrokeContext(device.maxBrushSize);
        this.redraws = 0;

        // Write hook: captures tiles and optionally accumulates into _activeTiles.
        this._activeOpId = /** @type {string|null} */ (null);
        this._activeTiles = /** @type {Set<number>|null} */ (null);
        const peer = this;
        device.writeHook = (layer, x0, y0, x1, y1) => {
            if (!peer._activeOpId) return;
            const keys = peer.journal.touch(layer.colorBuffer, x0, y0, x1, y1, peer._activeOpId);
            if (peer._activeTiles) for (const k of keys) peer._activeTiles.add(k);
        };
    }

    /**
     * Call before beginning a local stroke. Returns the new op id.
     * @returns {string}
     */
    beginLocalStroke() {
        const id = `${this.authorId}:${this.opCounter++}`;
        this._activeOpId = id;
        this._activeTiles = new Set();
        return id;
    }

    /**
     * Call after a local stroke completes (sinkData comes from strokeSink).
     * @param {{ state: any, events: any[], endDab: boolean|null, cancelled: boolean }} sinkData
     * @param {number} layerId   layer.ID
     * @returns {SyncOp}
     */
    endLocalStroke(sinkData, layerId) {
        const op = {
            id: this._activeOpId,
            state: sinkData.state, events: sinkData.events,
            endDab: sinkData.endDab, cancelled: sinkData.cancelled,
            layerId, tiles: this._activeTiles,
        };
        this.pending.push(op);
        this._activeOpId = null;
        this._activeTiles = null;
        return op;
    }

    /**
     * A numbered op arrives (from the host sequencer).
     * @param {SyncOp} op
     * @returns {boolean} whether a redraw happened
     */
    applyNumbered(op) {
        const pidx = this.pending.findIndex(p => p.id === op.id);
        const isOurs = pidx >= 0;

        // Commute with every other pending op?
        let commutes = true;
        for (let i = 0; i < this.pending.length && commutes; i++) {
            if (i === pidx) continue;
            if (!this._commutes(op, this.pending[i])) commutes = false;
        }

        if (commutes) {
            if (isOurs) this.pending.splice(pidx, 1);
            this.journal.promoteOp(op.id);
            if (!isOurs) {
                this._applyOp(op);
                this.journal.promoteOp(op.id);  // the apply created canonical entries; drop them
            }
            return false;
        }

        // Redraw.
        this.redraws++;
        this.journal.restore(this.layer.colorBuffer);
        const remaining = this.pending.filter(p => p.id !== op.id);
        this.pending = [];
        // Apply the canonical op; its tiles become canonical immediately.
        this._applyOp(op);
        this.journal.promoteOp(op.id);
        // Replay remaining tentative ops in creation order, re-tracking tiles.
        for (const p of remaining) this._replayAndAdd(p);
        return true;
    }

    // ── private ──────────────────────────────────────────────────────────────

    // Clear aaBuffer before each remote stroke. aaBuffer tracks max opacity written per pixel
    // within a stroke (for intra-stroke deduplication) and is never cleared by recorder.end(),
    // so stale values from prior strokes on this context would incorrectly skip interior pixels.
    _resetCtx(ctx) {
        ctx.aaBuffer.fill(0);
    }

    _commutes(a, b) {
        if (a.layerId !== b.layerId) return true;
        for (const k of a.tiles) if (b.tiles.has(k)) return false;
        return true;
    }

    /** Apply an op via the remote context. The write hook journals its tiles. */
    _applyOp(op) {
        this._activeOpId = op.id;
        this._activeTiles = null;   // canonical apply: don't update op.tiles
        const ctx = this._remoteCtx;
        this._resetCtx(ctx);
        this.device.remoteBegin(ctx, op.state, this.layer);
        this.device.remoteEvents(ctx, op.events);
        if (op.cancelled) this.device.remoteCancel(ctx);
        else this.device.remoteEnd(ctx, op.endDab);
        this._activeOpId = null;
    }

    /** Replay a pending op via the remote context, re-track its tiles, and push to pending. */
    _replayAndAdd(op) {
        const tiles = new Set();
        this._activeOpId = op.id;
        this._activeTiles = tiles;
        const ctx = this._remoteCtx;
        this._resetCtx(ctx);
        this.device.remoteBegin(ctx, op.state, this.layer);
        this.device.remoteEvents(ctx, op.events);
        if (op.cancelled) this.device.remoteCancel(ctx);
        else this.device.remoteEnd(ctx, op.endDab);
        this._activeOpId = null;
        this._activeTiles = null;
        op.tiles = tiles;
        this.pending.push(op);
    }
}

/**
 * In-memory host sequencer for tests.  Numbers ops as they arrive and delivers them to both
 * SyncPeers in canonical order.
 */
export class InMemoryHost {
    /**
     * @param {SyncPeer} a
     * @param {SyncPeer} b
     */
    constructor(a, b) {
        this.a = a;
        this.b = b;
        this.seq = 0;
    }

    /** @param {SyncOp} op */
    sequence(op) {
        op.seq = ++this.seq;
        this.a.applyNumbered(op);
        this.b.applyNumbered(op);
    }
}
