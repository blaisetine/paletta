// A shared painting session over one Peer at a time (the guest may drop and rejoin).
//
// Messages on the reliable channel (JSON; long ones are split into 'part' messages):
//   op {op}            host → guest: a numbered operation
//   op-send {op}       guest → host: the guest's operation, to be numbered (dropped if already numbered)
//   snapshot {seq, size, applied} + binary chunks + snapshot-end
//                      host → guest: the canonical document (a project file), the last number in it
//                      and the guest's operation ids it already contains
//   hash {seq, h}      guest → host: the canonical document's hash; a mismatch makes the host resend the
//                      snapshot (a tripwire: deterministic painting should never trip it)
//   bye {reason}       'ended' | 'left' | 'removed'
//   sdp, ice, media, point, presence, rec   routed to handlers registered with on()
// A recording (host): a numbered 'mark' starts it (both undo logs start there), then every numbered
// operation is handed to the recorder with its time.

import { SyncPeer, documentHash } from './sync.js';
import { LayerActions } from './layerActions.js';
import { sendBinary } from './peer.js';
import { encodeProject } from '../projectFile.js';
import { toast } from '../ui/toast.js';

const PART = 16000;             // characters per 'part' message, well under the channel's message limit
const SNAP_CHUNK = 64 * 1024;
const HIGH_WATER = 1 << 20;     // pause sending a snapshot while this much is queued
const AUTOSAVE_EVERY = 32;
const HASH_EVERY = 16;
const ROUTED = new Set(['sdp', 'ice', 'media', 'point', 'presence', 'rec']);
const NO_HISTORY = new Proxy({}, { get: () => () => {} });

export class Session {
    constructor({ device, isHost, me, other }) {
        this.device = device;
        this.isHost = isHost;
        this.me = me;
        this.other = other;
        this.peer = null;
        this.state = 'syncing';
        this.onReady = null;
        this.onPeerLost = null;
        this.onEnded = null;
        this.onLocalSample = null;
        this.onLocalStrokeEnd = null;
        this.onUndoState = null;

        this.seq = 0;
        this._handlers = new Map();
        this._undone = [];          // my undone operations, most recent last (redo pops)
        this._parts = null;
        this._outbox = null;        // host: messages held while a snapshot is being sent
        this._inbox = null;         // guest: numbered ops held from a snapshot's header until it is loaded
        this._snap = null;
        this._snapshotWanted = false;
        this._sinceSave = 0;
        this._saveWanted = false;
        this._hashes = new Map();   // host: seq → canonical hash
        this._applied = new Set();  // host: every numbered operation id
        this._recording = null;     // host: {t0, onOp} while recording

        const lp = device.layerPanel;
        this.layerActions = new LayerActions(device, lp, isHost ? 'h' : 'g');
        this.sync = new SyncPeer(device, {
            apply: (op, first) => this.layerActions.apply(op, first),
            revert: (e) => this.layerActions.revert(e),
        }, isHost ? 'h' : 'g');
        this.sync.onDropped = () => toast('A stroke of yours was not kept: its layer was deleted or locked.');
        this._installSink();
        this._installLayerIntents();
        this._installHistory();
    }

    // ── public ───────────────────────────────────────────────────────────────

    attachPeer(peer) {
        this.peer = peer;
        this.state = 'syncing';
        peer.onmessage = (m) => this._receive(m);
        peer.onclose = () => this._peerClosed(peer);
        if (this.isHost) {
            this._snapshotWanted = true;
            this._maybeSnapshot();
        }
    }

    send(msg) {
        if (!this.peer) return;
        if (this._outbox && msg.type !== 'part') { this._outbox.push(msg); return; }
        const text = JSON.stringify(msg);
        if (text.length <= PART) { this.peer.send(msg); return; }
        const id = (this._partId = (this._partId || 0) + 1), n = Math.ceil(text.length / PART);
        for (let i = 0; i < n; i++) this.peer.send({ type: 'part', id, i, n, data: text.slice(i * PART, (i + 1) * PART) });
    }

    on(type, fn) {
        this._handlers.set(type, fn);
    }

    end() {
        if (this.state === 'ended') return;
        if (this.peer) this.peer.send({ type: 'bye', reason: this.isHost ? 'ended' : 'left' });
        this._teardown('local');
    }

    removeGuest() {
        if (!this.isHost || !this.peer) return;
        const peer = this.peer;
        peer.send({ type: 'bye', reason: 'removed' });
        this.peer = null;
        this.state = 'lost';
        peer.onclose = null;
        setTimeout(() => peer.close(), 200);    // let the bye go out
        this.onPeerLost?.();
    }

    /**
     * Host: starts recording here. Numbers a 'mark', then hands it and every later numbered operation
     * (wire form, with its seq) to onOp(op, ms since the start). Resolves with the canonical document at
     * the start as a project file. Call when sync is clean (no stroke of the host's in progress).
     */
    startRecording(onOp) {
        if (!this.isHost) throw new Error('Only the host records');
        const t0 = performance.now();
        this._recording = null;
        const mark = { kind: 'mark', id: this.sync.nextId() };
        this._number(mark);
        const d = this.device;
        const layers = d.layers.map(l => ({ opacity: l.canonicalOpacity, blendMode: l.blendMode, visible: l.visible,
                                            locked: l.locked, colorBuffer: l.colorBuffer.slice(), ID: l.ID }));
        this._recording = { t0, onOp };
        onOp(wire(mark), 0);
        return encodeProject({ name: 'recording', width: d.canvasWidth, height: d.canvasHeight, bgColor: d.bgColor, layers }, null);
    }

    stopRecording() {
        this._recording = null;
    }

    get canUndo() { return !!this._undoTarget(); }

    get canRedo() {
        const id = this._undone[this._undone.length - 1];
        return !!id && this.sync.canRedo(id);
    }

    undo() {
        const target = this._undoTarget();
        if (!target) return;
        this._undone.push(target);
        this._submit({ kind: 'undo', id: this.sync.nextId(), target });
    }

    redo() {
        if (!this.canRedo) return;
        this._submit({ kind: 'redo', id: this.sync.nextId(), target: this._undone.pop() });
    }

    // ── local operations ─────────────────────────────────────────────────────

    _installSink() {
        const session = this, sync = this.sync;
        let cur = null;
        this.device.strokeSink = {
            begin(state, layer) {
                sync.beginLocal(layer);
                cur = { state, events: [], endDab: null, cancelled: false };
            },
            events(ev) {
                if (!cur) return;
                for (let i = 0; i < ev.length; i++) cur.events.push(ev[i]);
                if (ev[0] === 0 && session.onLocalSample) session.onLocalSample(ev[1] / 65536, ev[2] / 65536, ev[3]);
            },
            end(endDab) {
                if (!cur) return;
                cur.endDab = endDab;
                session._localDone(cur);
                cur = null;
            },
            cancel() {
                if (!cur) return;
                cur.cancelled = true;
                session._localDone(cur);
                cur = null;
            },
        };
    }

    _localDone(captured) {
        const op = this.sync.endLocal(captured);
        this.onLocalStrokeEnd?.();
        this._submit(op);
        if (this._snap && this._snap.done) this._loadSnapshot();
        this._maybeSnapshot();
        this._maybeSave();
    }

    _installLayerIntents() {
        const lp = this.device.layerPanel, P = Object.getPrototypeOf(lp);
        const id = (i) => lp.layers[i] && lp.layers[i].ID;
        const newId = () => (Math.random() * 0x100000000) >>> 0;
        const intent = (fields) => {
            if (!this.isHost && !this.peer) { toast('Layer changes wait until you are connected again.'); return; }
            this._submit({ kind: 'layer', id: this.sync.nextId(), ...fields });
        };
        this._wrapped = {
            addLayer: () => { if (P.canAddLayer.call(lp)) intent({ action: 'add', newId: newId() }); },
            duplicateLayer: (i) => { if (P.canAddLayer.call(lp)) intent({ action: 'duplicate', layerId: id(i), newId: newId() }); },
            deleteLayer: (i) => intent({ action: 'delete', layerId: id(i) }),
            mergeLayer: (i) => intent({ action: 'merge', layerId: id(i) }),
            toggleLayerVisible: (i) => intent({ action: 'visible', layerId: id(i), value: !lp.layers[i].visible }),
            toggleLayerLocked: (i) => intent({ action: 'locked', layerId: id(i), value: !lp.layers[i].locked }),
            setLayerOpacity: (i, v) => intent({ action: 'opacity', layerId: id(i), value: v }),
            setLayerBlendMode: (i, v) => intent({ action: 'blend', layerId: id(i), value: v }),
            moveLayer: (from, to, updateDisplayList) => {
                if (!updateDisplayList) {   // a drag already moved the row: put it back until the move is numbered
                    const last = lp.layers.length - 1;
                    lp.pageSlider.moveItem(last - to, last - from);
                }
                intent({ action: 'move', layerId: id(from), to });
            },
        };
        Object.assign(lp, this._wrapped);
        this._lpHistory = lp.history;
        lp.history = NO_HISTORY;
    }

    _installHistory() {
        const h = typeof app !== 'undefined' && app.history;
        if (!h) return;
        h.prev = () => this.undo();
        h.next = () => this.redo();
        this._updateUndo();
    }

    _updateUndo() {
        if (typeof app !== 'undefined') {
            app.historyPrev?.enable(this.canUndo);
            app.historyNext?.enable(this.canRedo);
        }
        this.onUndoState?.();
    }

    _undoTarget() {
        const skip = new Set(this._undone);
        for (let i = this.sync.pending.length - 1; i >= 0; i--) {
            const id = this.sync.pending[i].id;
            if (!skip.has(id)) return id;
        }
        for (let i = this.sync.log.length - 1; i >= this.sync._reach(); i--) {
            const e = this.sync.log[i];
            if (!e.undone && !skip.has(e.op.id) && e.op.id.startsWith(this.sync.authorId + ':')) return e.op.id;
        }
        return null;
    }

    _submit(op) {
        if (op.kind === 'stroke' || op.kind === 'layer') this._undone = [];
        if (this.isHost) this._number(op);
        else if (this.peer && this.state === 'live') this.send({ type: 'op-send', op: wire(op) });
        // a guest's stroke made while disconnected stays pending and is sent on rejoin
        this._updateUndo();
    }

    // ── host ─────────────────────────────────────────────────────────────────

    _number(op) {
        op.seq = ++this.seq;
        this._applied.add(op.id);
        this.sync.applyNumbered(op);
        const w = (this.peer || this._recording) ? wire(op) : null;
        if (this.peer) this.send({ type: 'op', op: w });
        if (this._recording) this._recording.onOp(w, performance.now() - this._recording.t0);
        if (op.seq % HASH_EVERY === 0 && this.sync.clean) this._recordHash(op.seq);
        if (++this._sinceSave >= AUTOSAVE_EVERY) { this._saveWanted = true; this._maybeSave(); }
        this._updateUndo();
    }

    _recordHash(seq) {
        this._hashes.set(seq, this._hash());
        for (const k of this._hashes.keys()) if (k < seq - 8 * HASH_EVERY) this._hashes.delete(k);
    }

    _hash() {
        const layers = this.device.layers;
        return documentHash(layers.map(l => ({ ...l, opacity: l.canonicalOpacity })), layers.map(l => l.colorBuffer));
    }

    _maybeSave() {
        if (!this.isHost || !this._saveWanted || !this.sync.clean) return;
        this._saveWanted = false;
        this._sinceSave = 0;
        this._save();
    }

    _save() {
        const g = typeof app !== 'undefined' && app.gallery;
        if (!g || !g.saveSession) return Promise.resolve();
        return g.saveSession(this.device, (g.current && g.current.name) || 'Painted together')
            .catch(e => toast('Could not save the painting: ' + e.message, { kind: 'error' }));
    }

    _maybeSnapshot() {
        if (this._snapshotWanted && this.peer && this.sync.clean) {
            this._snapshotWanted = false;
            this._sendSnapshot();
        }
    }

    async _sendSnapshot() {
        const peer = this.peer, d = this.device;
        this.sync.reset();          // both sides start the undo log here
        this._undone = [];
        const seq = this.seq;
        const layers = d.layers.map(l => ({ opacity: l.canonicalOpacity, blendMode: l.blendMode, visible: l.visible,
                                            locked: l.locked, colorBuffer: l.colorBuffer.slice(), ID: l.ID }));
        const applied = [...this._applied].filter(id => id.startsWith('g:'));
        this._outbox = [];
        const blob = await encodeProject({ name: 'shared', width: d.canvasWidth, height: d.canvasHeight, bgColor: d.bgColor, layers }, null);
        const bytes = new Uint8Array(await blob.arrayBuffer());
        if (this.peer !== peer) return;
        const outbox = this._outbox;
        this._outbox = null;
        this.send({ type: 'snapshot', seq, size: bytes.length, applied });
        this._outbox = outbox;
        for (let at = 0; at < bytes.length; at += SNAP_CHUNK) {
            while (peer._dc.bufferedAmount > HIGH_WATER) {
                await new Promise(r => setTimeout(r, 20));
                if (this.peer !== peer) return;
            }
            sendBinary(peer, bytes.slice(at, at + SNAP_CHUNK).buffer);
        }
        this._outbox = null;
        this.send({ type: 'snapshot-end' });
        for (const m of outbox) this.send(m);
        this.state = 'live';
        this._updateUndo();
        this.onReady?.();
    }

    // ── guest ────────────────────────────────────────────────────────────────

    async _loadSnapshot() {
        if (this.sync.local) return;            // after the stroke being drawn (_localDone)
        const snap = this._snap;
        this._snap = null;
        await this.device.loadStorageData(new Blob(snap.chunks));
        this.sync.reset();
        this._undone = [];
        this.seq = snap.seq;
        const applied = new Set(snap.applied);
        this.sync.pending = this.sync.pending.filter(p => !applied.has(p.id));
        const resend = this.sync.replayPending();
        this.state = 'live';
        for (const op of resend) this.send({ type: 'op-send', op: wire(op) });
        const inbox = this._inbox;
        this._inbox = null;
        for (const m of inbox) this._handle(m);
        this._updateUndo();
        this.onReady?.();
    }

    // ── receiving ────────────────────────────────────────────────────────────

    _receive(msg) {
        if (msg.type === 'part') {
            if (msg.i === 0) this._parts = [];
            this._parts.push(msg.data);
            if (msg.i < msg.n - 1) return;
            msg = JSON.parse(this._parts.join(''));
            this._parts = null;
        }
        if (this._inbox && msg.type === 'op') { this._inbox.push(msg); return; }
        this._handle(msg);
    }

    _handle(msg) {
        switch (msg.type) {
        case 'op': {
            if (this.isHost) return;
            const op = unwire(msg.op);
            if (op.seq <= this.seq) return;     // already in the snapshot just loaded
            this.seq = op.seq;
            this.sync.applyNumbered(op);
            if (op.seq % HASH_EVERY === 0 && this.sync.clean) this.send({ type: 'hash', seq: op.seq, h: this._hash() });
            this._updateUndo();
            return;
        }
        case 'op-send':
            if (this.isHost && !this._applied.has(msg.op.id)) this._number(unwire(msg.op));
            return;
        case 'snapshot':
            if (!this.isHost) {
                this._snap = { seq: msg.seq, applied: msg.applied, chunks: [], done: false };
                this._inbox = this._inbox || [];    // ops after it wait for the load (which waits for a stroke in progress)
            }
            return;
        case 'canvas-binary':
            if (this._snap) this._snap.chunks.push(msg.buffer);
            return;
        case 'snapshot-end':
            if (this._snap) { this._snap.done = true; this._loadSnapshot(); }
            return;
        case 'hash':
            if (this.isHost && this._hashes.has(msg.seq) && this._hashes.get(msg.seq) !== msg.h) {
                console.warn('collab: document hash mismatch at', msg.seq, '— resending the snapshot');
                this._snapshotWanted = true;
                this._maybeSnapshot();
            }
            return;
        case 'bye':
            this._teardown(msg.reason);
            return;
        default:
            if (ROUTED.has(msg.type)) this._handlers.get(msg.type)?.(msg);
        }
    }

    _peerClosed(peer) {
        if (peer !== this.peer || this.state === 'ended') return;
        this.peer = null;
        this.state = 'lost';
        this._outbox = null;
        this._snap = null;
        this.onPeerLost?.();
    }

    _teardown(reason) {
        if (this.state === 'ended') return;
        const wasHost = this.isHost;
        this.state = 'ended';
        const d = this.device, lp = d.layerPanel;
        d.strokeSink = null;
        this.sync.detach();
        for (const k of Object.keys(this._wrapped)) delete lp[k];
        lp.history = this._lpHistory;
        if (typeof app !== 'undefined' && app.history) {
            delete app.history.prev;
            delete app.history.next;
            app.history.reset(d.canvasWidth, d.canvasHeight);
        }
        const peer = this.peer;
        this.peer = null;
        if (peer) { peer.onclose = null; setTimeout(() => peer.close(), 200); }
        if (wasHost) this._save();
        this.onEnded?.(reason);
    }
}

// ── wire format ──────────────────────────────────────────────────────────────

function wire(op) {
    const out = { ...op };
    if (op.tiles) out.tiles = [...op.tiles];
    if (op.state && op.state.brushFootprint instanceof Float32Array) {
        out.state = { ...op.state, brushFootprint: toBase64(op.state.brushFootprint) };
    }
    return out;
}

function unwire(raw) {
    const op = { ...raw };
    if (raw.tiles) op.tiles = new Set(raw.tiles);
    if (raw.state && typeof raw.state.brushFootprint === 'string') {
        op.state = { ...raw.state, brushFootprint: fromBase64(raw.state.brushFootprint) };
    }
    return op;
}

function toBase64(f32) {
    const bytes = new Uint8Array(f32.buffer, f32.byteOffset, f32.byteLength);
    let s = '';
    for (let i = 0; i < bytes.length; i += 0x8000) s += String.fromCharCode.apply(null, bytes.subarray(i, i + 0x8000));
    return btoa(s);
}

function fromBase64(text) {
    const s = atob(text), bytes = new Uint8Array(s.length);
    for (let i = 0; i < s.length; i++) bytes[i] = s.charCodeAt(i);
    return new Float32Array(bytes.buffer);
}

export { wire, unwire };
