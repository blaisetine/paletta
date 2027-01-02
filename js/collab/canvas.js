// One canvas of a shared painting, over a Room: its owner numbers every operation on it; viewers draw
// the snapshot plus the numbered operations and send their own to the owner. One CanvasSession per canvas
// this device knows; a CanvasRouter (one per room) takes the Room's canvas messages and hands each to its
// canvas's session. The canvas id is the owner's pid.
//
// Messages on the reliable channel (JSON, every one with canvas: <owner pid>):
//   sub {canvas}                 viewer → owner: show me this canvas (refused when private: canvas-closed)
//   unsub {canvas}               viewer → owner
//   snapshot {canvas, seq, size, applied, tail, access} + binary chunks + snapshot-end {canvas}
//                                owner → viewer: a project file, the last number, the viewer's op ids already
//                                in, and the ops numbered after the file (the owner is away)
//   op {canvas, op}              owner → viewers: a numbered operation
//   op-send {canvas, op}         viewer → owner: to be numbered (dropped if already numbered)
//   reject {canvas, id}          owner → author: not numbered, the canvas is read-only (or private) for others
//   hash {canvas, seq, h}        viewer → owner: its document's hash after op seq; on a mismatch (compared only
//                                while shown) the owner sends that viewer a new snapshot
//   canvas-closed {canvas, reason}   owner → viewer: 'private' (made private, or sub refused) | 'ended'
//   canvas-info {canvas, exists, access, name}   owner → all: on create, on access change, to a newcomer
// Binary chunks carry no canvas: they belong to the snapshot in progress from their sender.
//
// Owner: a new viewer gets a numbered 'mark' (every device's undo log restarts there), then the snapshot.
// hide() (the owner views another canvas) also numbers a 'mark', encodes the canonical document into `blob`
// and starts `tail`: ops numbered while away are checked, forwarded and recorded, not drawn; show() loads
// `blob` and applies `tail`. setAccess() numbers {kind:'access', level} before the change takes effect.
// A recording gets every numbered op on this canvas, shown or away, and nothing from another canvas.
// onViewer(pid, here) tells the owner who subscribes and who stops.
// resubscribe() (viewer) asks for a new snapshot over a new link, keeping the strokes not yet numbered.

import { SyncPeer, documentHash, authorOf } from './sync.js';
import { LayerActions } from './layerActions.js';
import { encodeProject } from '../projectFile.js';
import { toast, describeError } from '../ui/toast.js';

const SNAP_CHUNK = 64 * 1024;
const HIGH_WATER = 1 << 20;     // pause sending a snapshot while this much is queued on the link
const AUTOSAVE_EVERY = 32;       // owner: a save once this many ops are numbered…
const AUTOSAVE_MIN_MS = 15000;   // …and at most this often: a save encodes every layer, a costly task
const HASH_EVERY = 16;
const VIEWER_KINDS = new Set(['stroke', 'layer', 'undo', 'redo']);
const LEVELS = new Set(['rw', 'ro', 'private']);
const CLOSE_REASONS = new Set(['private', 'owner-left', 'ended']);

export const CANVAS_MESSAGES = ['sub', 'unsub', 'snapshot', 'canvas-binary', 'snapshot-end', 'op', 'op-send',
                                'reject', 'hash', 'canvas-closed', 'canvas-info'];
export const READ_ONLY_TOAST = 'This canvas is read-only now: your stroke was not kept.';

const now = () => (globalThis.performance ? performance.now() : Date.now());
const routers = new WeakMap();

// ── routing ──────────────────────────────────────────────────────────────────

export class CanvasRouter {
    /** The room's router (made on first use): sessions of one room share it. */
    static for(room) {
        return routers.get(room) || new CanvasRouter(room);
    }

    constructor(room) {
        this.room = room;
        this.sessions = new Map();      // canvas → CanvasSession on this device
        this.canvases = new Map();      // canvas → {access, name}: every canvas announced (mine included)
        this.onInfo = null;             // fn(canvas, {access, name} | null): a canvas appeared, changed or went
        this._current = new WeakMap();  // device → the session shown (or being shown) on it
        this._epochs = new WeakMap();   // device → shows so far
        routers.set(room, this);
        for (const type of CANVAS_MESSAGES) room.on(type, (msg, from) => this._dispatch(type, msg, from));
    }

    get(canvas) {
        return this.sessions.get(canvas) || null;
    }

    /** The session shown on `device` (or being shown), or null. */
    shownOn(device) {
        return this._current.get(device) || null;
    }

    /** A newcomer: tells it about my canvases. Call from room.onLinkUp. */
    announce(pid) {
        for (const s of this.sessions.values()) if (s.isOwner) s._sendInfo(pid);
    }

    /** A person left (reason 'left' | 'removed') or the host ended the session ('ended'). */
    peerLeft(pid, reason = 'left') {
        for (const s of [...this.sessions.values()]) s._peerLeft(pid, reason);
        if (this.canvases.delete(pid)) this.onInfo?.(pid, null);
    }

    _add(session) {
        if (this.sessions.has(session.owner)) throw new Error('This canvas already has a session here');
        this.sessions.set(session.owner, session);
    }

    _remove(session) {
        if (this.sessions.get(session.owner) === session) this.sessions.delete(session.owner);
        if (this._current.get(session.device) === session) this._current.delete(session.device);
    }

    _epoch(device) {
        return this._epochs.get(device) || 0;
    }

    _info(canvas, info) {
        if (info) this.canvases.set(canvas, info);
        else this.canvases.delete(canvas);
        this.onInfo?.(canvas, info);
    }

    _dispatch(type, msg, from) {
        if (type === 'canvas-binary') {
            this.sessions.get(from)?._receive(type, msg, from);
            return;
        }
        const canvas = msg && msg.canvas;
        if (typeof canvas !== 'string') return;
        if (type === 'canvas-info') {
            if (from !== canvas) return;            // only its owner describes a canvas
            this._info(canvas, msg.exists ? { access: msg.access, name: msg.name || '' } : null);
        }
        const s = this.sessions.get(canvas);
        if (s) s._receive(type, msg, from);
        else if (type === 'sub' && canvas === this.room.pid) this.room.send(from, { type: 'canvas-closed', canvas, reason: 'ended' });
    }
}

// ── a canvas ─────────────────────────────────────────────────────────────────

export class CanvasSession {
    /**
     * @param {object} o
     * @param {string} o.owner      the owner's pid (the canvas id)
     * @param {object} o.room       {pid, send(pid, msg), sendBinary(pid, buffer), broadcast(msg), on(type, fn), links?}
     * @param {object} o.device
     * @param {'rw'|'ro'|'private'} [o.access]  owner: the starting level; viewer: as last announced
     * @param {string} [o.name]
     * @param {Blob} [o.project]    owner: the canvas's document; default: the device's open document now
     * @param {CanvasRouter} [o.router]  default: the room's
     * @param {number} [o.autosaveMs]  owner: the least time between autosaves
     * @param {boolean} [o.keepsUndo]  a recording made alone: what it records stays in the painting's undo after it
     */
    constructor({ owner, room, device, access = 'ro', name = '', project = null, router = null, autosaveMs = AUTOSAVE_MIN_MS,
                  keepsUndo = false }) {
        this.owner = owner;
        this.room = room;
        this.device = device;
        this.name = name;
        this.router = router || CanvasRouter.for(room);
        this.onReady = null;
        this.onAccess = null;           // fn(level)
        this.onClosed = null;           // fn('private' | 'owner-left' | 'ended'): a viewer's canvas went away
        this.onViewer = null;           // owner: fn(pid, here): pid subscribed (true) or stopped viewing (false)
        this.onUndoState = null;
        this.onLocalSample = null;
        this.onLocalStrokeEnd = null;

        this.seq = 0;
        this.sync = null;               // while attached to the device
        this.layerActions = null;
        this._keepsUndo = keepsUndo;
        this._historyCall = null;       // the history record the layer panel made last: [method, args]
        this._access = LEVELS.has(access) ? access : 'ro';
        this._shown = false;
        this._attached = false;
        this._closed = false;
        this._showing = null;
        this._hiding = null;
        // the next op number while no SyncPeer exists. Starting from the clock keeps the ids of a
        // reloaded tab (same pid) apart from its earlier ones, so the owner can keep every numbered id.
        this._counter = Date.now();
        this._undone = [];              // my undone operations, most recent last (redo pops)
        this._idle = [];                // resolvers waiting for the local stroke to end
        this._inflight = new Set();     // internal async work (encodes, snapshot sends and loads), not show/hide
        // owner
        this._viewers = new Set();
        this._outbox = new Map();       // viewer → messages held while its snapshot is being sent
        this._wanted = new Set();       // viewers waiting for a snapshot
        this._applied = new Set();      // viewers' numbered op ids
        this._hashes = new Map();
        this._recording = null;         // {t0, onOp}
        this._recToken = null;
        this._sinceSave = 0;
        this._saveWanted = false;
        this._autosaveMs = autosaveMs;
        this._saving = null;            // the save under way (saves run one at a time, in order)
        this._savedAt = -Infinity;      // when the last autosave started
        this._saveTimer = 0;            // an autosave waiting for its interval
        this._blob = null;              // away: Promise<Blob>, the canonical document at the hide
        this._tail = null;              // away: ops numbered since the blob
        this._docEpoch = -1;            // the device's show count when it still holds this canvas unattached
        // viewer
        this._state = 'off';            // 'syncing' (subscribed, snapshot not loaded) | 'live'
        this._snap = null;
        this._inbox = null;
        this._showWaiter = null;

        this.router._add(this);
        if (this.isOwner) {
            this._tail = [];
            if (project) {
                this._blob = Promise.resolve(project);
            } else {
                this._blob = this._track(encodeProject(this._capture('shared'), null, { owned: true }));
                if (!this.router.shownOn(device)) this._docEpoch = this.router._epoch(device);
            }
            this._sendInfo();
        } else {
            const info = this.router.canvases.get(owner);
            if (info && LEVELS.has(info.access)) this._access = info.access;
        }
    }

    // ── public ───────────────────────────────────────────────────────────────

    /** Owner away with operations numbered since the last save: show() before ending to save them. */
    get unsaved() {
        return this.isOwner && !this._shown && !!this._tail && this._tail.length > 0;
    }

    get isOwner() { return this.owner === this.room.pid; }
    get access() { return this._access; }
    get shown() { return this._shown; }
    /** Owner: shown. Viewer: shown and the snapshot is loaded. */
    get ready() { return this._shown && (this.isOwner || this._state === 'live'); }
    /** The UI blocks painting (forces Point on) while true. */
    get readOnly() { return !this.isOwner && this._access !== 'rw'; }
    get viewers() { return new Set(this._viewers); }

    setAccess(level) {
        if (!this.isOwner) throw new Error('Only the owner sets the access');
        if (!LEVELS.has(level)) throw new Error('Unknown access level: ' + level);
        if (level === this._access || this._closed) return;
        this._number({ kind: 'access', id: this._nextId(), level });
        this._access = level;
        if (level === 'private') {
            const closed = { type: 'canvas-closed', canvas: this.owner, reason: 'private' };
            const gone = new Set([...this._viewers, ...this._wanted]);
            for (const pid of gone) this.room.send(pid, closed);
            this._viewers.clear();
            this._outbox.clear();
            this._wanted.clear();
            for (const pid of gone) this.onViewer?.(pid, false);
        }
        this._sendInfo();
        this.onAccess?.(level);
    }

    /**
     * Attaches to the device (hiding the session shown there first). Owner: loads blob + tail. Viewer: subscribes
     * and resolves when the snapshot is loaded. Resolves false when the canvas closed instead.
     */
    show() {
        if (this._closed) return Promise.resolve(false);
        if (this._shown && !this._hiding) return this.isOwner || this._state === 'live' ? Promise.resolve(true) : this._waitReady();
        if (this._showing) return this._showing;
        const p = this._showing = (async () => {
            try {
                if (this._hiding) await this._hiding;
                return await this._show();
            } finally {
                this._showing = null;
            }
        })();
        return p;
    }

    /** Waits for the local stroke, then detaches. Owner: keeps blob + tail. Viewer: unsubscribes. */
    hide() {
        if (this._hiding) return this._hiding;
        const p = this._hiding = (async () => {
            try {
                if (this._showing) await this._showing;
                await this._hide();
            } finally {
                this._hiding = null;
            }
        })();
        return p;
    }

    get canUndo() { return this._canEdit() && !!this._undoTarget(); }

    get canRedo() {
        const id = this._undone[this._undone.length - 1];
        return this._canEdit() && !!id && this.sync.canRedo(id);
    }

    undo() {
        if (!this._canEdit()) return;
        const target = this._undoTarget();
        if (!target) return;
        this._undone.push(target);
        this._submit({ kind: 'undo', id: this._nextId(), target });
    }

    redo() {
        if (!this.canRedo) return;
        this._submit({ kind: 'redo', id: this._nextId(), target: this._undone.pop() });
    }

    /**
     * Owner, shown or away: numbers a 'mark' and hands it, then every later numbered op on this canvas (with
     * its seq, as applied here: onOp encodes it at once), to onOp(op, ms since the start). Away with a non-empty tail, the tail ops come first
     * (at 0), so that a player applying them in order starts on the right frame. Resolves with the project at
     * the mark (shown: the canonical document, after a stroke in progress; away: blob). `hash`: keep the
     * picture's hash at the mark too (recordingStartHash), to tell whether it is where a recording ended.
     */
    startRecording(onOp, { hash = false } = {}) {
        if (!this.isOwner) throw new Error('Only the canvas owner records');
        const token = this._recToken = {};
        this._recording = null;
        const begin = () => {
            if (this._recToken !== token || this._closed) return null;
            const tail = this._shown ? [] : this._tail.slice();
            const mark = { kind: 'mark', id: this._nextId() };
            this._number(mark);
            const project = this._shown ? encodeProject(this._capture('recording'), null, { owned: true }) : this._blob;
            const startHash = (hash && this._shown && this.sync.clean) ? pictureHash(this.device) : null;
            this._recording = { t0: now(), onOp, startHash };
            for (const op of tail) onOp(op, 0);
            onOp(mark, 0);
            return project;
        };
        return this._idleNow() ? Promise.resolve(begin()) : this._whenIdle().then(begin);
    }

    /** When the recording started (performance.now()), null before its mark is numbered. */
    get recordingT0() {
        return this._recording ? this._recording.t0 : null;
    }

    /** The picture's hash at the recording's start (pictureHash), when startRecording was asked for it; else null. */
    get recordingStartHash() {
        return this._recording ? this._recording.startHash : null;
    }

    /** The picture's hash now (pictureHash), as a replay of the recording ends on it; null when it would not. */
    recordingHash() {
        return (this._recording && this._shown && this.sync.clean) ? pictureHash(this.device) : null;
    }

    stopRecording() {
        this._recording = null;
        this._recToken = null;
    }

    /**
     * Viewer, shown: subscribes again (the link to the owner was made again) and loads a new snapshot.
     * Strokes not yet numbered stay and are sent after it, unless the snapshot already has them.
     */
    resubscribe() {
        if (this.isOwner || !this._shown || this._closed) return;
        this._state = 'syncing';
        this._snap = null;
        this._inbox = [];
        this._updateUndo();
        this.room.send(this.owner, { type: 'sub', canvas: this.owner });
    }

    /** Leaves the canvas for good. Owner: the canvas ends (viewers get canvas-closed 'ended'). */
    destroy() {
        if (this._closed) return;
        clearTimeout(this._saveTimer);
        this._saveTimer = 0;
        if (this.isOwner) {
            if (this._attached) {                   // its last strokes; the gallery waits for this save (finalSaving)
                const saved = this._save();
                finalSaves.add(saved);
                saved.then(() => finalSaves.delete(saved));
            }
            const closed = { type: 'canvas-closed', canvas: this.owner, reason: 'ended' };
            for (const pid of new Set([...this._viewers, ...this._wanted])) this.room.send(pid, closed);
            this._viewers.clear();
            this._outbox.clear();
            this._wanted.clear();
            this._recording = null;
            this._closed = true;
            this._sendInfo();
        } else {
            if (this._shown) this.room.send(this.owner, { type: 'unsub', canvas: this.owner });
            this._closed = true;
        }
        this._detach();
        this._shown = false;
        this._state = 'off';
        this._snap = null;
        this._inbox = null;
        this._resolveShow(false);
        this.router._remove(this);
    }

    // ── showing and hiding ───────────────────────────────────────────────────

    async _show() {
        if (this._closed) return false;
        if (this._shown) return this.isOwner || this._waitReady();
        const r = this.router, prev = r._current.get(this.device);
        if (prev && prev !== this) await prev.hide();
        if (this._closed) return false;
        const epoch = r._epoch(this.device);
        r._current.set(this.device, this);
        r._epochs.set(this.device, epoch + 1);
        return this.isOwner ? this._showOwner(this._docEpoch === epoch) : this._showViewer();
    }

    async _showOwner(inPlace) {
        this._docEpoch = -1;
        if (!inPlace) {
            const blob = await this._blob;
            if (this._closed) return false;
            await this.device.loadStorageData(blob);
            if (this._closed) return false;
        }
        this._attach();
        const tail = this._tail;
        this._tail = null;
        this._blob = null;
        this._shown = true;
        this._hashes.clear();
        for (const op of tail) this.sync.applyNumbered(op);
        this._updateUndo();
        this._maybeSnapshot();
        this.onReady?.();
        return true;
    }

    _showViewer() {
        this._attach();
        this._shown = true;
        this._state = 'syncing';
        this._snap = null;
        this._inbox = [];
        this.seq = 0;
        const ready = this._waitReady();
        this.room.send(this.owner, { type: 'sub', canvas: this.owner });
        return ready;
    }

    async _hide() {
        if (!this._shown) return;
        await this._whenIdle();
        if (this.isOwner) {
            if (this._attached) await this._save();
            await this._whenIdle();
            if (this._shown) this._goAway();
        } else if (this._shown) {
            this.room.send(this.owner, { type: 'unsub', canvas: this.owner });
            this._detach();
            this._shown = false;
            this._state = 'off';
            this._snap = null;
            this._inbox = null;
            this._resolveShow(false);
        }
        if (this.router._current.get(this.device) === this) this.router._current.delete(this.device);
    }

    // Owner, clean: a mark (every log restarts, so undo stays consistent after show()), then the canonical
    // document becomes the blob and later ops go to the tail.
    _goAway() {
        this._number({ kind: 'mark', id: this._nextId() });
        const project = this._capture('shared');
        this._detach();
        this._shown = false;
        this._tail = [];
        this._blob = this._track(encodeProject(project, null));
        this._hashes.clear();
    }

    _waitReady() {
        return new Promise(resolve => {
            const prev = this._showWaiter;
            this._showWaiter = (ok) => { prev?.(ok); resolve(ok); };
        });
    }

    _resolveShow(ok) {
        const w = this._showWaiter;
        this._showWaiter = null;
        w?.(ok);
    }

    // ── the device ───────────────────────────────────────────────────────────

    _attach() {
        const d = this.device, me = this.room.pid;
        this.layerActions = new LayerActions(d, d.layerPanel, me);
        this.sync = new SyncPeer(d, {
            apply: (op, first) => this._applyLayer(op, first),
            revert: (e) => this.layerActions.revert(e),
        }, me);
        this.sync.opCounter = this._counter;
        this.sync.onDropped = () => toast('A stroke of yours was not kept: its layer was deleted or locked.');
        this._undone = [];
        this._attached = true;
        this._installSink();
        this._installLayerIntents();
        this._installHistory();
    }

    _detach() {
        if (!this._attached) return;
        this._attached = false;
        const d = this.device, lp = d.layerPanel;
        this._counter = this.sync.opCounter;
        if (d.strokeSink === this._sink) d.strokeSink = null;
        this.sync.detach();
        for (const k of Object.keys(this._wrapped)) delete lp[k];
        lp.history = this._lpHistory;
        const h = typeof app !== 'undefined' && app.history;
        if (h && h.prev === this._prev) {
            delete h.prev;
            delete h.next;
            if (this._keepsUndo) this._adoptUndo(h);
            else h.reset?.(d.canvasWidth, d.canvasHeight);
        }
        this.sync = null;
        this.layerActions = null;
        this._undone = [];
        const idle = this._idle;
        this._idle = [];
        for (const r of idle) r();
    }

    // A layer op, with the history record the layer panel makes for it (for an added layer, which it records
    // only when asked: its index), kept for _adoptUndo.
    _applyLayer(op, first) {
        this._historyCall = null;
        const effect = this.layerActions.apply(op, first);
        if (effect) {
            effect.history = this._historyCall
                || (effect.action === 'add' ? ['addLayerNew', [this.device.layers.indexOf(effect.layer)]] : null);
        }
        return effect;
    }

    // What was recorded stays in the painting's undo: the log's operations, oldest first, as the history's own
    // records. They chain back from the canvas as it is, so the history from before follows on only when the
    // log holds every operation since the attach; a stroke not yet in the log leaves no undo to chain.
    _adoptUndo(h) {
        const d = this.device, sync = this.sync;
        if (!sync.whole || !sync.clean) h.reset(d.canvasWidth, d.canvasHeight);
        if (sync.clean) {
            for (const e of sync.log) {
                if (e.undone || !e.effect) continue;
                if (e.op.kind === 'stroke' && !e.op.cancelled) {
                    const records = new Map();
                    for (const { layer, entry: { px, tx, ty, tw, th } } of e.effect) {
                        if (!records.has(layer)) records.set(layer, { layer, tiles: [] });
                        records.get(layer).tiles.push({ x: tx * 32, y: ty * 32, w: tw, h: th, pixels: px });     // journal tiles: 32 px
                    }
                    for (const r of records.values()) h.addLayerDraw(r);
                } else if (e.op.kind === 'layer' && e.effect.history) {
                    const [method, args] = e.effect.history;
                    h[method](...args);
                }
            }
        }
        app.historyPrev?.enable(h.index > 0);
        app.historyNext?.enable(h.index < h.changes.length);
    }

    _installSink() {
        const session = this, sync = this.sync;
        let cur = null;
        this._sink = this.device.strokeSink = {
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
        const idle = this._idle;
        this._idle = [];
        for (const r of idle) r();
    }

    _idleNow() {
        return !this.sync || !this.sync.local;
    }

    _whenIdle() {
        return this._idleNow() ? Promise.resolve() : new Promise(r => this._idle.push(r));
    }

    _installLayerIntents() {
        const lp = this.device.layerPanel, P = Object.getPrototypeOf(lp);
        const id = (i) => lp.layers[i] && lp.layers[i].ID;
        const newId = () => (Math.random() * 0x100000000) >>> 0;
        const intent = (fields) => {
            if (this.readOnly) { toast('This canvas is read-only.'); return; }
            if (!this.ready) { toast('Layer changes wait until the canvas is loaded.'); return; }
            this._submit({ kind: 'layer', id: this._nextId(), ...fields });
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
        lp.history = new Proxy({}, { get: (_, method) => (...args) => { this._historyCall = [method, args]; } });
    }

    _installHistory() {
        const h = typeof app !== 'undefined' && app.history;
        if (!h) return;
        h.prev = this._prev = () => this.undo();
        h.next = () => this.redo();
        this._updateUndo();
    }

    _updateUndo() {
        if (!this._attached) return;
        if (typeof app !== 'undefined') {
            app.historyPrev?.enable(this.canUndo);
            app.historyNext?.enable(this.canRedo);
        }
        this.onUndoState?.();
    }

    _canEdit() {
        return this._attached && this.ready && !this.readOnly;
    }

    _undoTarget() {
        const sync = this.sync, skip = new Set(this._undone);
        for (let i = sync.pending.length - 1; i >= 0; i--) {
            const id = sync.pending[i].id;
            if (!skip.has(id)) return id;
        }
        for (let i = sync.log.length - 1; i >= sync._reach(); i--) {
            const e = sync.log[i];
            if (!e.undone && e.op.kind !== 'access' && !skip.has(e.op.id) && authorOf(e.op.id) === sync.authorId) return e.op.id;
        }
        return null;
    }

    _nextId() {
        return this.sync ? this.sync.nextId() : `${this.room.pid}:${this._counter++}`;
    }

    _submit(op) {
        if (op.kind === 'stroke' || op.kind === 'layer') this._undone = [];
        if (this.isOwner) {
            this._number(op);
        } else if (this._access !== 'rw') {
            this.sync.reject(op.id);
            toast(READ_ONLY_TOAST);
        } else if (this._state === 'live') {
            this.room.send(this.owner, { type: 'op-send', canvas: this.owner, op: wire(op) });
        }
        // a viewer's stroke made before its snapshot is loaded stays pending and is sent after the load
        this._updateUndo();
    }

    _capture(name) {
        const d = this.device;
        const layers = d.layers.map(l => ({ opacity: l.canonicalOpacity, blendMode: l.blendMode, visible: l.visible,
                                            locked: l.locked, colorBuffer: l.colorBuffer.slice(), ID: l.ID }));
        return { name, width: d.canvasWidth, height: d.canvasHeight, bgColor: d.bgColor, paper: { ...d.doc.paper }, layers };
    }

    _track(p) {
        this._inflight.add(p);
        const done = () => this._inflight.delete(p);
        p.then(done, done);
        return p;
    }

    // ── owner ────────────────────────────────────────────────────────────────

    _number(op) {
        op.seq = ++this.seq;
        if (authorOf(op.id) !== this.owner) this._applied.add(op.id);
        if (this._shown) this.sync.applyNumbered(op);
        else this._tail.push(op);
        if (op.kind === 'mark') this._undone = [];
        if (this._viewers.size) {
            const msg = { type: 'op', canvas: this.owner, op: wire(op) };
            for (const pid of this._viewers) {
                const box = this._outbox.get(pid);
                if (box) box.push(msg);
                else this.room.send(pid, msg);
            }
        }
        if (this._recording) this._recording.onOp(op, now() - this._recording.t0);
        if (this._shown) {
            // only viewers' reports are checked against these: alone (or recording alone), nothing is hashed
            if (op.seq % HASH_EVERY === 0 && this.sync.clean && this._viewers.size) this._recordHash(op.seq);
            if (++this._sinceSave >= AUTOSAVE_EVERY) { this._saveWanted = true; this._maybeSave(); }
            this._updateUndo();
        }
    }

    _recordHash(seq) {
        this._hashes.set(seq, this._hash());
        for (const k of this._hashes.keys()) if (k < seq - 8 * HASH_EVERY) this._hashes.delete(k);
    }

    _hash() {
        return deviceHash(this.device);
    }

    /** An autosave once one is wanted: never while one runs, never sooner than the interval after the last. */
    _maybeSave() {
        if (!this.isOwner || this._closed || !this._shown || !this._saveWanted || !this.sync.clean) return;
        const wait = this._savedAt + this._autosaveMs - Date.now();
        if (this._saving || wait > 0) {
            if (!this._saveTimer) {
                this._saveTimer = setTimeout(() => { this._saveTimer = 0; this._maybeSave(); }, Math.max(wait, 50));
            }
            return;
        }
        this._saveWanted = false;
        this._sinceSave = 0;
        this._savedAt = Date.now();
        this._save();
    }

    /** Saves the painting to the gallery now (after any save under way). Never rejects. */
    saveNow() {
        return this._save();
    }

    /** Saves to the gallery after any save under way: two saves never overlap, so an older one never lands last. */
    _save() {
        const g = typeof app !== 'undefined' && app.gallery;
        if (!this.isOwner || !this._attached || !g || !g.saveSession) return Promise.resolve();
        const run = () => g.saveSession(this.device, (g.current && g.current.name) || this.name || 'Painted together')
            .catch(e => toast('Could not save the painting: ' + describeError(e), { kind: 'error' }));
        const p = (this._saving || Promise.resolve()).then(run);
        this._saving = p;
        p.then(() => { if (this._saving === p) this._saving = null; });
        return p;
    }

    _sendInfo(to) {
        const msg = { type: 'canvas-info', canvas: this.owner, exists: !this._closed, access: this._access, name: this.name };
        if (to) {
            if (!this._closed) this.room.send(to, msg);
            return;
        }
        this.room.broadcast(msg);
        this.router._info(this.owner, this._closed ? null : { access: this._access, name: this.name });
    }

    // One mark for every viewer waiting, then the document at it: the canonical one when shown (and clean),
    // the blob and the tail when away.
    _maybeSnapshot() {
        if (!this.isOwner || !this._wanted.size || this._closed) return;
        if (this._shown && !this.sync.clean) return;
        const pids = [...this._wanted];
        this._wanted.clear();
        this._number({ kind: 'mark', id: this._nextId() });
        const head = { seq: this.seq, tail: this._shown ? [] : this._tail.map(wire) };
        const blob = this._shown ? this._track(encodeProject(this._capture('shared'), null, { owned: true })) : this._blob;
        for (const pid of pids) {
            const box = [];
            this._viewers.add(pid);
            this._outbox.set(pid, box);
            const applied = [...this._applied].filter(id => authorOf(id) === pid);
            this._track(this._sendSnapshot(pid, box, { ...head, applied }, blob));
        }
    }

    async _sendSnapshot(pid, box, head, blob) {
        const live = () => !this._closed && this._outbox.get(pid) === box;
        const bytes = new Uint8Array(await (await blob).arrayBuffer());
        if (!live()) return;
        const canvas = this.owner;
        this.room.send(pid, { type: 'snapshot', canvas, seq: head.seq, size: bytes.length, applied: head.applied,
                              tail: head.tail, access: this._access });
        for (let at = 0; at < bytes.length; at += SNAP_CHUNK) {
            while (this._buffered(pid) > HIGH_WATER) {
                await new Promise(r => setTimeout(r, 20));
                if (!live()) return;
            }
            this.room.sendBinary(pid, bytes.slice(at, at + SNAP_CHUNK).buffer);
        }
        this._outbox.delete(pid);
        this.room.send(pid, { type: 'snapshot-end', canvas });
        for (const m of box) this.room.send(pid, m);
    }

    _buffered(pid) {
        const link = this.room.links && this.room.links.get(pid);
        return (link && link.dc && link.dc.bufferedAmount) || 0;
    }

    _forget(pid) {
        const viewing = this._viewers.delete(pid), waiting = this._wanted.delete(pid);
        this._outbox.delete(pid);
        if (viewing || waiting) this.onViewer?.(pid, false);
    }

    _ownerReceive(type, msg, from) {
        const canvas = this.owner;
        switch (type) {
        case 'sub':
            if (this._access === 'private') { this.room.send(from, { type: 'canvas-closed', canvas, reason: 'private' }); return; }
            this._forget(from);
            this._wanted.add(from);
            this._maybeSnapshot();
            this.onViewer?.(from, true);
            return;
        case 'unsub':
            this._forget(from);
            return;
        case 'op-send': {
            const raw = msg.op;
            if (!raw || typeof raw.id !== 'string' || authorOf(raw.id) !== from || !VIEWER_KINDS.has(raw.kind)) return;
            if (this._applied.has(raw.id)) return;
            if (this._access !== 'rw' || !this._viewers.has(from)) {
                this.room.send(from, { type: 'reject', canvas, id: raw.id });
                return;
            }
            this._number(unwire(raw));
            return;
        }
        case 'hash':
            if (this._shown && this._viewers.has(from) && this._hashes.has(msg.seq) && this._hashes.get(msg.seq) !== msg.h) {
                console.warn('collab: document hash mismatch at', msg.seq, 'for', from, '— resending the snapshot');
                this._wanted.add(from);
                this._maybeSnapshot();
            }
            return;
        }
    }

    // ── viewer ───────────────────────────────────────────────────────────────

    _viewerReceive(type, msg) {
        switch (type) {
        case 'op':
            if (!this._shown) return;
            if (this._inbox) { this._inbox.push(msg); return; }
            this._applyOp(unwire(msg.op));
            return;
        case 'snapshot':
            if (!this._shown) return;
            this._snap = { seq: msg.seq, applied: msg.applied || [], tail: msg.tail || [], access: msg.access, chunks: [], done: false };
            this._inbox = this._inbox || [];    // ops after it wait for the load (which waits for a stroke in progress)
            return;
        case 'canvas-binary':
            if (this._snap && !this._snap.done) this._snap.chunks.push(msg.buffer);
            return;
        case 'snapshot-end':
            if (this._snap) { this._snap.done = true; this._loadSnapshot(); }
            return;
        case 'reject':
            if (!this._attached) return;
            this.sync.reject(msg.id);
            this._undone = [];
            toast(READ_ONLY_TOAST);
            this._updateUndo();
            return;
        case 'canvas-closed':
            this._close(CLOSE_REASONS.has(msg.reason) ? msg.reason : 'ended');
            return;
        case 'canvas-info':
            if (!msg.exists) { this._close('ended'); return; }
            this.name = msg.name || '';
            this._setAccess(msg.access);
            return;
        }
    }

    _applyOp(op) {
        if (op.seq <= this.seq) return;     // already in the snapshot just loaded
        this.seq = op.seq;
        this.sync.applyNumbered(op);
        if (op.kind === 'mark') this._undone = [];
        if (op.kind === 'access') this._setAccess(op.level);
        if (op.seq % HASH_EVERY === 0 && this.sync.clean) {
            this.room.send(this.owner, { type: 'hash', canvas: this.owner, seq: op.seq, h: this._hash() });
        }
        this._updateUndo();
    }

    _setAccess(level) {
        if (!LEVELS.has(level) || level === this._access) return;
        this._access = level;
        this.onAccess?.(level);
        this._updateUndo();
    }

    async _loadSnapshot() {
        if (!this.sync || this.sync.local) return;      // after the stroke being drawn (_localDone)
        const snap = this._snap;
        this._snap = null;
        await this._track(this.device.loadStorageData(new Blob(snap.chunks)));
        if (!this._shown || !this.sync) return;         // left or closed meanwhile
        const sync = this.sync;
        sync.reset();
        this._undone = [];
        const applied = new Set(snap.applied);
        const keep = sync.pending.filter(p => !applied.has(p.id));
        sync.pending = [];
        this.seq = snap.seq;
        for (const raw of snap.tail) {
            const op = unwire(raw);
            sync.applyNumbered(op);
            if (op.kind === 'access') this._setAccess(op.level);
        }
        if (snap.access) this._setAccess(snap.access);
        sync.pending = keep;
        const resend = sync.replayPending();
        this._state = 'live';
        for (const op of resend) {
            if (this._access === 'rw') this.room.send(this.owner, { type: 'op-send', canvas: this.owner, op: wire(op) });
            else sync.reject(op.id);
        }
        const inbox = this._inbox || [];
        this._inbox = null;
        for (const m of inbox) this._applyOp(unwire(m.op));
        this._updateUndo();
        this._resolveShow(true);
        this.onReady?.();
    }

    _close(reason) {
        const wasShown = this._shown;
        this._detach();
        this._shown = false;
        this._state = 'off';
        this._snap = null;
        this._inbox = null;
        if (this.router._current.get(this.device) === this) this.router._current.delete(this.device);
        this._resolveShow(false);
        if (wasShown) this.onClosed?.(reason);
    }

    _peerLeft(pid, reason) {
        if (this.isOwner) { this._forget(pid); return; }
        if (pid === this.owner) this._close(reason === 'ended' ? 'ended' : 'owner-left');
    }

    // ── receiving ────────────────────────────────────────────────────────────

    _receive(type, msg, from) {
        if (this._closed) return;
        if (this.isOwner) this._ownerReceive(type, msg, from);
        else if (from === this.owner) this._viewerReceive(type, msg);
    }
}

const finalSaves = new Set();

/**
 * The saves closing owners' canvases started (the painting after a session or a recording alone ends), or
 * null when none runs: until they settle, the painting only looks unsaved. They never reject.
 */
export function finalSaving() {
    return finalSaves.size ? Promise.all(finalSaves).then(() => {}) : null;
}

/** The hash of the document on `device`: what the owner checks viewers against, and a replay's end. */
export function deviceHash(device) {
    const layers = device.layers;
    return documentHash(layers.map(l => ({ ...l, opacity: l.canonicalOpacity })), layers.map(l => l.colorBuffer));
}

/**
 * The hash of the picture on `device`: its layers' pixels and properties, not their ids. A recording ends
 * with it: replaying the recorded input paints the same picture, though a new layer gets a new id.
 */
export function pictureHash(device) {
    const layers = device.layers;
    return documentHash(layers.map(l => ({ ...l, ID: 0, opacity: l.canonicalOpacity })), layers.map(l => l.colorBuffer));
}

// ── wire format ──────────────────────────────────────────────────────────────

export function wire(op) {
    const out = { ...op };
    delete out.carried;                     // the receiver's own carry decides (sync.js)
    if (op.tiles) out.tiles = [...op.tiles];
    if (op.state && op.state.brushFootprint instanceof Float32Array) {
        out.state = { ...op.state, brushFootprint: toBase64(op.state.brushFootprint) };
    }
    return out;
}

export function unwire(raw) {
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
