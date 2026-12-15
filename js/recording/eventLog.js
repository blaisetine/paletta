// @ts-check
// A recording's events while it runs (eventCapture.js has the kinds), kept compact: the pointer samples,
// nearly all of them, as columns of numbers (no array per sample), the rest as arrays [t, kind, …].
// finish() puts them in time order (then arrival order, as input timestamps may come before the call that
// saw them) with times since the recording's start; toArray() gives them all as arrays.

import { FloatColumn } from './codec.js';

const COLUMNS = ['t', 'type', 'id', 'ptype', 'x', 'y', 'pressure', 'tiltX', 'tiltY', 'buttons'];

export class EventLog {
    constructor() {
        /** @type {any[][]} the events that are not pointer samples */
        this.other = [];
        /** @type {number[]} for each, how many pointer samples come before it */
        this.otherAt = [];
        /** @type {Record<string, FloatColumn>} */
        this.p = {};
        for (const c of COLUMNS) this.p[c] = new FloatColumn();
        this.finished = false;
    }

    get pointers() { return this.p.t.length; }
    get count() { return this.other.length + this.pointers; }

    /** A pointer sample ([t, 'p', type, id, pointerType, x, y, pressure, tiltX, tiltY, buttons] without the kind). */
    pointer(t, type, id, ptype, x, y, pressure, tiltX, tiltY, buttons) {
        const p = this.p;
        p.t.push(t); p.type.push(type); p.id.push(id); p.ptype.push(ptype); p.x.push(x); p.y.push(y);
        p.pressure.push(pressure); p.tiltX.push(tiltX); p.tiltY.push(tiltY); p.buttons.push(buttons);
    }

    /** @param {any[]} e [t, kind, …] */
    push(e) {
        if (e[1] === 'p') {
            this.pointer(e[0], e[2], e[3], e[4], e[5], e[6], e[7], e[8], e[9], e[10]);
        } else {
            this.other.push(e);
            this.otherAt.push(this.pointers);
        }
    }

    /** The last event when it is not a pointer sample (a value dragged merges into it), else null. */
    lastOther() {
        const k = this.other.length - 1;
        return (k >= 0 && this.otherAt[k] === this.pointers) ? this.other[k] : null;
    }

    /** Pointer sample `i` as an array. @param {number} i */
    pointerAt(i) {
        const p = this.p;
        return [p.t.get(i), 'p', p.type.get(i), p.id.get(i), p.ptype.get(i), p.x.get(i), p.y.get(i),
                p.pressure.get(i), p.tiltX.get(i), p.tiltY.get(i), p.buttons.get(i)];
    }

    /**
     * Time order, and times in ms since `t0` (to 0.1 ms; earlier ones at 0).
     * @param {number} t0
     */
    finish(t0) {
        if (this.finished) return;
        const n = this.pointers, T = this.p.t.values;
        let sorted = true;
        for (let i = 1; i < n && sorted; i++) if (T[i] < T[i - 1]) sorted = false;
        /** @type {Float64Array | null} arrival index of each pointer sample, once they were reordered */
        let arrival = null;
        if (!sorted) {
            const order = Array.from({ length: n }, (_, i) => i).sort((a, b) => T[a] - T[b] || a - b);
            for (const c of COLUMNS) {
                const col = this.p[c], v = col.values.slice(0, n);
                for (let i = 0; i < n; i++) col.values[i] = v[order[i]];
            }
            arrival = Float64Array.from(order);
        }
        const other = this.other, at = this.otherAt;
        const idx = other.map((_, k) => k).sort((a, b) => other[a][0] - other[b][0] || a - b);
        const pos = idx.map((k) => {
            const t = other[k][0], a = at[k];
            let lo = 0, hi = n;                                     // first sample at or after t
            while (lo < hi) { const m = (lo + hi) >> 1; if (T[m] < t) lo = m + 1; else hi = m; }
            let ub = lo;                                            // past the samples at t
            while (ub < n && T[ub] === t) ub++;
            if (!arrival) return Math.min(Math.max(a, lo), ub);
            let p = lo;                                             // at the same time, the ones that came before
            for (let i = lo; i < ub; i++) if (arrival[i] < a) p++;
            return p;
        });
        // positions only grow: equal times keep their arrival order, as the samples do
        for (let i = 1; i < pos.length; i++) if (pos[i] < pos[i - 1]) pos[i] = pos[i - 1];
        const time = (/** @type {number} */ t) => Math.max(0, Math.round((t - t0) * 10) / 10);
        this.other = idx.map((k) => { const e = other[k]; e[0] = time(e[0]); return e; });
        this.otherAt = pos;
        for (let i = 0; i < n; i++) T[i] = time(T[i]);
        this.finished = true;
    }

    /** Every event as [t, kind, …], in order. */
    toArray() {
        const out = [], n = this.pointers, other = this.other, at = this.otherAt;
        let k = 0;
        for (let i = 0; i <= n; i++) {
            while (k < other.length && at[k] <= i) out.push(other[k++]);
            if (i < n) out.push(this.pointerAt(i));
        }
        return out;
    }
}
