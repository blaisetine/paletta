// Playback of a recording (recordingFile.js).
//
// ReplayEngine (no DOM): loads the initial project, then applies the numbered operations in order with
// the session's own code (SyncPeer and LayerActions, no local strokes). Seeking back starts again from the
// last snapshot before the time (snapshots.js; the pre-roll takes them: preroll.js), or the initial project,
// and applies every operation up to the time; seeking forward applies the ones between.
//
// RecordingPlayer: the painting screen in player mode (painting and the gallery off) with a bar: play/pause,
// a time slider, elapsed / total, the painter's view or the whole canvas, Make a painting from here, Export
// video (with or without the painter's toolbar and panels, with or without the pauses), Close. The audio element
// is the clock while it plays; otherwise the wall clock. A video is made on a clock of its own, frame by frame
// (videoEncode.js), or, where the browser encodes no video, recorded in real time.
//
// A recording with events (eventCapture.js) teaches the process: the view follows the painter's zoom,
// rotation and panning (fitted to this window), and the toolbar (inert) shows the tool picked, the panels
// opened and each tap, with a caption naming what changed (the colour, a size, the layer…).

import { SyncPeer } from '../collab/sync.js';
import { LayerActions } from '../collab/layerActions.js';
import { unwire } from '../collab/canvas.js';
import { readRecording } from './recordingFile.js';
import { restoreSnapshots } from './snapshots.js';
import * as utils from '../utils.js';
import { toast, describeError } from '../ui/toast.js';
import { track } from '../analytics.js';
import { Presets, hasPresets, findPreset, KIND_NAMES } from '../tools/presets.js';
import { DomPainter } from './domPaint.js';
import { planEncoding, VideoEncoding, VoiceTimeline } from './videoEncode.js';

export const PLAYER_AUTHOR = 'p';      // no recorded operation is the player's own
const NO_HISTORY = new Proxy({}, { get: () => () => {} });
const VIDEO_FPS = 30;
// recorded in real time (no video encoder): MP4 (H.264 + AAC) first, as it plays everywhere (phones' photo apps,
// messaging, slides); WebM where MP4 can't be recorded
const VIDEO_TYPES = ['video/mp4;codecs=avc1,mp4a.40.2', 'video/mp4', 'video/webm;codecs=vp9,opus', 'video/webm;codecs=vp8,opus', 'video/webm'];
const INERT_IDS = ['toolbar', 'startButton', 'collab-session-bar'];
const CAPTION_MS = 2500;            // a caption stays this long after what it names
const TAP_MS = 450;                 // a tapped button glows this long, a touch on a panel fades in this long
const VIDEO_MAX_SIDE = 1920;
const LAYER_THUMBS_EVERY = 6;       // video frames: the layer panel's thumbnails follow the painting at 5 per second
const REPAINT_EVERY = 2;            // video frames: a drag on a panel or a tap's glow is painted at 15 per second
const TOOL_NAMES = ['Brush', 'Pencil', 'Eraser', 'Eyedropper', 'Hand', 'Palette knife'];
const BUTTON_NAMES = {
    gallery: 'Gallery', colorPicker: 'Colours', brushTool: 'Brush', pencilTool: 'Pencil',
    eraserTool: 'Eraser', paletteKnifeTool: 'Palette knife', eyeDropperTool: 'Eyedropper', handTool: 'Hand',
    cleanBrush: 'Clean the brush', layers: 'Layers', reference: 'Reference', imageTool: 'Image', historyPrev: 'Undo',
    historyNext: 'Redo', settings: 'Settings', collab: 'Paint together', record: 'Record', info: 'Info',
    toolPopover: 'Size and opacity',
};

const PRESET_ACTIONS = new Set(['preset', 'presetReset', 'presetsReset']);
const SKIP_HOLD = 1000;              // a video skipping pauses: it shows this long after a change, then the next one
const SKIP_HOLD_UI = 1500;           // after a tap or a value in a panel, with its caption (to read it)
const SNAPSHOT_SKIP = 32;           // a snapshot ahead is restored rather than replaying more operations than this
const now = () => (globalThis.performance ? performance.now() : Date.now());

export class ReplayEngine {
    /**
     * A recording's segments (its sittings) play back to back, each from its own start project: that
     * is where a seek into it starts, and where playing on from the segment before goes.
     * @param {object} device
     * @param {{header: object, project: Blob, ops: {t: number, op: object}[]} |
     *         {segments: {header: object, project: Blob, ops: {t: number, op: object}[]}[], continues?: boolean[]}} recording
     *        from readRecording, or the segments from it in order (continues[k]: segment k starts on the picture
     *        segment k - 1 ended on)
     * @param {{layers?: {apply(op, first): any, revert(effect): void}}} [options]
     *        layer actions (default: LayerActions over device.layerPanel)
     */
    constructor(device, recording, { layers } = {}) {
        this.device = device;
        const list = recording.segments || [recording];
        const continues = recording.continues || [];
        let offset = 0;
        this.segments = list.map((r, k) => {
            const ops = r.ops.map(e => ({ t: e.t, op: unwire(e.op) }));
            const last = ops.length ? ops[ops.length - 1].t : 0;
            // the operation each undo and redo reaches back to (Infinity: none, or one before the segment, which
            // the undo log never holds)
            const at = new Map(ops.map((e, i) => [e.op.id, i]));
            const reach = ops.map(e => ((e.op.kind === 'undo' || e.op.kind === 'redo') && at.has(e.op.target)) ? at.get(e.op.target) : Infinity);
            const s = { project: r.project, ops, offset, duration: Math.max(r.header.duration || 0, last), continues: k > 0 && !!continues[k],
                        snapshots: /** @type {{index: number, t: number, blob: Blob, carry: any}[]} */ ([]), reach };
            offset += s.duration;
            return s;
        });
        this.header = list[0].header;
        this.duration = offset;
        this.layers = layers || new LayerActions(device, device.layerPanel, PLAYER_AUTHOR);
        this.sync = null;
        this.seg = 0;               // the segment on the canvas
        this.index = 0;             // its operations applied
        this.time = 0;
        this.base = 0;              // the operations applied when the undo log was empty (the start, or a snapshot's)
        this.loaded = false;
        this.pending = false;       // advance() stopped: advanceTo() goes on
        this.rewind = false;        // ... at an undo or redo reaching before `base` (else at the segment's end)
    }

    /** Where the segment on the canvas starts in the recording's time. */
    get offset() { return this.segments[this.seg].offset; }

    /** The segment playing at `t`: the last one starting at or before it (a segment starts where the one before ends). */
    segmentAt(t) {
        let k = 0;
        while (k + 1 < this.segments.length && this.segments[k + 1].offset <= t) k++;
        return k;
    }

    /** The start of segment `k`: its project, an empty undo log, none of its operations applied. */
    async load(k = 0) {
        await this.device.loadStorageData(this.segments[k].project);
        this._at(k, 0, this.segments[k].offset);
    }

    /** Segment `k` with `index` of its operations applied, at `time`, the undo log empty. */
    _at(k, index, time) {
        if (this.sync) {
            this.sync.reset();
        } else {
            this.sync = new SyncPeer(this.device, {
                apply: (op, first) => this.layers.apply(op, first),
                revert: (e) => this.layers.revert(e),
            }, PLAYER_AUTHOR);
        }
        this.seg = k;
        this.index = this.base = index;
        this.time = time;
        this.loaded = true;
        this.pending = this.rewind = false;
    }

    /**
     * Segment `k`'s next snapshot (the pre-roll's, in order: each holds what changed since the one before).
     * @param {number} k @param {{index: number, t: number, blob: Blob, carry: any}} snapshot  carry: the brush the
     *        strokes before left (sync.js), where the strokes after may start from
     */
    addSnapshot(k, { index, t, blob, carry }) {
        const s = this.segments[k], list = s && s.snapshots;
        if (!list || !(index > (list.length ? list[list.length - 1].index : 0)) || index > s.ops.length) return;
        list.push({ index, t, blob, carry });
    }

    /**
     * The last snapshot of segment `k` a replay to `count` operations may start from: none of the undos and
     * redos in between reaches back before it. @returns its position in the segment's snapshots, or -1
     */
    snapshotFor(k, count) {
        const s = this.segments[k], kfs = s.snapshots;
        let pos = kfs.length - 1, reach = Infinity;
        for (let q = count; q > 0 && reach > 0; q--) {               // operations q .. count - 1 lie in between
            while (pos >= 0 && kfs[pos].index > q) pos--;
            if (pos < 0) break;
            if (kfs[pos].index === q && reach >= q) return pos;
            reach = Math.min(reach, s.reach[q - 1]);
        }
        return -1;
    }

    /** The picture at segment `k`'s snapshot `pos`. */
    async restore(k, pos) {
        const s = this.segments[k], kf = s.snapshots[pos];
        await restoreSnapshots(this.device, s.project, s.snapshots.slice(0, pos + 1));
        this._at(k, kf.index, s.offset + kf.t);
        this.sync.carry = kf.carry;
    }

    /**
     * Applies the operations recorded at or before `t` not applied yet, in the segment on the canvas. It stops
     * (`pending`) at the segment's end, the next one to be loaded, and at an undo or redo of an operation
     * applied before the undo log's start (`rewind`): advanceTo goes on. @returns how many
     */
    advance(t) {
        const s = this.segments[this.seg], local = t - s.offset, start = this.index;
        this.rewind = false;
        while (this.index < s.ops.length && s.ops[this.index].t <= local) {
            if (s.reach[this.index] < this.base) {
                this.rewind = true;
                break;
            }
            this.sync.applyNumbered(s.ops[this.index++].op);
        }
        const end = s.offset + s.duration;
        const at = this.rewind ? s.offset + s.ops[this.index].t : t;
        this.pending = this.rewind || (this.seg + 1 < this.segments.length && t >= end);
        this.time = Math.max(this.time, Math.min(at, this.pending ? end : this.duration));
        return this.index - start;
    }

    /** advance(t), loading the segments on the way, and starting again earlier for an undo that needs it. */
    async advanceTo(t) {
        this.advance(t);
        while (this.pending) {
            if (this.rewind) await this.startFor(this.seg, this.index + 1);
            else await this.load(this.seg + 1);
            this.advance(t);
        }
    }

    /** The last start in segment `k` a replay to `count` operations may begin at: a snapshot, or the segment's. */
    async startFor(k, count) {
        const pos = this.snapshotFor(k, count);
        if (pos >= 0) await this.restore(k, pos);
        else await this.load(k);
    }

    /**
     * Moves to `t`: on from where it is when that is ahead in the same segment, else (or when a snapshot is
     * well ahead) from the segment's last usable snapshot, or its start.
     */
    async seek(t) {
        t = Math.max(0, Math.min(this.duration, Number(t) || 0));
        const k = this.segmentAt(t), s = this.segments[k], local = t - s.offset;
        let count = 0, hi = s.ops.length;                              // the operations at or before t
        while (count < hi) { const m = (count + hi) >> 1; if (s.ops[m].t <= local) count = m + 1; else hi = m; }
        const pos = this.snapshotFor(k, count);       // (to know whether one is well ahead)
        const forward = this.loaded && k === this.seg && t >= this.time && this.index <= count;
        if (!forward || (pos >= 0 && s.snapshots[pos].index > this.index + SNAPSHOT_SKIP)) await this.startFor(k, count);
        await this.advanceTo(t);
        this.time = t;
        this.present();
    }

    present() {
        const d = this.device;
        d.backBufferValid = false;
        d.present(0, 0, d.canvasWidth, d.canvasHeight);
    }

    detach() {
        if (this.sync) this.sync.detach();
    }
}

/**
 * The view and the toolbar at a time of a recording, from its events (no DOM). Moving forward applies the
 * events in between; moving back starts again from the recorded start state.
 */
export class EventTrack {
    /** @param {any[][]} events  [t, kind, …] in time order  @param {object|null} start  header.start */
    constructor(events, start) {
        this.events = (events || []).filter(e => e[1] === 'v' || e[1] === 'u' || e[1] === 'S');
        this.start = start || {};
        this.hasView = this.events.some(e => e[1] === 'v');
        this.hasUI = this.events.some(e => e[1] === 'u');
        this.reset();
    }

    /**
     * The track of a recording's segments back to back: each starts with an 'S' event [t, 'S', start, cut]
     * giving its start state (and whether the painting changed, unrecorded, before it).
     * @param {{header: {start?: object}, events: any[][]}[]} segments @param {number[]} offsets @param {boolean[]} [continues]
     */
    static of(segments, offsets, continues = []) {
        const events = [];
        segments.forEach((r, k) => {
            if (k) events.push([offsets[k], 'S', r.header.start || {}, !continues[k]]);
            for (const e of r.events || []) events.push([e[0] + offsets[k], ...e.slice(1)]);
        });
        return new EventTrack(events, segments[0].header.start);
    }

    reset() {
        this.i = 0;
        this.t = 0;
        this.view = null;           // the last 'v' event
        this.viewVersion = 0;
        this.open = new Set();
        this.lastUI = null;         // the last 'u' event (or a cut): the caption
        this.taps = [];             // [t, buttonId] crossed by the last advance
        this.presets = this.presets || new Presets();   // the brush and pencil presets, as the popover showed them
        this._panelState();
        this._startState(this.start);
    }

    _panelState() {
        this.pick = null;           // the colour panel's colour while a drag on it previews one: [h, s, v]
        this.popover = null;        // the tool the size and opacity panel shows
        this.popup = null;          // the layer panel's popup: ['blend' | 'opacity', layer index]
        this.slide = null;          // its opacity slider (percent)
        this.layerScroll = null;    // the layer list's scroll offset
        this.popoverScroll = null;  // the size panel's scroll offset
        this.touch = null;          // the last touch on a panel: {panel, x, y, down, t}
    }

    _startState(st) {
        this.tool = Number.isInteger(st.tool) ? st.tool : 0;
        this.color = Number.isInteger(st.color) ? st.color : null;
        this.sizes = Array.isArray(st.sizes) ? st.sizes.slice() : [];
        this.opacities = Array.isArray(st.opacities) ? st.opacities.slice() : [];
        this.mixing = st.mixing || 'paint';
        this.blending = typeof st.blending === 'number' ? st.blending : null;
        this.presets.load(st.presets);
        this.layer = Number.isInteger(st.layer) ? st.layer : -1;
        this.toolbar = st.toolbar !== false;
        this.scroll = typeof st.scroll === 'number' ? st.scroll : null;
    }

    advance(t) {
        if (t < this.t) this.reset();
        this.taps = [];
        const ev = this.events;
        while (this.i < ev.length && ev[this.i][0] <= t) this._apply(ev[this.i++]);
        this.t = t;
    }

    /** What the caption says at `t` (after advance(t)): {text, color} or null. */
    caption(t = this.t) {
        const e = this.lastUI;
        if (!e || t - e[0] > CAPTION_MS) return null;
        const [, , action, a, b] = e;
        const tool = (i) => TOOL_NAMES[i] || 'Tool';
        const preset = (i, id) => { const p = findPreset(i, id); return tool(i) + ': ' + (p ? p.name : id); };
        switch (action) {
        case 'tool':     return { text: tool(a) };
        case 'color':    return { text: 'Colour ' + utils.rgb2hex(a), color: utils.rgb2hex(a) };
        case 'size':     return { text: tool(a) + ' size ' + b };
        case 'opacity':  return { text: tool(a) + ' opacity ' + b + '%' };
        case 'mixing':   return { text: a === 'light' ? 'Mixing like light' : 'Mixing like paint' };
        case 'blending': return { text: 'Blending ' + a };
        case 'autoClean': return { text: a ? 'Auto clean on' : 'Auto clean off' };
        case 'pressureSize': return { text: tool(a) + ' pressure size ×' + (1 + b / 100) };
        case 'grain':    return { text: tool(a) + ' grain ' + (b ? b + '%' : 'off') };
        case 'edge':     return { text: tool(a) + ' edge ' + (b ? b + '% soft' : 'hard') };
        case 'preset':   return { text: preset(a, b) };
        case 'presetReset': return { text: preset(a, b) + ', reset' };
        case 'presetsReset': return { text: KIND_NAMES[0] + ' and ' + KIND_NAMES[1].toLowerCase() + ' reset' };
        case 'clean':    return { text: 'Clean the brush' };
        case 'layer':    return { text: 'Layer ' + (a + 1) };
        case 'popup':    return { text: 'Layer ' + (b + 1) + (a === 'blend' ? ' blend mode' : ' opacity') };
        case 'open':     return { text: BUTTON_NAMES[a] || a };
        case 'tap':      return BUTTON_NAMES[a] ? { text: BUTTON_NAMES[a] } : null;
        case 'toolbar':  return { text: a ? 'Toolbar shown' : 'Toolbar hidden' };
        case 'cut':      return { text: 'Later: the painting changed between the recordings' };
        default:         return null;
        }
    }

    _apply(e) {
        if (e[1] === 'v') {
            this.view = e;
            this.viewVersion++;
            return;
        }
        if (e[1] === 'S') {                 // a segment starts: its own start state
            this._startState(e[2] || {});
            this.open = new Set();
            this._panelState();
            if (e[3]) this.lastUI = [e[0], 'u', 'cut'];
            return;
        }
        const [t, , action, a, b] = e;
        // the values a preset sets come with its event, at its time: it stays the caption
        const last = this.lastUI, quiet = !!last && last[0] === t && PRESET_ACTIONS.has(last[2]);
        switch (action) {
        case 'tool':     this.tool = a; break;
        case 'color':
            this.color = a;
            if (this.pick && utils.hsv2rgb({ h: this.pick[0], s: this.pick[1], v: this.pick[2] }) !== a) this.pick = null;
            break;
        case 'pick':     this.pick = [a, b, e[5]]; return;
        case 'size':
            this.sizes[a] = b;
            if (hasPresets(a)) this.presets.setValue(a, 'size', b);
            if (quiet) return;
            break;
        case 'opacity':
            this.opacities[a] = b;
            if (hasPresets(a)) this.presets.setValue(a, 'opacity', b);
            if (quiet) return;
            break;
        case 'mixing':   this.mixing = a; break;
        case 'blending':
            this.blending = a;
            this.presets.setValue(0, 'blending', Math.max(0, Math.min(a, 100)));
            if (quiet) return;
            break;
        case 'autoClean':
            this.presets.setValue(0, 'autoClean', a === true);
            if (quiet) return;
            break;
        case 'pressureSize':
        case 'grain':
        case 'edge':
            this.presets.setValue(a, action, b);
            if (quiet) return;
            break;
        case 'clean':    if (quiet) return; break;
        case 'preset':   this.presets.select(a, b); break;
        case 'presetReset': this.presets.reset(a, b); break;
        case 'presetsReset': this.presets.resetAll(); break;
        case 'layer':    this.layer = a; break;
        case 'open':
            this.open.add(a);
            if (a === 'toolPopover') this.popover = b;
            break;
        case 'close':    this.open.delete(a); return;
        case 'popup':
            this.popup = a ? [a, b] : null;
            if (!a) return;
            break;
        case 'slide':       this.slide = a; return;
        case 'layerScroll': this.layerScroll = a; return;
        case 'popoverScroll': this.popoverScroll = a; return;
        case 'touch':       this.touch = { panel: a, x: b, y: e[5], down: e[6] < 2, t }; return;
        case 'scroll':   this.scroll = a; return;
        case 'toolbar':  this.toolbar = !!a; break;
        case 'tap':      this.taps.push([t, a]); break;
        }
        this.lastUI = e;
    }
}

/**
 * The recorded view `v` ([t,'v',s,r,cx,cy,vw,vh]) fitted into a window of cw × ch for a canvas of w × h:
 * the same part of the painting, at the same angle, as large as the window allows.
 */
export function mapView(v, cw, ch, w, h) {
    const [, , s, r, cx, cy, vw, vh] = v;
    const k = Math.min(cw / vw, ch / vh);
    const x = cw / 2 + (cx - vw / 2) * k, y = ch / 2 + (cy - vh / 2) * k;
    return { tx: x - w / 2, ty: y - h / 2, s: s * k, r };
}

export function formatTime(ms) {
    const s = Math.max(0, Math.floor(ms / 1000));
    const h = Math.floor(s / 3600), m = Math.floor(s / 60) % 60, ss = String(s % 60).padStart(2, '0');
    return h ? `${h}:${String(m).padStart(2, '0')}:${ss}` : `${m}:${ss}`;
}

/**
 * A recording `end` ms long with its pauses left out: each moment something shows ([t, hold] in `activity`) is
 * kept with `hold` ms after it, the time from there to the next one is cut. The end is always kept.
 * @param {[number, number][]} activity @param {number} end
 * @returns {{duration: number, at: (v: number) => number}} the length left, and the recording's time at time v of it
 */
export function skipPauses(activity, end) {
    const kept = [];                // [from, to] of the recording, in order, apart
    for (const [t, hold] of [...activity, [end, 0]].sort((a, b) => a[0] - b[0])) {
        const from = Math.min(Math.max(0, t), end), to = Math.min(end, from + hold), last = kept[kept.length - 1];
        if (last && from <= last[1]) last[1] = Math.max(last[1], to);
        else kept.push([from, to]);
    }
    const starts = [];
    let duration = 0;
    for (const [from, to] of kept) {
        starts.push(duration);
        duration += to - from;
    }
    const at = (v) => {
        let lo = 0, hi = kept.length - 1;             // the last part starting at or before v
        while (lo < hi) { const m = (lo + hi + 1) >> 1; if (starts[m] <= v) lo = m; else hi = m - 1; }
        return Math.min(kept[lo][1], kept[lo][0] + Math.max(0, v - starts[lo]));
    };
    return { duration, at };
}

function pickVideoType() {
    const MR = globalThis.MediaRecorder;
    if (!MR || !MR.isTypeSupported) return '';
    return VIDEO_TYPES.find(t => MR.isTypeSupported(t)) || '';
}

export class RecordingPlayer {
    constructor(app) {
        this.app = app;
        this.engine = null;
        this.recording = null;
        this.blob = null;
        this.id = null;
        this.audio = null;
        this.audioURL = '';
        this.el = null;             // the bar's elements
        this.onClose = null;        // fn({forked}): the player closed
        this.onEnd = null;          // fn(): playback reached the end
        this._playing = false;
        this._frame = 0;
        this._wallBase = 0;
        this._seeks = 0;            // seeks in flight
        this.snapshotOptions = {};  // the pre-roll's snapshot spacing (SnapshotRecorder; the defaults)
        this.preroll = null;        // {worker, snapshots, done, error}: the pre-roll of the open recording
        this._seekTarget = null;
        this._queue = Promise.resolve();
        this._export = null;        // {cancel}
        this.exportChoice = { ui: true, skipPauses: false };  // the video options last chosen (exportAndSave)
        this._options = null;       // the video options sheet, while it shows
        this._dragging = false;
        this._saved = null;         // what player mode replaced
        this.track = null;          // EventTrack: the painter's view and toolbar
        this.follow = false;        // the view follows the painter's
        this._viewShown = 0;        // the track's viewVersion shown
        this._toolbarSaved = null;  // the toolbar's look before player mode
        this._onResize = () => { this._viewShown = -1; this._teach(); };
        this._resizing = false;
        this._audios = null;        // per segment: {blob, url, el} or null
        this._audioSeg = -1;        // the segment `audio` belongs to
        this._crossing = false;     // the next segment is loading while playing
    }

    get isOpen() { return !!this.engine; }
    get time() { return this.engine ? this.engine.time : 0; }
    get duration() { return this.engine ? this.engine.duration : 0; }
    get playing() { return this._playing; }
    get exporting() { return !!this._export; }

    /** Shows the painter's view (true) or the whole canvas (false); only a recording with a view has one. */
    setFollow(on) {
        on = !!(on && this.track && this.track.hasView);
        if (this.follow === on) return;
        this.follow = on;
        this._viewShown = -1;
        if (!on) this.app.device.fitView();
        this._render();
    }

    /**
     * Opens a recording at its start, paused: a file, or a recording's segment files in order (continues[k]:
     * segment k starts on the picture the one before ended on). Rejects with a readable error.
     * @param {Blob | Blob[]} source @param {{id?: number | null, continues?: boolean[]}} [options]
     */
    async open(source, { id = null, continues = [] } = {}) {
        if (this.engine) this.close();
        const blobs = Array.isArray(source) ? source : [source];
        const segments = [];
        for (const b of blobs) segments.push(await readRecording(b, { input: false }));
        const first = segments[0].header;
        const recording = {
            header: { ...first, duration: 0, viewport: (segments.find(r => r.header.viewport) || segments[0]).header.viewport },
            segments, continues,
        };
        this.blob = blobs.length === 1 ? blobs[0] : blobs;
        this.id = id;
        this.recording = recording;
        const engine = new ReplayEngine(this.app.device, recording);
        recording.header.duration = engine.duration;
        this.track = EventTrack.of(segments, engine.segments.map(s => s.offset), engine.segments.map(s => s.continues));
        this.follow = this.track.hasView;
        this._viewShown = -1;
        this._enterPlayerMode();
        try {
            await engine.seek(0);
        } catch (e) {
            engine.detach();
            this._leavePlayerMode();
            throw e;
        }
        this.engine = engine;
        track('recording-play', 'Play a recording');
        this._startPreroll(blobs, continues);
        this._audios = segments.map(r => (r.audio && typeof Audio !== 'undefined') ? { blob: r.audio, url: '', el: null } : null);
        this._audioSeg = -1;
        this._syncAudio();
        this._buildBar();
        this._render();
    }

    /**
     * The pre-roll (preroll.js) in a worker, while the recording is open: its snapshots reach the engine as they
     * are taken. Without workers, seeks paint from the start of their segment.
     * @param {Blob[]} blobs @param {boolean[]} continues
     */
    _startPreroll(blobs, continues) {
        if (typeof Worker === 'undefined' || typeof CompressionStream === 'undefined') return;
        let worker;
        try {
            worker = new Worker(new URL('./prerollWorker.js', import.meta.url), { type: 'module' });
        } catch (e) {
            console.warn('Pre-roll', e);
            return;
        }
        const engine = this.engine, pre = this.preroll = { worker, snapshots: 0, done: false, error: null };
        const end = (error) => {
            pre.done = true;
            pre.error = error;
            if (error) console.warn('Pre-roll', error);
            worker.terminate();
        };
        worker.onmessage = (e) => {
            const m = e.data;
            if (m.snapshot) {
                engine.addSnapshot(m.snapshot.seg, m.snapshot);
                pre.snapshots++;
            } else {
                end(m.error || null);
            }
        };
        worker.onerror = (e) => {
            e.preventDefault();
            end(e.message || 'failed');
        };
        worker.postMessage({ blobs, continues, dpr: globalThis.devicePixelRatio || 1, options: this.snapshotOptions });
    }

    /** The audio element of segment `k` (made on first use), or null when it has no audio. */
    _audioFor(k) {
        const a = this._audios && this._audios[k];
        if (!a) return null;
        if (!a.el) {
            a.url = URL.createObjectURL(a.blob);
            a.el = new Audio(a.url);
            a.el.preload = 'auto';
        }
        return a.el;
    }

    /** The time within the segment on the canvas. */
    _local() {
        return this.engine.time - this.engine.offset;
    }

    /** The audio follows the segment on the canvas: its own element, at the time within it. */
    _syncAudio() {
        const k = this.engine ? this.engine.seg : -1;
        if (k === this._audioSeg) return;
        if (this.audio) this.audio.pause();
        this._audioSeg = k;
        this.audio = k < 0 ? null : this._audioFor(k);
        this.audioURL = this.audio ? this._audios[k].url : '';
        if (this.audio) {
            this.audio.currentTime = this._local() / 1000;
            if (this._playing) this.audio.play().catch(() => {});
        }
    }

    play() {
        if (!this.engine || this._playing || this._export) return;
        this._playing = true;
        this._queue = this._queue.then(async () => {
            if (!this._playing || !this.engine) return;
            if (this.engine.time >= this.duration) await this.engine.seek(0);
            this._wallBase = now() - this.engine.time;
            this._syncAudio();
            if (this.audio) {
                this.audio.currentTime = this._local() / 1000;
                this.audio.play().catch(() => {});      // without audio the wall clock runs the playback
            }
            this._schedule();
        });
        this._render();
    }

    pause() {
        if (!this._playing) return;
        this._playing = false;
        if (this._frame) cancelAnimationFrame(this._frame);
        this._frame = 0;
        if (this.audio) this.audio.pause();
        this._render();
    }

    /** Moves to `ms` (playing goes on from there). Seeks made while one runs collapse to the last. */
    seek(ms) {
        if (!this.engine || this._export) return Promise.resolve();
        this._seekTarget = ms;
        this._seeks++;
        this._queue = this._queue.then(async () => {
            try {
                if (this._seekTarget === null || !this.engine) return;
                const t = this._seekTarget;
                this._seekTarget = null;
                await this.engine.seek(t);
                this._wallBase = now() - this.engine.time;
                this._syncAudio();
                if (this.audio) this.audio.currentTime = this._local() / 1000;
                if (!this._playing && this.engine.time >= this.duration) this.onEnd?.();
            } finally {
                this._seeks--;
                this._render();
            }
        });
        return this._queue;
    }

    /** The painting at this moment becomes a new, unsaved painting; the recording is not changed. */
    async forkHere() {
        if (!this.engine || this._export) return;
        this.pause();
        await this._queue;
        if (!this.engine) return;
        this._exit();
        if (this.app.gallery) this.app.gallery.current = null;
        this.app.device.isCanvasDirty = true;
        this.onClose?.({ forked: true });
    }

    /**
     * A video of the recording from its start: what the player shows (the painting, and the painter's toolbar and
     * panels), at 30 fps, with the voice. Made frame by frame where the browser encodes video (_encodeVideo), else
     * recorded in real time (_recordVideo). Cancelled by cancelExport() (rejects with an AbortError).
     * Options: `ui` false leaves out the toolbar, the panels and the captions; `skipPauses` shortens each time
     * nothing shows to a moment (skipPauses()), and leaves out the voice (it would no longer match).
     * @param {(fraction: number) => void} [onProgress]
     * @param {{ui?: boolean, skipPauses?: boolean}} [options]
     * @returns {Promise<Blob>}
     */
    async exportVideo(onProgress, { ui = true, skipPauses: skip = false } = {}) {
        if (!this.engine) throw new Error('No recording is open.');
        if (this._export) throw new Error('A video is already being made.');
        let cancelled = false;
        this._export = { cancel: () => { cancelled = true; } };
        let frame = null, blob = null;
        try {
            const canvas = this.app.device.getCanvas();
            const out = document.createElement('canvas');
            const { W, H } = this._videoSize();
            const cut = skip ? skipPauses(this._activity(ui), this.duration) : null;
            const length = cut ? cut.duration : this.duration;
            // the voice: each segment's audio where the segment plays
            const parts = cut || !this._audios ? [] : this.engine.segments.map((s, k) => this._audios[k] &&
                { start: s.offset, end: s.offset + s.duration, blob: this._audios[k].blob }).filter(Boolean);
            const voice = parts.length ? await VoiceTimeline.open(parts) : null;
            const plan = await planEncoding(W, H, VIDEO_FPS, voice ? voice.channels : 0);
            const offline = !!plan && (!voice || !!plan.audio);
            if (!offline && !(out.captureStream && globalThis.MediaRecorder)) throw new Error('This browser cannot make videos.');
            this.pause();
            this._render();
            await this._queue;
            frame = this._videoFrame(out, canvas, { ui });
            await frame.ready;
            const isCancelled = () => cancelled || !this.engine;
            blob = offline ? await this._encodeVideo(frame, out, plan, { cut, length, voice, onProgress, isCancelled })
                           : await this._recordVideo(frame, out, { cut, length, onProgress, isCancelled });
        } finally {
            if (frame) frame.dispose();
            this._export = null;
            this._render();
        }
        if (cancelled) throw new DOMException('The video was cancelled.', 'AbortError');
        return blob;
    }

    /**
     * The video made frame by frame on its own clock: frame i shows the recording at i / 30 s of the video (the
     * last one its end), painted, then encoded with that time, however long the painting took.
     * @returns {Promise<Blob | null>} null: cancelled
     */
    async _encodeVideo(frame, out, plan, { cut, length, voice, onProgress, isCancelled }) {
        const frames = Math.max(1, Math.ceil(length * VIDEO_FPS / 1000 - 1e-9));
        const device = this.app.device;
        const encoding = new VideoEncoding(plan, { frames, fps: VIDEO_FPS, voice });
        let v = 0;                                  // the video's time
        device.setLightingClock(() => v);
        try {
            await encoding.start();
            await this.engine.seek(0);
            for (let i = 0; i < frames; i++) {
                if (isCancelled()) return null;
                v = i === frames - 1 ? length : i * 1000 / VIDEO_FPS;
                const t = cut ? cut.at(v) : v;
                this.engine.advance(t);
                if (this.engine.pending) await this.engine.advanceTo(t);
                this._render();
                frame(t, v);
                await encoding.frame(out, i);
                onProgress?.((i + 1) / frames);
            }
            return isCancelled() ? null : await encoding.finish();
        } finally {
            device.setLightingClock(null);
            encoding.close();
        }
    }

    /**
     * The video recorded in real time (captureStream and MediaRecorder): the player plays it, the audio element
     * as the clock while it plays. @returns {Promise<Blob>}
     */
    async _recordVideo(frame, out, { cut, length, onProgress, isCancelled }) {
        frame(0);
        const stream = out.captureStream(VIDEO_FPS);
        let actx = null, dst = null;
        const els = [];             // each segment's audio element, into the video only
        let el = null;              // the one playing
        const chunks = [];
        let rec = null;
        try {
            if (!cut && this._audios && this._audios.some(Boolean)) {
                actx = new (globalThis.AudioContext || globalThis.webkitAudioContext)();
                dst = actx.createMediaStreamDestination();
                for (const track of dst.stream.getAudioTracks()) stream.addTrack(track);
            }
            const audioOf = (k) => {
                if (!dst || !this._audios[k]) return null;
                if (!els[k]) {
                    this._audioFor(k);
                    els[k] = new Audio(this._audios[k].url);
                    actx.createMediaElementSource(els[k]).connect(dst);     // not the speakers
                }
                return els[k];
            };
            const type = pickVideoType();
            rec = new MediaRecorder(stream, type ? { mimeType: type } : undefined);
            rec.ondataavailable = (e) => { if (e.data && e.data.size) chunks.push(e.data); };
            await this.engine.seek(0);
            this._render();
            frame(0);
            rec.start(1000);
            let base = now(), seg = -1, v = 0;   // v: the video's time (the recording's, but for skipped pauses)
            const enter = async () => {         // the segment on the canvas changed: its audio plays
                if (el) el.pause();
                seg = this.engine.seg;
                el = audioOf(seg);
                if (el) {
                    el.currentTime = this._local() / 1000;
                    await el.play().catch(() => {});
                }
                base = now() - (cut ? v : this.engine.time);
            };
            await enter();
            await new Promise((resolve, reject) => {
                const step = async () => {
                    if (isCancelled()) { resolve(); return; }
                    if (el && !el.paused && !el.ended) {
                        v = this.engine.offset + el.currentTime * 1000;
                        base = now() - v;
                    } else {
                        v = now() - base;
                    }
                    v = Math.min(v, length);
                    const t = cut ? cut.at(v) : v;
                    this.engine.advance(t);
                    if (this.engine.pending) {
                        if (el) el.pause();
                        await this.engine.advanceTo(t);
                    }
                    if (this.engine.seg !== seg) await enter();
                    onProgress?.(length ? v / length : 1);
                    this._render();
                    frame(t);
                    if (v >= length) setTimeout(resolve, 250);      // the last frame reaches the video
                    else setTimeout(() => step().catch(reject), 1000 / VIDEO_FPS);
                };
                step().catch(reject);
            });
            await new Promise((resolve) => {
                rec.onstop = resolve;
                rec.onerror = resolve;
                rec.stop();
            });
        } finally {
            if (rec && rec.state !== 'inactive') rec.stop();
            for (const track of stream.getTracks()) track.stop();
            for (const e of els) if (e) e.pause();
            if (actx) actx.close().catch(() => {});
        }
        return new Blob(chunks, { type: (rec && rec.mimeType) || 'video/webm' });
    }

    cancelExport() {
        if (this._export) this._export.cancel();
    }

    /**
     * When something shows in a video, with how long to keep it (skipPauses()): each operation (a stroke, an undo,
     * a layer change…), a recording's start, the painter's view (when the player follows it) and, with the toolbar
     * and the panels (`ui`), each tap and value. @returns {[number, number][]} [t, hold]
     */
    _activity(ui) {
        const out = [[0, SKIP_HOLD]];
        for (const s of this.engine.segments) {
            out.push([s.offset, SKIP_HOLD]);
            for (const e of s.ops) out.push([s.offset + e.t, SKIP_HOLD]);
        }
        for (const e of (this.track ? this.track.events : [])) {
            if (e[1] === 'v' ? this.follow : e[1] === 'u' && ui) out.push([e[0], e[1] === 'u' ? SKIP_HOLD_UI : SKIP_HOLD]);
        }
        return out;
    }

    /** Leaves the player; the canvas keeps the recording's frame, not as a painting to save. */
    close() {
        if (!this.engine) return;
        this.cancelExport();
        this.pause();
        this._exit();
        this.app.device.isCanvasDirty = false;
        this.onClose?.({ forked: false });
    }

    // ── internals ────────────────────────────────────────────────────────────

    /** A video frame's size (even, at most VIDEO_MAX_SIDE a side) and its device px a CSS px: the screen's. */
    _videoSize() {
        const dpr = window.devicePixelRatio || 1;
        const k = dpr * Math.min(1, VIDEO_MAX_SIDE / (Math.max(window.innerWidth, window.innerHeight) * dpr));
        return { W: Math.max(2, Math.round(window.innerWidth * k / 2) * 2), H: Math.max(2, Math.round(window.innerHeight * k / 2) * 2), k };
    }

    /**
     * Draws a video frame into `out` (sized here): what the player shows on this screen, the painting as placed
     * there and, for a recording with the painter's toolbar and panels, those (VideoOverlay) with the caption,
     * unless `ui` is false.
     * @returns fn(t, v) (t: the recording's time; v: the video's, the clock of the panels' animations when given),
     *          with .ready (a promise: the panels' images are loaded) and .dispose()
     */
    _videoFrame(out, canvas, { ui = true } = {}) {
        const track = this.track, device = this.app.device;
        const { W, H, k } = this._videoSize();
        out.width = W;
        out.height = H;
        const ctx = out.getContext('2d');
        const ground = getComputedStyle(document.getElementById('mainframe') || document.body).backgroundColor || '#151515';
        const overlay = ui && track && track.hasUI ? new VideoOverlay(this, W, H, k) : null;
        const frame = (t, v) => {
            ctx.setTransform(1, 0, 0, 1, 0, 0);
            ctx.globalAlpha = 1;
            ctx.fillStyle = ground;
            ctx.fillRect(0, 0, W, H);
            // the painting where the screen has it: its box's centre, turned and scaled about it (updateTransform)
            const r = canvas.getBoundingClientRect(), tf = device.cvTransform || { s: 1, r: 0 };
            const cw = canvas.offsetWidth || canvas.width, ch = canvas.offsetHeight || canvas.height;
            ctx.setTransform(k, 0, 0, k, 0, 0);
            ctx.translate(r.left + r.width / 2, r.top + r.height / 2);
            ctx.scale(tf.s, tf.s);
            ctx.rotate(tf.r);
            device.settleDisplay();                 // the painting's lighting finished (Device.getCanvas)
            ctx.drawImage(canvas, -cw / 2, -ch / 2, cw, ch);
            ctx.setTransform(1, 0, 0, 1, 0, 0);
            if (overlay) overlay.draw(ctx, v);
            const cap = ui && track && track.caption(t);
            if (cap) {
                const fs = Math.max(14, Math.round(H / 28)), pad = Math.round(fs * 0.6), sw = cap.color ? fs : 0;
                ctx.font = fs + 'px sans-serif';
                const tw = ctx.measureText(cap.text).width;
                const bw = tw + 2 * pad + (sw ? sw + pad : 0), bh = fs + 2 * pad, x = (W - bw) / 2, y = Math.round(fs * 0.8);
                ctx.fillStyle = 'rgba(30, 30, 30, 0.85)';
                ctx.fillRect(x, y, bw, bh);
                if (sw) {
                    ctx.fillStyle = cap.color;
                    ctx.fillRect(x + pad, y + pad, sw, sw);
                }
                ctx.fillStyle = '#f0f0f0';
                ctx.textBaseline = 'middle';
                ctx.fillText(cap.text, x + pad + (sw ? sw + pad : 0), y + bh / 2);
            }
        };
        frame.ready = overlay ? overlay.prepare() : Promise.resolve();
        frame.dispose = () => { if (overlay) overlay.dispose(); };
        frame.stats = () => (overlay ? { frames: overlay.frames, paints: overlay.paints, ms: overlay.time, worst: overlay.worst } : null);
        frame.overlay = overlay;   // (for a test)
        return frame;
    }

    /** The painter's view and toolbar at the time shown. */
    _teach() {
        const track = this.track, el = this.el;
        if (!track || !this.engine) return;
        track.advance(this.time);
        const d = this.app.device;
        if (this.follow && track.view && this._viewShown !== track.viewVersion) {
            this._viewShown = track.viewVersion;
            d.updateTransform(mapView(track.view, window.innerWidth, window.innerHeight, d.canvasWidth, d.canvasHeight));
        }
        if (track.hasUI) {
            this._showToolbar(track);
            this._showPanels(track);
        }
        if (el && el.caption) {
            const cap = track.caption();
            el.caption.hidden = !cap;
            if (cap) {
                el.captionText.textContent = cap.text;
                el.captionSwatch.hidden = !cap.color;
                if (cap.color) el.captionSwatch.style.background = cap.color;
            }
        }
    }

    _showToolbar(track) {
        const tb = this.app.toolbar;
        if (!tb || !tb.widgets) return;
        if (!this._toolbarSaved) {
            this._toolbarSaved = { display: tb.toolbar ? tb.toolbar.style.display : '',
                                   scroll: tb.pageSlider ? tb.pageSlider.scrollOffset : null,
                                   buttons: tb.widgets.filter(w => w.button).map(w => [w.button, w.button.className]) };
        }
        if (tb.toolbar) tb.toolbar.style.display = track.toolbar ? 'block' : 'none';
        const slider = tb.pageSlider;
        if (slider && track.scroll !== null && slider.scrollOffset !== track.scroll) slider.scrollTo(track.scroll);
        const tool = tb.paintTools && tb.paintTools[track.tool];
        const popover = track.open.has('toolPopover') && tb.paintTools ? tb.paintTools[track.popover] : null;
        for (const w of tb.widgets) {
            const b = w.button;
            if (!b) continue;
            b.classList.toggle('is-selected', !!tool && w === tool);
            b.classList.toggle('is-open', track.open.has(w.buttonId) || (!!popover && w === popover));
        }
        // a tap's glow, on the track's time (a video's frames come faster or slower than the wall clock)
        const t = track.t, glows = this._glows || (this._glows = new Map());       // button → the tap's time
        for (const [at, id] of track.taps) {
            const w = tb.widgets.find(x => x.buttonId === id);
            if (!w || !w.button || t - at > TAP_MS) continue;
            const b = w.button;
            b.classList.remove('player-tap');
            void b.offsetWidth;                 // starts the glow again
            b.classList.add('player-tap');
            glows.set(b, at);
        }
        for (const [b, at] of glows) {
            if (t - at <= TAP_MS && t >= at) continue;
            b.classList.remove('player-tap');
            glows.delete(b);
        }
    }

    /**
     * The colour, layer and size panels, open while the painter had them open and showing what they showed
     * (display only: the brush and the painting are not changed by them), with a mark where the painter
     * touched them.
     */
    _showPanels(track) {
        const app = this.app, pm = app.panels;
        if (!pm || !pm.panels) return;
        const shown = this._panelsShown || (this._panelsShown = new Map());
        const isOpen = (owner) => pm.panels.some((p) => p.owner === owner && p.isOpen);
        const hide = (owner) => {
            if (!shown.has(owner)) return;
            shown.delete(owner);
            if (owner === app.device.layerPanel) owner.close();
            else pm.close(owner);
        };

        const cp = app.colorPicker;
        if (cp && track.color !== null) {
            const pick = track.pick, key = pick ? pick.join() : track.color;
            if (track.open.has('colorPicker')) {
                const opening = !isOpen(cp);
                if (opening) pm.open(cp);
                if (opening || shown.get(cp) !== key) {
                    if (pick) cp.showHSV({ h: pick[0], s: pick[1], v: pick[2] });
                    else cp.showColor(track.color);
                }
                shown.set(cp, key);
            } else {
                hide(cp);
                if (this._sampleShown !== track.color) cp.__updateSampleControl(utils.rgb2hex(track.color));
            }
            this._sampleShown = track.open.has('colorPicker') ? key : track.color;
        }

        const lp = app.device.layerPanel;
        if (lp && lp.pageSlider) {
            if (track.open.has('layers')) {
                if (!isOpen(lp)) lp.open();
                shown.set(lp, true);
                if (track.layerScroll !== null && lp.pageSlider.scrollOffset !== track.layerScroll) {
                    lp.pageSlider.scrollTo(track.layerScroll);
                }
                const want = track.popup && lp.layers[track.popup[1]] ? track.popup : null;
                const kind = lp.popup ? (lp.popup === lp.blendPopup ? 'blend' : 'opacity') : null;
                if (!want) {
                    if (kind) lp.closePopup();
                } else if (kind !== want[0] || lp.popupLayer !== want[1]) {
                    if (want[0] === 'blend') lp.openBlendMenu(want[1]);
                    else lp.openOpacitySlider(want[1]);
                    this._slideShown = null;
                }
                if (want && want[0] === 'opacity' && track.slide !== null && this._slideShown !== track.slide) {
                    this._slideShown = track.slide;
                    lp.__renderOpacitySlider(Math.floor((track.slide * 0x10000 + 50) / 100));
                }
            } else {
                hide(lp);
            }
        }

        const pop = app.toolPopover, ptool = track.popover;
        if (pop && Number.isInteger(ptool)) {
            if (track.open.has('toolPopover')) {
                const d = app.device;
                const size = track.sizes[ptool] ?? d.getBrushSize(ptool), opacity = track.opacities[ptool] ?? d.getBrushOpacity(ptool);
                const key = ptool + ' ' + size + ' ' + opacity + ' ' + track.presets.version;
                if (!isOpen(pop) || pop.paintTool !== ptool) pop.show(ptool, size, opacity, track.presets);
                else if (shown.get(pop) !== key) pop.__renderValues(size, opacity, true, track.presets);
                shown.set(pop, key);
                const body = pop.body;
                if (body && track.popoverScroll !== null && Math.round(body.scrollTop) !== track.popoverScroll) {
                    body.scrollTop = track.popoverScroll;
                }
            } else {
                hide(pop);
            }
        }
        // what a video frame's panels show changed (a value set in a field, a scroll: no DOM mutation tells)
        const sig = [...track.open].join() + '|' + [...shown.values()].join() + '|' + track.layerScroll + '|' + track.popup +
                    '|' + track.slide + '|' + track.popoverScroll;
        if (sig !== this._panelsSig) {
            this._panelsSig = sig;
            this._overlayDirty = true;
        }
        this._showTouch(track);
    }

    /** A mark where the painter's finger (or pen) is on a panel shown, fading after it lifts. */
    _showTouch(track) {
        const mark = this.el && this.el.touch;
        if (!mark) return;
        const touch = track.touch, pm = this.app.panels;
        const age = touch ? (touch.down ? 0 : track.t - touch.t) : Infinity;
        const panel = touch && age < TAP_MS &&
            pm.panels.find((p) => p.isOpen && p.owner && p.owner.widget && p.owner.widget.buttonId === touch.panel);
        mark.hidden = !panel;
        if (!panel) return;
        const r = panel.el.getBoundingClientRect();
        mark.style.left = (r.left + touch.x) + 'px';
        mark.style.top = (r.top + touch.y) + 'px';
        mark.style.opacity = String(1 - age / TAP_MS);
        mark.classList.toggle('is-down', touch.down);
    }

    /** Closes the panels the player opened, and shows the brush's own colour again. */
    _hidePanels() {
        const app = this.app, pm = app.panels, shown = this._panelsShown;
        this._panelsShown = null;
        this._sampleShown = undefined;
        this._slideShown = null;
        if (shown) {
            for (const owner of shown.keys()) {
                if (owner === app.device.layerPanel) owner.close();
                else if (pm) pm.close(owner);
            }
        }
        const cp = app.colorPicker;
        if (cp && cp.__updateSampleControl && app.device.getBrushColor) {
            cp.__updateSampleControl(utils.rgb2hex(app.device.getBrushColor()));
        }
    }

    _restoreToolbar() {
        const saved = this._toolbarSaved, tb = this.app.toolbar;
        this._toolbarSaved = null;
        this._glows = null;
        if (!saved || !tb) return;
        if (tb.toolbar) tb.toolbar.style.display = saved.display;
        if (tb.pageSlider && saved.scroll !== null) tb.pageSlider.scrollTo(saved.scroll);
        for (const [b, cls] of saved.buttons) b.className = cls;
    }

    _schedule() {
        if (!this._playing || this._frame) return;
        this._frame = requestAnimationFrame(() => {
            this._frame = 0;
            this._tick();
        });
    }

    _clock() {
        const a = this.audio;
        if (a && !a.paused && !a.ended && a.readyState >= 2) {
            const t = this.engine.offset + a.currentTime * 1000;
            this._wallBase = now() - t;
            return t;
        }
        return now() - this._wallBase;
    }

    _tick() {
        if (!this._playing || !this.engine) return;
        if (!this._seeks && !this._crossing) {
            const t = Math.min(this._clock(), this.duration);
            this.engine.advance(t);
            if (this.engine.pending) {
                this._cross(t);
            } else if (t >= this.duration) {
                this.pause();
                this.onEnd?.();
                return;
            } else {
                this._render();
            }
        }
        this._schedule();
    }

    /** Playing reached the next segment: it loads (the clock waits for it), then its audio plays. */
    _cross(t) {
        const engine = this.engine;
        this._crossing = true;
        if (this.audio) this.audio.pause();
        this._queue = this._queue.then(() => engine.advanceTo(t)).then(() => {
            this._crossing = false;
            if (this.engine !== engine) return;
            this._wallBase = now() - engine.time;
            this._syncAudio();
            this._render();
        }, (e) => {
            this._crossing = false;
            this.pause();
            toast(describeError(e), { kind: 'error' });
        });
    }

    _enterPlayerMode() {
        const device = this.app.device, lp = device.layerPanel;
        this._saved = { history: lp.history };
        lp.history = NO_HISTORY;            // layer actions applied by the player are not undoable
        device.setInputCallback(() => {});  // no strokes, no eyedropper
        const pm = this.app.panels;
        if (pm && pm.panels) {                  // the player shows the panels now: the user's own close first
            for (const p of pm.panels) {
                if (p.isOpen) pm.requestClose(p);
                p.el.setAttribute('inert', '');
            }
            pm.held = true;
        }
        const frame = document.getElementById('mainframe');
        if (frame) frame.classList.add('player-mode');
        if (frame && this.track && this.track.hasUI) frame.classList.add('player-teach');
        if (this.track && this.track.hasView) {
            window.addEventListener('resize', this._onResize);      // the painter's view is fitted to the window
            this._resizing = true;
        }
        for (const id of INERT_IDS) {
            const el = document.getElementById(id);
            if (el) el.setAttribute('inert', '');
        }
    }

    _leavePlayerMode() {
        const device = this.app.device, lp = device.layerPanel;
        if (this._saved) lp.history = this._saved.history;
        this._saved = null;
        device.setInputCallback(null);
        if (this._resizing) window.removeEventListener('resize', this._onResize);
        this._resizing = false;
        this._restoreToolbar();
        this._hidePanels();
        const pm = this.app.panels;
        if (pm && pm.panels) {
            pm.held = false;
            for (const p of pm.panels) p.el.removeAttribute('inert');
        }
        const frame = document.getElementById('mainframe');
        if (frame) frame.classList.remove('player-mode', 'player-teach');
        if (this.follow) device.fitView();
        for (const id of INERT_IDS) {
            const el = document.getElementById(id);
            if (el && el.removeAttribute) el.removeAttribute('inert');
        }
    }

    _exit() {
        const device = this.app.device;
        this._closeVideoOptions();
        for (const a of this._audios || []) {
            if (!a || !a.el) continue;
            a.el.pause();
            a.el.removeAttribute?.('src');
            URL.revokeObjectURL(a.url);
        }
        this._audios = null;
        this._audioSeg = -1;
        this._crossing = false;
        this.audio = null;
        this.audioURL = '';
        if (this.preroll) this.preroll.worker.terminate();
        this.preroll = null;
        this.engine.detach();
        this._leavePlayerMode();
        this.engine = null;
        this.recording = null;
        this.track = null;
        this.follow = false;
        this.blob = null;
        this._seekTarget = null;
        if (this.el && this.el.bar.parentNode) this.el.bar.parentNode.removeChild(this.el.bar);
        for (const e of this.el ? [this.el.caption, this.el.touch] : []) if (e && e.parentNode) e.parentNode.removeChild(e);
        this.el = null;
        // undo starts here: nothing before the fork (or the recording) is in this painting's history
        const h = this.app.history;
        if (h && h.reset) h.reset(device.canvasWidth, device.canvasHeight);
        this.app.historyPrev?.enable(false);
        this.app.historyNext?.enable(false);
        this.id = null;
    }

    _button(id, cls, label, text) {
        const b = document.createElement('button');
        b.type = 'button';
        b.id = id;
        b.className = cls;
        b.setAttribute('aria-label', label);
        b.title = label;
        if (text) b.textContent = text;
        return b;
    }

    _buildBar() {
        const bar = document.createElement('div');
        bar.id = 'player-bar';
        bar.className = 'player-bar';
        bar.setAttribute('role', 'toolbar');
        bar.setAttribute('aria-label', 'Recording');
        const play = this._button('player-play', 'player-icon-btn', 'Play');
        const slider = document.createElement('input');
        slider.id = 'player-slider';
        slider.type = 'range';
        slider.min = '0';
        slider.step = '1';
        slider.setAttribute('aria-label', 'Time');
        const time = document.createElement('span');
        time.id = 'player-time';
        time.className = 'player-time';
        const view = this._button('player-view', 'player-text-btn', 'Show the whole canvas', 'Whole canvas');
        view.hidden = !(this.track && this.track.hasView);
        const fork = this._button('player-fork', 'player-text-btn player-text-btn-primary', 'Make a painting from here', 'Make a painting from here');
        const exp = this._button('player-export', 'player-text-btn', 'Export video', 'Export video');
        const close = this._button('player-close', 'player-icon-btn player-close', 'Close the recording', '×');
        // the slider, with a mark where a later recording starts after unrecorded changes
        const track = document.createElement('span');
        track.className = 'player-track';
        track.appendChild(slider);
        const duration = this.duration;
        for (const s of this.engine.segments) {
            if (!s.offset || s.continues || !duration) continue;
            const cut = document.createElement('span');
            cut.className = 'player-cut';
            cut.style.left = (100 * s.offset / duration) + '%';
            cut.title = 'The painting changed here between the recordings';
            track.appendChild(cut);
        }
        for (const e of [play, track, time, view, fork, exp, close]) bar.appendChild(e);
        const caption = document.createElement('div');
        caption.id = 'player-caption';
        caption.className = 'player-caption';
        caption.setAttribute('aria-live', 'polite');
        caption.hidden = true;
        const captionSwatch = document.createElement('span');
        captionSwatch.className = 'player-caption-swatch';
        const captionText = document.createElement('span');
        caption.appendChild(captionSwatch);
        caption.appendChild(captionText);
        const touch = document.createElement('div');
        touch.className = 'player-touch';
        touch.hidden = true;
        this.el = { bar, play, slider, time, view, fork, exp, close, caption, captionText, captionSwatch, touch };

        play.addEventListener('click', () => { if (this._playing) this.pause(); else this.play(); });
        slider.addEventListener('pointerdown', () => { this._dragging = true; });
        const release = () => { this._dragging = false; };
        slider.addEventListener('pointerup', release);
        slider.addEventListener('pointercancel', release);
        slider.addEventListener('input', () => this.seek(Number(slider.value)));
        slider.addEventListener('change', () => { release(); this.seek(Number(slider.value)); });
        fork.addEventListener('click', () => { this.forkHere(); });
        exp.addEventListener('click', () => {
            if (this._export) this.cancelExport();
            else if (this._options) this._closeVideoOptions();
            else this.exportAndSave();
        });
        close.addEventListener('click', () => this.close());
        view.addEventListener('click', () => this.setFollow(!this.follow));

        const host = document.getElementById('mainframe') || document.body;
        host.appendChild(caption);
        host.appendChild(touch);
        host.appendChild(bar);
    }

    /** Export video from the bar: asks for the video's options, makes it, then downloads it. */
    async exportAndSave() {
        if (!this.engine || this._export) return;
        const options = await this._askVideoOptions();
        if (!options || !this.engine || this._export) return;
        const name = ((this.recording && this.recording.header.name) || 'recording').replace(/[\\/:*?"<>|]+/g, '_');
        try {
            const blob = await this.exportVideo((f) => {
                if (this.el) this.el.time.textContent = 'Making the video… ' + Math.round(f * 100) + '%';
            }, options);
            utils.saveAs(blob, name + (/mp4/.test(blob.type) ? '.mp4' : '.webm'));
        } catch (e) {
            if (e && e.name === 'AbortError') toast('The video was cancelled.');
            else toast(describeError(e), { kind: 'error' });
        }
    }

    /**
     * The video's options, in a sheet over the bar: the painter's toolbar, panels and captions (a recording that
     * has them), and pauses skipped. @returns {Promise<{ui: boolean, skipPauses: boolean}|null>} null: cancelled
     */
    _askVideoOptions() {
        this._closeVideoOptions();
        const choice = this.exportChoice, voice = !!(this._audios && this._audios.some(Boolean));
        const sheet = document.createElement('div');
        sheet.id = 'player-video-options';
        sheet.className = 'player-video-options';
        sheet.setAttribute('role', 'dialog');
        sheet.setAttribute('aria-label', 'Video');
        const option = (id, text, checked) => {
            const label = document.createElement('label');
            const box = document.createElement('input');
            box.type = 'checkbox';
            box.id = id;
            box.checked = checked;
            label.append(box, text);
            sheet.appendChild(label);
            return box;
        };
        const ui = this.track && this.track.hasUI ? option('player-video-ui', 'Show the toolbar, panels and captions', choice.ui) : null;
        const skip = option('player-video-skip', voice ? 'Skip pauses (leaves out the voice)' : 'Skip pauses', choice.skipPauses);
        const row = document.createElement('div');
        row.className = 'player-video-options-row';
        const cancel = this._button('player-video-cancel', 'player-text-btn', 'Cancel', 'Cancel');
        const make = this._button('player-video-make', 'player-text-btn player-text-btn-primary', 'Make the video', 'Make the video');
        row.append(cancel, make);
        sheet.appendChild(row);
        (document.getElementById('mainframe') || document.body).appendChild(sheet);
        return new Promise((resolve) => {
            const done = (options) => {
                if (this._options !== opened) return;
                this._options = null;
                document.removeEventListener('keydown', onKey, true);
                sheet.remove();
                resolve(options);
            };
            const onKey = (e) => { if (e.key === 'Escape') { e.stopPropagation(); done(null); } };
            document.addEventListener('keydown', onKey, true);
            cancel.addEventListener('click', () => done(null));
            make.addEventListener('click', () => {
                this.exportChoice = { ui: ui ? ui.checked : choice.ui, skipPauses: skip.checked };
                done({ ui: ui ? ui.checked : true, skipPauses: skip.checked });
            });
            const opened = this._options = { cancel: () => done(null) };
            make.focus();
        });
    }

    /** Closes the video options sheet, if it shows, as cancelled. */
    _closeVideoOptions() {
        if (this._options) this._options.cancel();
    }

    _render() {
        const el = this.el;
        if (!el) return;
        const exporting = !!this._export, duration = this.duration;
        el.play.classList.toggle('is-playing', this._playing);
        el.play.setAttribute('aria-label', this._playing ? 'Pause' : 'Play');
        el.play.title = this._playing ? 'Pause' : 'Play';
        el.play.disabled = exporting;
        el.slider.max = String(duration);
        el.slider.disabled = exporting;
        if (!this._dragging) el.slider.value = String(Math.round(this.time));
        el.slider.setAttribute('aria-valuetext', formatTime(this.time));
        if (!exporting) el.time.textContent = formatTime(this.time) + ' / ' + formatTime(duration);
        el.fork.disabled = this._playing || exporting;
        el.exp.textContent = exporting ? 'Cancel video' : 'Export video';
        el.exp.setAttribute('aria-label', el.exp.textContent);
        el.exp.title = el.exp.textContent;
        el.view.textContent = this.follow ? 'Whole canvas' : "Painter's view";
        el.view.setAttribute('aria-label', this.follow ? 'Show the whole canvas' : "Follow the painter's view");
        el.view.title = el.view.getAttribute('aria-label');
        el.view.disabled = exporting;
        this._teach();
    }
}

/**
 * The toolbar and the panels the player shows, in a video frame: painted from the page (DomPainter) into two
 * layers the size of the frame, again only when they changed; a frame otherwise copies the part of each that
 * was painted. A DOM mutation or the player (_overlayDirty: a field's value, a scroll) tells; a tap's glow
 * repaints the toolbar while it fades, and the layer panel's thumbnails, which follow the painting, repaint
 * the panels 5 times a second. A change is painted at most 15 times a second, a panel opening or closing at once.
 * Given the video's time, the animations and transitions in them (a tap's glow, the touch mark's) run on it.
 */
class VideoOverlay {
    constructor(player, W, H, k) {
        this.player = player;
        this.base = { s: k, x: 0, y: 0 };
        this.painter = new DomPainter(() => { this.toolbarDirty = this.toolbarAll = this.panelsDirty = true; });
        const layer = () => {
            const c = document.createElement('canvas');
            c.width = W;
            c.height = H;
            return c;
        };
        this.toolbarLayer = layer();
        this.panelsLayer = layer();
        this.toolbarDirty = this.panelsDirty = true;
        this.toolbarAll = true;     // the whole toolbar to paint again, else only its buttons in toolbarButtons
        this.toolbarButtons = new Set();
        this.toolbarBox = this.panelsBox = null;      // the part of each layer painted (device px)
        this.glowing = [];         // the buttons glowing in the last frame
        this.frames = 0;
        this.painted = { panels: -REPAINT_EVERY, toolbar: -REPAINT_EVERY };    // the frame each layer was last painted in
        this.openShown = '';        // the panels open in the panels layer
        this.toolbar = document.getElementById('toolbar');
        const pm = player.app.panels;
        this.panels = pm && pm.panels ? pm.panels : [];
        this.observer = new MutationObserver((records) => this._mutated(records));
        const options = { attributes: true, childList: true, subtree: true, characterData: true };
        for (const el of [this.toolbar, ...this.panels.map(p => p.el)]) if (el) this.observer.observe(el, options);
        this.time = 0;              // ms spent painting the layers and the longest frame's, for a measure
        this.worst = 0;
        this.paints = 0;
        this.started = new Map();   // animation → the video's time it started at (_animate)
    }

    /** Loads the images, then paints the toolbar once (its icons are scaled for the frame then, not in the video). */
    async prepare() {
        await this.painter.preload([this.toolbar, ...this.panels.map(p => p.el), this.player.el && this.player.el.touch]);
        if (this.toolbar) this.painter.paint(this.toolbarLayer.getContext('2d'), this.toolbar, this.base);
    }

    dispose() {
        this.observer.disconnect();
        for (const a of this.started.keys()) if (a.playState === 'paused') a.play();        // on the wall clock again
        this.started.clear();
    }

    /**
     * The animations and transitions of the toolbar, the panels and the touch mark at the video's time `v`: each
     * paused, at the time since the frame it started in (as the player shows it, the wall clock being its).
     */
    _animate(v) {
        const touch = this.player.el && this.player.el.touch;
        for (const root of [this.toolbar, ...this.panels.map(p => p.el), touch]) {
            if (!root || !root.getAnimations) continue;
            for (const a of root.getAnimations({ subtree: true })) {
                if (!this.started.has(a)) {
                    this.started.set(a, v);
                    a.pause();
                }
                a.currentTime = Math.max(0, v - this.started.get(a));
            }
        }
    }

    /** The device px box of `bounds` (CSS px) on `layer`, or null when nothing was painted. */
    _box(bounds, layer) {
        if (!bounds) return null;
        const s = this.base.s;
        const x = Math.max(0, Math.floor(bounds.l * s)), y = Math.max(0, Math.floor(bounds.t * s));
        const w = Math.min(layer.width, Math.ceil(bounds.r * s)) - x, h = Math.min(layer.height, Math.ceil(bounds.b * s)) - y;
        return w > 0 && h > 0 ? { x, y, w, h } : null;
    }

    // a change within a toolbar button repaints that button; any other change in the toolbar, all of it
    _mutated(records) {
        for (const r of records) {
            if (this.toolbar && this.toolbar.contains(r.target)) {
                const t = r.target.nodeType === 1 ? r.target : r.target.parentElement;
                const button = t && t.closest('.widget');
                this.toolbarDirty = true;
                if (button && this.toolbar.contains(button)) this.toolbarButtons.add(button);
                else this.toolbarAll = true;
            } else {
                this.panelsDirty = true;
            }
        }
    }

    /** The union of two device px boxes (either may be null). */
    static _union(a, b) {
        if (!a || !b) return a || b;
        const x = Math.min(a.x, b.x), y = Math.min(a.y, b.y);
        return { x, y, w: Math.max(a.x + a.w, b.x + b.w) - x, h: Math.max(a.y + a.h, b.y + b.h) - y };
    }

    draw(ctx, v) {
        const player = this.player, track = player.track, painter = this.painter, base = this.base;
        if (v !== undefined) this._animate(v);
        this._mutated(this.observer.takeRecords());          // what the player changed for this frame
        if (player._overlayDirty) {                     // a panel's value or scroll: the toolbar's changes are mutations
            player._overlayDirty = false;
            this.panelsDirty = true;
        }
        // the buttons glowing from a tap, and once more when it ends
        const widgets = player.app.toolbar && player.app.toolbar.widgets || [];
        const glowing = track ? track.taps.filter(([at]) => track.t - at <= TAP_MS).map(([, id]) => widgets.find(w => w.buttonId === id))
            .filter(w => w && w.button).map(w => w.button) : [];
        for (const b of [...glowing, ...this.glowing]) {
            this.toolbarDirty = true;
            this.toolbarButtons.add(b);
        }
        this.glowing = glowing;
        const layers = player.app.device.layerPanel;
        const open = this.panels.filter(p => p.isOpen);
        if (open.some(p => p.owner === layers) && this.frames % LAYER_THUMBS_EVERY === 0) this.panelsDirty = true;
        const frame = this.frames++;
        // a change is painted at most every REPAINT_EVERY frames (a drag, a glow), but a panel opened or closed at once
        const openNow = open.map(p => p.el.id).join();
        const due = (layer) => frame - this.painted[layer] >= REPAINT_EVERY;
        const start = now();
        if (this.panelsDirty && (due('panels') || openNow !== this.openShown)) {
            this.panelsDirty = false;
            this.painted.panels = frame;
            this.openShown = openNow;
            const c = this.panelsLayer.getContext('2d');
            c.setTransform(1, 0, 0, 1, 0, 0);
            c.clearRect(0, 0, this.panelsLayer.width, this.panelsLayer.height);
            const z = (p) => parseInt(getComputedStyle(p.el).zIndex, 10) || 0;
            painter.resetBounds();
            for (const p of open.sort((a, b) => z(a) - z(b))) painter.paint(c, p.el, base);
            this.panelsBox = this._box(painter.bounds, this.panelsLayer);
            this.paints++;
        }
        if (this.toolbarDirty && due('toolbar')) {
            this.toolbarDirty = false;
            this.painted.toolbar = frame;
            const c = this.toolbarLayer.getContext('2d');
            c.setTransform(1, 0, 0, 1, 0, 0);
            painter.resetBounds();
            // only the buttons that changed (a tap's glow, a tool picked) when nothing else did: the rest is as painted
            let cull = null;
            if (!this.toolbarAll) {
                for (const b of this.toolbarButtons) {
                    const r = b.getBoundingClientRect(), M = 24;
                    const l = r.left - M, t = r.top - M, rr = r.right + M, bb = r.bottom + M;
                    cull = cull ? { l: Math.min(cull.l, l), t: Math.min(cull.t, t), r: Math.max(cull.r, rr), b: Math.max(cull.b, bb) } : { l, t, r: rr, b: bb };
                }
            }
            const part = cull && this._box(cull, this.toolbarLayer);
            if (part) {
                c.save();
                c.beginPath();
                c.rect(part.x, part.y, part.w, part.h);
                c.clip();
                c.clearRect(part.x, part.y, part.w, part.h);
                if (this.toolbar) painter.paint(c, this.toolbar, base, { l: part.x / base.s, t: part.y / base.s, r: (part.x + part.w) / base.s, b: (part.y + part.h) / base.s });
                c.restore();
                this.toolbarBox = VideoOverlay._union(this.toolbarBox, this._box(painter.bounds, this.toolbarLayer));
            } else if (this.toolbarAll || !this.toolbarButtons.size) {
                c.clearRect(0, 0, this.toolbarLayer.width, this.toolbarLayer.height);
                if (this.toolbar) painter.paint(c, this.toolbar, base);
                this.toolbarBox = this._box(painter.bounds, this.toolbarLayer);
            }
            this.toolbarAll = false;
            this.toolbarButtons.clear();
            this.paints++;
        }
        ctx.setTransform(1, 0, 0, 1, 0, 0);
        ctx.globalAlpha = 1;
        for (const [layer, box] of [[this.panelsLayer, this.panelsBox], [this.toolbarLayer, this.toolbarBox]]) {    // the toolbar above every panel
            if (box) ctx.drawImage(layer, box.x, box.y, box.w, box.h, box.x, box.y, box.w, box.h);
        }
        const touch = player.el && player.el.touch;
        if (touch && !touch.hidden) painter.paint(ctx, touch, base);
        const spent = now() - start;
        this.time += spent;
        this.worst = Math.max(this.worst, spent);
    }
}
