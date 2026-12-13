// Tile journal: saves each 32×32 tile's pixels the first time anything writes to it since the
// last canonical state. Restoring every journal tile gives back the exact canonical canvas,
// however the tentative strokes' dabs were interleaved.
//
// Usage:
//   - Install as device.writeHook: journal.hook(layer, x0, y0, x1, y1)
//   - After each hook call, the caller records which opId was active so the journal
//     knows which tentative op first captured each tile.
//   - Fast path: promoteOp(opId) drops the op's entries (they are canonical now).
//   - Redraw path: restore(colorBuffer) gives back the canonical canvas and clears the journal.

const TS = 32;

export class TileJournal {
    /** @param {number} W @param {number} H */
    constructor(W, H) {
        this.W = W;
        this.H = H;
        this.tilesX = (W + TS - 1) >> 5;
        /** @type {Map<number, {px: Uint32Array, tx: number, ty: number, tw: number, th: number}>} */
        this._before = new Map();
        /** @type {Map<number, string>} tile key → opId that first captured it */
        this._owner = new Map();
    }

    /**
     * Called by device.writeHook before a write to (x0, y0)–(x1, y1).
     * Captures tiles not yet in the journal.
     * @param {Uint32Array} colorBuffer
     * @param {number} x0 @param {number} y0 @param {number} x1 @param {number} y1
     * @param {string} opId  which tentative op is writing
     * @returns {Set<number>} all tile keys covered by the rect (new and existing)
     */
    touch(colorBuffer, x0, y0, x1, y1, opId) {
        const { W, H, tilesX, _before, _owner } = this;
        const keys = new Set();
        for (let ty = y0 >> 5; ty <= (y1 - 1) >> 5; ty++) {
            for (let tx = x0 >> 5; tx <= (x1 - 1) >> 5; tx++) {
                const key = tx + ty * tilesX;
                keys.add(key);
                if (!_before.has(key)) {
                    const tw = Math.min(TS, W - tx * TS);
                    const th = Math.min(TS, H - ty * TS);
                    const px = new Uint32Array(tw * th);
                    for (let r = 0; r < th; r++) {
                        const row = (ty * TS + r) * W + tx * TS;
                        px.set(colorBuffer.subarray(row, row + tw), r * tw);
                    }
                    _before.set(key, { px, tx, ty, tw, th });
                    _owner.set(key, opId);
                }
            }
        }
        return keys;
    }

    /**
     * Restores all journal tiles to colorBuffer and clears the journal.
     * @param {Uint32Array} colorBuffer
     */
    restore(colorBuffer) {
        const W = this.W;
        for (const { px, tx, ty, tw, th } of this._before.values()) {
            for (let r = 0; r < th; r++) {
                colorBuffer.set(px.subarray(r * tw, (r + 1) * tw), (ty * TS + r) * W + tx * TS);
            }
        }
        this._before.clear();
        this._owner.clear();
    }

    /**
     * Fast path: op `opId` is now canonical. Drops its journal entries; tiles first written by
     * later ops stay in the journal.
     * @param {string} opId
     */
    promoteOp(opId) {
        for (const [k, id] of this._owner) {
            if (id === opId) {
                this._before.delete(k);
                this._owner.delete(k);
            }
        }
    }

    /**
     * Removes and returns op `opId`'s entries: its tiles' before-images.
     * @param {string} opId
     */
    take(opId) {
        const out = [];
        for (const [k, id] of this._owner) {
            if (id === opId) {
                out.push(this._before.get(k));
                this._before.delete(k);
                this._owner.delete(k);
            }
        }
        return out;
    }

    /**
     * Writes every journal tile into `buffer` (a copy of the layer), leaving the journal as is.
     * @param {Uint32Array} buffer
     */
    restoreInto(buffer) {
        const W = this.W;
        for (const { px, tx, ty, tw, th } of this._before.values()) {
            for (let r = 0; r < th; r++) buffer.set(px.subarray(r * tw, (r + 1) * tw), (ty * TS + r) * W + tx * TS);
        }
    }

    get size() { return this._before.size; }
}
