// Per-device sync state for a shared painting.
//
// The host numbers every operation (strokes at their end, layer actions and undo/redo as they
// arrive); the canonical document is the snapshot plus the numbered operations in number order.
// Each device draws its own strokes at once, tentatively, and keeps a tile journal per layer: the
// before-image of each tile the first time anything writes to it since the last canonical state.
//
// When a numbered operation arrives:
//   - fast path: it commutes with every tentative stroke (and the stroke being drawn): it is applied
//     (or, if it is ours, simply promoted) and its journal entries become its undo record;
//   - slow path: restore the journals (the canvas is then canonical), apply it, replay the tentative
//     strokes. While a local stroke is being drawn a slow-path operation waits for its end.
//
// Strokes commute when they are on different layers or touch disjoint tiles. Adding a layer,
// moving one and changing its visibility, lock, opacity or blend leave every layer's pixels alone,
// so they commute with strokes too; duplicate, delete, merge, undo and redo take the slow path.
//
// The canonical log keeps the last LOG_SIZE operations with what reverts each one, so a person can
// undo their own operation from under later ones: revert back to it, then re-apply the later ones.
// A numbered 'mark' (no pixels, not undoable) empties the log, so that every device's log starts at the
// same number: the host numbers one where a recording starts.
// A numbered 'access' (the canvas's sharing changes; no pixels, not undoable) is logged as a no-op entry,
// so that every device's undo reach stays the same.
// reject(id): the owner did not number one of our tentative strokes; restore the journals and replay the
// others (after the stroke being drawn, in order with the numbered operations waiting for it).
//
// The carry: the brush (footprint and size) the last numbered stroke left, as a replay of the numbered
// operations in order paints it (a mark, or reset, forgets it). A stroke starting with the carry is marked
// `carried`: a recording leaves its footprint out (recordingFile.js), and a replay starts it from the carry.
// The painter's own strokes leave the brush its device painted (the same as a replay paints: device.js
// remoteBegin), or the one their last repaint here left.

import { TileJournal } from './journal.js';

export const LOG_SIZE = 48;
export const UNDO_MARGIN = 8;   // operations that may be numbered while an undo is in flight

const DIRECT_ACTIONS = new Set(['add', 'move', 'visible', 'locked', 'opacity', 'blend']);

export const authorOf = (id) => id.slice(0, id.indexOf(':'));

export class SyncPeer {
    /**
     * @param {object} device
     * @param {object} layers   layer actions: {apply(op) → effect|null, revert(effect)}; see layerActions.js
     * @param {string} authorId
     */
    constructor(device, layers, authorId) {
        this.device = device;
        this.layerOps = layers;
        this.authorId = authorId;
        this.opCounter = 0;
        this.pending = [];          // our completed tentative strokes, oldest first
        this.local = null;          // the stroke being drawn: {id, layerId, tiles}
        this.deferred = [];         // numbered operations (and rejects: {reject: id}) waiting for the local stroke to end
        this.log = [];              // {op, effect, undone}
        this.redraws = 0;
        this.onDropped = null;      // fn(op): one of our strokes no longer applies
        this._applying = null;      // the operation whose writes are being journaled
        this._ends = new WeakMap(); // our tentative strokes → the brush each left
        this.reset();
        this.whole = true;          // the log holds every operation applied since this peer started

        const peer = this;
        device.writeHook = (layer, x0, y0, x1, y1) => {
            const cur = peer._applying || peer.local;
            if (!cur) return;
            const keys = peer._journal(layer).touch(layer.colorBuffer, x0, y0, x1, y1, cur.id);
            if (cur.tiles) for (const k of keys) cur.tiles.add(k);
        };
    }

    /** After the document is replaced (a snapshot): forget journals, log and painter state. */
    reset() {
        this.whole = false;
        this.journals = new Map();
        this.log = [];
        this.deferred = [];
        this.carry = null;          // {cbrushSize, footprint} or null
        this._ctx = this.device.createStrokeContext(this.device.maxBrushSize);
    }

    detach() {
        this.device.writeHook = null;
    }

    nextId() {
        return `${this.authorId}:${this.opCounter++}`;
    }

    get clean() {
        return !this.local && !this.pending.length && !this.deferred.length;
    }

    // ── local strokes ────────────────────────────────────────────────────────

    beginLocal(layer) {
        this.local = { id: this.nextId(), layerId: layer.ID, tiles: new Set() };
        return this.local.id;
    }

    /** @returns the tentative stroke op, ready to be sent */
    endLocal(captured) {
        const op = { kind: 'stroke', id: this.local.id, layerId: this.local.layerId, tiles: this.local.tiles,
                     state: captured.state, events: captured.events, endDab: captured.endDab, cancelled: captured.cancelled };
        if (!op.cancelled) this._ends.set(op, this.device.exportBrushState(this.device.localContext));
        this.local = null;
        this.pending.push(op);
        this._flushDeferred();
        return op;
    }

    /** Re-draws strokes that were never numbered (after a snapshot) and returns them, to send again. */
    replayPending() {
        const ops = this.pending;
        this.pending = [];
        for (const op of ops) this._replay(op);
        return this.pending.slice();
    }

    /**
     * Removes our tentative operation `id`, which will never be numbered.
     * @returns whether it was removed now (false: deferred until the local stroke ends, or not pending)
     */
    reject(id) {
        if (this.local || this.deferred.length) {
            this.deferred.push({ reject: id });
            return false;
        }
        return this._reject(id);
    }

    _reject(id) {
        if (!this.pending.some(p => p.id === id)) return false;
        this.redraws++;
        this._restoreJournals();
        const remaining = this.pending.filter(p => p.id !== id);
        this.pending = [];
        for (const p of remaining) this._replay(p);
        return true;
    }

    // ── numbered operations ──────────────────────────────────────────────────

    /** @returns whether the operation was applied now (false: deferred) */
    applyNumbered(op) {
        if (this.deferred.length || (this.local && !this._fast(op))) {
            this.deferred.push(op);
            return false;
        }
        this._applyNumbered(op);
        return true;
    }

    _flushDeferred() {
        const ops = this.deferred;
        this.deferred = [];
        for (const op of ops) {
            if (op.reject !== undefined) this._reject(op.reject);
            else this._applyNumbered(op);
        }
    }

    _applyNumbered(op) {
        if (op.kind === 'mark') { if (this.log.length) this.whole = false; this.log = []; this.carry = null; return; }
        if (op.kind === 'access') { this._record(op, null); return; }
        if (this._fast(op)) {
            const pidx = this.pending.findIndex(p => p.id === op.id);
            if (pidx >= 0) {
                const [mine] = this.pending.splice(pidx, 1);
                this._numberedStroke(op, mine);
            } else if (op.kind === 'stroke') {
                this._numberedStroke(op, null);
            } else {
                this._record(op, this.layerOps.apply(op, true));
            }
            return;
        }

        this.redraws++;
        this._restoreJournals();
        const remaining = this.pending.filter(p => p.id !== op.id);
        this.pending = [];
        if (op.kind === 'undo' || op.kind === 'redo') this._undoRedo(op);
        else if (op.kind === 'stroke') this._numberedStroke(op, null);
        else this._record(op, this.layerOps.apply(op, true));
        for (const p of remaining) this._replay(p);
    }

    _fast(op) {
        if (op.kind === 'mark' || op.kind === 'access') return true;
        if (op.kind === 'layer') return DIRECT_ACTIONS.has(op.action) && !this.local;
        if (op.kind !== 'stroke' || !this._applies(op)) return false;
        for (const p of this.pending) if (p.id !== op.id && !commutes(op, p)) return false;
        return !this.local || commutes(op, this.local);
    }

    _applies(op) {
        const layer = this._layer(op.layerId);
        return !!layer && !layer.locked;
    }

    // ── undo ─────────────────────────────────────────────────────────────────

    /** My most recent operation that undo would remove, or null. */
    undoTarget() {
        for (let i = this.log.length - 1; i >= this._reach(); i--) {
            const e = this.log[i];
            if (!e.undone && e.op.kind !== 'access' && authorOf(e.op.id) === this.authorId) return e.op.id;
        }
        return null;
    }

    /** Whether `id` (an operation I undid) can still be redone. */
    canRedo(id) {
        const i = this.log.findIndex(e => e.op.id === id);
        return i >= this._reach() && this.log[i].undone;
    }

    // The oldest log index still in the log after UNDO_MARGIN more operations are numbered.
    _reach() {
        return Math.max(0, this.log.length + UNDO_MARGIN - LOG_SIZE);
    }

    // Canvas is canonical here. Revert the log back to the target, flip it, re-apply what follows.
    _undoRedo(op) {
        const i = this.log.findIndex(e => e.op.id === op.target);
        if (i < 0 || this.log[i].op.kind === 'access' || authorOf(op.target) !== authorOf(op.id) ||
            this.log[i].undone !== (op.kind === 'redo')) return;
        for (let k = this.log.length - 1; k >= i; k--) {
            const e = this.log[k];
            if (e.effect) this._revert(e);
            e.effect = null;
        }
        this.log[i].undone = op.kind === 'undo';
        for (let k = i; k < this.log.length; k++) {
            const e = this.log[k];
            if (e.undone || e.op.kind === 'access') continue;
            e.effect = (e.op.kind === 'stroke') ? (this._applies(e.op) ? this._applyStroke(e.op, e.start) : null)
                                                : this.layerOps.apply(e.op);
        }
    }

    /** @param {any} [start]  a stroke's starting footprint (see _startOf), for painting it again */
    _record(op, effect, start = null) {
        if (op.kind === 'stroke' && effect === null && authorOf(op.id) === this.authorId) this.onDropped?.(op);
        this.log.push({ op, effect, undone: false, start });
        if (this.log.length > LOG_SIZE) { this.log.shift(); this.whole = false; }
    }

    _revert(e) {
        if (e.op.kind !== 'stroke') { this.layerOps.revert(e.effect); return; }
        const W = this.device.canvasWidth;
        for (const { layer, entry: { px, tx, ty, tw, th } } of e.effect) {
            for (let r = 0; r < th; r++) layer.colorBuffer.set(px.subarray(r * tw, (r + 1) * tw), (ty * 32 + r) * W + tx * 32);
            this.device.doc.layerChanged(layer, 'pixels');
        }
        this.device.present(0, 0, this.device.canvasWidth, this.device.canvasHeight);
    }

    // ── painting ─────────────────────────────────────────────────────────────

    _layer(id) {
        return this.device.layers.find(l => l.ID === id) || null;
    }

    _journal(layer) {
        let j = this.journals.get(layer);
        if (!j) this.journals.set(layer, j = new TileJournal(this.device.canvasWidth, this.device.canvasHeight));
        return j;
    }

    _restoreJournals() {
        for (const [layer, j] of this.journals) {
            if (j.size) {
                j.restore(layer.colorBuffer);
                this.device.doc.layerChanged(layer, 'pixels');
            }
        }
        this.device.backBufferValid = false;
        this.device.present(0, 0, this.device.canvasWidth, this.device.canvasHeight);
    }

    /** Takes op's journal entries out: they are its canonical before-images. */
    _take(id) {
        const out = [];
        for (const [layer, j] of this.journals) for (const entry of j.take(id)) out.push({ layer, entry });
        return out;
    }

    /**
     * A stroke numbered: applied now, or `mine` (our tentative stroke, painted here already) promoted. Logs
     * it with its starting brush and moves the carry on to the brush it leaves.
     */
    _numberedStroke(op, mine) {
        const start = this._startOf(op);
        const effect = mine ? this._take(op.id) : this._applyStroke(op, start);
        this._record(op, effect, start);
        if (effect === null) return;                    // not painted: the brush stays
        if (op.cancelled) this.carry = start && { cbrushSize: op.state.brushSize, footprint: start };
        else this.carry = mine ? this._ends.get(mine) : this.device.exportBrushState(this._ctx);
    }

    /**
     * The footprint a stroke starts with: its own (marking it `carried` when that is the carry), else the
     * carry for a stroke so marked (a recorded one), else none (the brush is cleaned at its first sample).
     */
    _startOf(op) {
        const s = op.state, fp = s.brushFootprint;
        if (fp) {
            op.carried = sameBrush(this.carry, s.brushSize, fp);
            return fp;
        }
        return (op.carried && this.carry) ? this.carry.footprint : null;
    }

    /** Applies a stroke canonically; returns its before-images, or null when it no longer applies. */
    _applyStroke(op, start) {
        const layer = this._layer(op.layerId);
        if (!layer || layer.locked) return null;
        this._applying = { id: op.id, tiles: null };
        this._paint(op, layer, start);
        this._applying = null;
        return this._take(op.id);
    }

    _replay(op) {
        const layer = this._layer(op.layerId);
        if (!layer || layer.locked) return;
        op.tiles = new Set();
        this._applying = op;
        this._paint(op, layer, op.state.brushFootprint);
        this._applying = null;
        if (!op.cancelled) this._ends.set(op, this.device.exportBrushState(this._ctx));
        this.pending.push(op);
    }

    _paint(op, layer, start) {
        const ctx = this._ctx;
        ctx.recorder.clearLast(ctx.aaBuffer);   // the per-stroke max-opacity record, left set by the last stroke
        const state = (start === op.state.brushFootprint) ? op.state : { ...op.state, brushFootprint: start };
        this.device.remoteBegin(ctx, state, layer);
        this.device.remoteEvents(ctx, op.events);
        if (op.cancelled) this.device.remoteCancel(ctx);
        else this.device.remoteEnd(ctx, op.endDab);
    }
}

/** Whether `carry` is the brush of this size and footprint, bit for bit. */
function sameBrush(carry, size, footprint) {
    if (!carry || carry.cbrushSize !== size || carry.footprint.length !== footprint.length) return false;
    const a = new Uint32Array(carry.footprint.buffer, carry.footprint.byteOffset, footprint.length);
    const b = new Uint32Array(footprint.buffer, footprint.byteOffset, footprint.length);
    for (let i = 0; i < a.length; i++) if (a[i] !== b[i]) return false;
    return true;
}

export function commutes(a, b) {
    if (a.layerId !== b.layerId) return true;
    for (const k of a.tiles) if (b.tiles.has(k)) return false;
    return true;
}

/** FNV-1a over the layers' ids, properties and pixels: equal documents give equal hashes. */
export function documentHash(layers, buffers) {
    let h = 0x811c9dc5;
    const mix = (v) => { h = Math.imul(h ^ (v >>> 0), 0x01000193); };
    layers.forEach((l, i) => {
        mix(l.ID); mix(l.opacity); mix(l.blendMode); mix(l.visible ? 1 : 0); mix(l.locked ? 1 : 0);
        const px = buffers[i];
        for (let k = 0; k < px.length; k++) mix(px[k]);
    });
    return h >>> 0;
}

/**
 * In-memory host sequencer for tests: numbers operations as they arrive and delivers them to
 * every peer in canonical order.
 */
export class InMemoryHost {
    constructor(...peers) {
        this.peers = peers;
        this.seq = 0;
    }

    sequence(op) {
        op.seq = ++this.seq;
        for (const p of this.peers) p.applyNumbered(op);
    }
}
