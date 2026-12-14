// Playback of a recording (recordingFile.js).
//
// ReplayEngine (no DOM): loads the initial project, then applies the numbered operations in order with
// the session's own code (SyncPeer and LayerActions, no local strokes). Seeking back reloads the
// initial project and applies every operation up to the time; seeking forward applies the ones between.
//
// RecordingPlayer: the painting screen in player mode (painting, the toolbar and the gallery off) with
// a bar: play/pause, a time slider, elapsed / total, Make a painting from here, Export video, Close.
// The audio element is the clock while it plays; otherwise the wall clock.

import { SyncPeer } from '../collab/sync.js';
import { LayerActions } from '../collab/layerActions.js';
import { unwire } from '../collab/canvas.js';
import { readRecording } from './recordingFile.js';
import * as utils from '../utils.js';
import { toast, describeError } from '../ui/toast.js';

export const PLAYER_AUTHOR = 'p';      // no recorded operation is the player's own
const NO_HISTORY = new Proxy({}, { get: () => () => {} });
const VIDEO_FPS = 30;
// MP4 (H.264 + AAC) first: it plays everywhere (phones' photo apps, messaging, slides); WebM where MP4 can't be recorded
const VIDEO_TYPES = ['video/mp4;codecs=avc1,mp4a.40.2', 'video/mp4', 'video/webm;codecs=vp9,opus', 'video/webm;codecs=vp8,opus', 'video/webm'];
const INERT_IDS = ['toolbar', 'startButton', 'collab-session-bar'];

const now = () => (globalThis.performance ? performance.now() : Date.now());

export class ReplayEngine {
    /**
     * @param {object} device
     * @param {{header: object, project: Blob, ops: {t: number, op: object}[]}} recording  from readRecording
     * @param {{layers?: {apply(op, first): any, revert(effect): void}}} [options]
     *        layer actions (default: LayerActions over device.layerPanel)
     */
    constructor(device, recording, { layers } = {}) {
        this.device = device;
        this.header = recording.header;
        this.project = recording.project;
        this.ops = recording.ops.map(e => ({ t: e.t, op: unwire(e.op) }));
        this.layers = layers || new LayerActions(device, device.layerPanel, PLAYER_AUTHOR);
        this.sync = null;
        this.index = 0;             // operations applied
        this.time = 0;
        this.loaded = false;
        const last = this.ops.length ? this.ops[this.ops.length - 1].t : 0;
        this.duration = Math.max(this.header.duration || 0, last);
    }

    /** The initial state: the project, an empty undo log, no operation applied. */
    async load() {
        await this.device.loadStorageData(this.project);
        if (this.sync) {
            this.sync.reset();
        } else {
            this.sync = new SyncPeer(this.device, {
                apply: (op, first) => this.layers.apply(op, first),
                revert: (e) => this.layers.revert(e),
            }, PLAYER_AUTHOR);
        }
        this.index = 0;
        this.time = 0;
        this.loaded = true;
    }

    /** Applies the operations recorded at or before `t` not applied yet. @returns how many */
    advance(t) {
        const start = this.index;
        while (this.index < this.ops.length && this.ops[this.index].t <= t) {
            this.sync.applyNumbered(this.ops[this.index++].op);
        }
        this.time = Math.max(this.time, Math.min(t, this.duration));
        return this.index - start;
    }

    async seek(t) {
        t = Math.max(0, Math.min(this.duration, Number(t) || 0));
        if (!this.loaded || t < this.time) await this.load();
        this.advance(t);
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

export function formatTime(ms) {
    const s = Math.max(0, Math.floor(ms / 1000));
    const h = Math.floor(s / 3600), m = Math.floor(s / 60) % 60, ss = String(s % 60).padStart(2, '0');
    return h ? `${h}:${String(m).padStart(2, '0')}:${ss}` : `${m}:${ss}`;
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
        this._seekTarget = null;
        this._queue = Promise.resolve();
        this._export = null;        // {cancel}
        this._dragging = false;
        this._saved = null;         // what player mode replaced
    }

    get isOpen() { return !!this.engine; }
    get time() { return this.engine ? this.engine.time : 0; }
    get duration() { return this.engine ? this.engine.duration : 0; }
    get playing() { return this._playing; }
    get exporting() { return !!this._export; }

    /** Opens a recording file at its start, paused. Rejects with a readable error. */
    async open(blob, { id = null } = {}) {
        if (this.engine) this.close();
        const recording = await readRecording(blob);
        this.blob = blob;
        this.id = id;
        this.recording = recording;
        this._enterPlayerMode();
        const engine = new ReplayEngine(this.app.device, recording);
        try {
            await engine.seek(0);
        } catch (e) {
            engine.detach();
            this._leavePlayerMode();
            throw e;
        }
        this.engine = engine;
        if (recording.audio && typeof Audio !== 'undefined') {
            this.audioURL = URL.createObjectURL(recording.audio);
            this.audio = new Audio(this.audioURL);
            this.audio.preload = 'auto';
        }
        this._buildBar();
        this._render();
    }

    play() {
        if (!this.engine || this._playing || this._export) return;
        this._playing = true;
        this._queue = this._queue.then(async () => {
            if (!this._playing || !this.engine) return;
            if (this.engine.time >= this.duration) await this.engine.seek(0);
            this._wallBase = now() - this.engine.time;
            if (this.audio) {
                this.audio.currentTime = this.engine.time / 1000;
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
                if (this.audio) this.audio.currentTime = this.engine.time / 1000;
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
     * Plays the recording from the start in real time into a video (the canvas at 30 fps, with the
     * audio). Cancelled by cancelExport() (rejects with an AbortError).
     * @param {(fraction: number) => void} [onProgress]
     * @returns {Promise<Blob>}
     */
    async exportVideo(onProgress) {
        if (!this.engine) throw new Error('No recording is open.');
        if (this._export) throw new Error('A video is already being made.');
        const canvas = this.app.device.getCanvas();
        if (!canvas.captureStream || !globalThis.MediaRecorder) throw new Error('This browser cannot make videos.');
        this.pause();
        let cancelled = false;
        this._export = { cancel: () => { cancelled = true; } };
        this._render();
        await this._queue;

        const stream = canvas.captureStream(VIDEO_FPS);
        let el = null, actx = null;
        const chunks = [];
        let rec = null;
        try {
            if (this.recording.audio) {
                el = new Audio(this.audioURL);
                actx = new (globalThis.AudioContext || globalThis.webkitAudioContext)();
                const dst = actx.createMediaStreamDestination();
                actx.createMediaElementSource(el).connect(dst);     // into the video only, not the speakers
                for (const track of dst.stream.getAudioTracks()) stream.addTrack(track);
            }
            const type = pickVideoType();
            rec = new MediaRecorder(stream, type ? { mimeType: type } : undefined);
            rec.ondataavailable = (e) => { if (e.data && e.data.size) chunks.push(e.data); };
            await this.engine.seek(0);
            this._render();
            rec.start(1000);
            let base = now();
            if (el) await el.play().catch(() => {});
            const duration = this.duration;
            await new Promise((resolve) => {
                const step = () => {
                    if (cancelled || !this.engine) { resolve(); return; }
                    let t;
                    if (el && !el.paused && !el.ended) {
                        t = el.currentTime * 1000;
                        base = now() - t;
                    } else {
                        t = now() - base;
                    }
                    t = Math.min(t, duration);
                    this.engine.advance(t);
                    onProgress?.(duration ? t / duration : 1);
                    this._render();
                    if (t >= duration) setTimeout(resolve, 250);    // the last frame reaches the video
                    else setTimeout(step, 1000 / VIDEO_FPS);
                };
                step();
            });
            await new Promise((resolve) => {
                rec.onstop = resolve;
                rec.onerror = resolve;
                rec.stop();
            });
        } finally {
            if (rec && rec.state !== 'inactive') rec.stop();
            for (const track of stream.getTracks()) track.stop();
            if (el) el.pause();
            if (actx) actx.close().catch(() => {});
            this._export = null;
            this._render();
        }
        if (cancelled) throw new DOMException('The video was cancelled.', 'AbortError');
        return new Blob(chunks, { type: (rec && rec.mimeType) || 'video/webm' });
    }

    cancelExport() {
        if (this._export) this._export.cancel();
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
            const t = a.currentTime * 1000;
            this._wallBase = now() - t;
            return t;
        }
        return now() - this._wallBase;
    }

    _tick() {
        if (!this._playing || !this.engine) return;
        if (!this._seeks) {
            const t = Math.min(this._clock(), this.duration);
            this.engine.advance(t);
            if (t >= this.duration) {
                this.pause();
                this.onEnd?.();
                return;
            }
            this._render();
        }
        this._schedule();
    }

    _enterPlayerMode() {
        const device = this.app.device, lp = device.layerPanel;
        this._saved = { history: lp.history };
        lp.history = NO_HISTORY;            // layer actions applied by the player are not undoable
        device.setInputCallback(() => {});  // no strokes, no eyedropper
        const frame = document.getElementById('mainframe');
        if (frame) frame.classList.add('player-mode');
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
        const frame = document.getElementById('mainframe');
        if (frame) frame.classList.remove('player-mode');
        for (const id of INERT_IDS) {
            const el = document.getElementById(id);
            if (el && el.removeAttribute) el.removeAttribute('inert');
        }
    }

    _exit() {
        const device = this.app.device;
        if (this.audio) {
            this.audio.pause();
            this.audio.removeAttribute?.('src');
        }
        if (this.audioURL) URL.revokeObjectURL(this.audioURL);
        this.audio = null;
        this.audioURL = '';
        this.engine.detach();
        this.engine = null;
        this.recording = null;
        this.blob = null;
        this._seekTarget = null;
        this._leavePlayerMode();
        if (this.el && this.el.bar.parentNode) this.el.bar.parentNode.removeChild(this.el.bar);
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
        const fork = this._button('player-fork', 'player-text-btn player-text-btn-primary', 'Make a painting from here', 'Make a painting from here');
        const exp = this._button('player-export', 'player-text-btn', 'Export video', 'Export video');
        const close = this._button('player-close', 'player-icon-btn player-close', 'Close the recording', '×');
        for (const e of [play, slider, time, fork, exp, close]) bar.appendChild(e);
        this.el = { bar, play, slider, time, fork, exp, close };

        play.addEventListener('click', () => { if (this._playing) this.pause(); else this.play(); });
        slider.addEventListener('pointerdown', () => { this._dragging = true; });
        const release = () => { this._dragging = false; };
        slider.addEventListener('pointerup', release);
        slider.addEventListener('pointercancel', release);
        slider.addEventListener('input', () => this.seek(Number(slider.value)));
        slider.addEventListener('change', () => { release(); this.seek(Number(slider.value)); });
        fork.addEventListener('click', () => { this.forkHere(); });
        exp.addEventListener('click', () => { if (this._export) this.cancelExport(); else this.exportAndSave(); });
        close.addEventListener('click', () => this.close());

        (document.getElementById('mainframe') || document.body).appendChild(bar);
    }

    /** Export video from the bar: makes the video, then downloads it. */
    async exportAndSave() {
        if (!this.engine || this._export) return;
        const name = ((this.recording && this.recording.header.name) || 'recording').replace(/[\\/:*?"<>|]+/g, '_');
        try {
            const blob = await this.exportVideo((f) => {
                if (this.el) this.el.time.textContent = 'Making the video… ' + Math.round(f * 100) + '%';
            });
            utils.saveAs(blob, name + (/mp4/.test(blob.type) ? '.mp4' : '.webm'));
        } catch (e) {
            if (e && e.name === 'AbortError') toast('The video was cancelled.');
            else toast(describeError(e), { kind: 'error' });
        }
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
    }
}
