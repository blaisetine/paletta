/* Copyright 2014, Blaise Tine. */

import { matrix } from '../matrix.js';

// Pointing during a session (spec §7): the Point tool shows the other person a large dot in your
// colour while you press, and a small ring follows your brush while you paint or hover with a mouse.
//
// Packets go over the live channel (unordered, no retransmits), little-endian:
//   dot / ring: kind u8 (1 dot, 2 ring) | seq u16 | x f32 | y f32 | size u16   (13 bytes, canvas px)
//   clear:      kind u8 (3)             | seq u16                              (3 bytes)
// The receiver drops packets older than the newest it has seen, so a late dot cannot outlive the
// clear that followed it. A clear is sent twice, as a lost one would leave the dot up.

const KIND_DOT = 1, KIND_RING = 2, KIND_CLEAR = 3;
const KIND_NAMES = { [KIND_DOT]: 'dot', [KIND_RING]: 'ring', [KIND_CLEAR]: 'clear' };
const POINT_BYTES = 13, CLEAR_BYTES = 3;

const SEND_INTERVAL_MS = 34;        // dots and rings: at most 30 a second, always the latest position
const CLEAR_REPEAT_MS = 120;        // the second copy of a clear
const SEQ_RESET_MS = 2000;          // after a silence, any seq is accepted (the sender may have restarted)

const DOT_RADIUS = 14;              // CSS px
const DOT_FADE_MS = 2000;           // after the release
const DOT_STALE_MS = 3000;          // a held dot is refreshed every DOT_HEARTBEAT_MS; without it, it fades
const DOT_HEARTBEAT_MS = 1000;
const RING_LIFE_MS = 300;           // after its last update
const OVERLAY_Z = 2;                // above the painting and #view-info (1), below panels (3+) and the toolbar (20)

/** One packet as bytes. `kind` is 'dot', 'ring' or 'clear'. */
export function encodePointer(kind, seq, x, y, size) {
    const code = kind === 'dot' ? KIND_DOT : kind === 'ring' ? KIND_RING : KIND_CLEAR;
    const buf = new ArrayBuffer(code === KIND_CLEAR ? CLEAR_BYTES : POINT_BYTES);
    const dv = new DataView(buf);
    dv.setUint8(0, code);
    dv.setUint16(1, seq & 0xffff, true);
    if (code !== KIND_CLEAR) {
        dv.setFloat32(3, x, true);
        dv.setFloat32(7, y, true);
        dv.setUint16(11, Math.max(0, Math.min(0xffff, Math.round(size || 0))), true);
    }
    return buf;
}

/** {kind, seq, x, y, size}, or null for anything malformed. */
export function decodePointer(data) {
    let buf = data;
    if (ArrayBuffer.isView(data)) buf = data.buffer.slice(data.byteOffset, data.byteOffset + data.byteLength);
    if (!(buf instanceof ArrayBuffer) || buf.byteLength < 1) return null;
    const dv = new DataView(buf);
    const kind = KIND_NAMES[dv.getUint8(0)];
    if (!kind) return null;
    if (kind === 'clear') {
        return buf.byteLength === CLEAR_BYTES ? { kind, seq: dv.getUint16(1, true), x: 0, y: 0, size: 0 } : null;
    }
    if (buf.byteLength !== POINT_BYTES) return null;
    const x = dv.getFloat32(3, true), y = dv.getFloat32(7, true);
    if (!Number.isFinite(x) || !Number.isFinite(y)) return null;
    return { kind, seq: dv.getUint16(1, true), x, y, size: dv.getUint16(11, true) };
}

export class PointerChannel {
    constructor(peer) {
        this._peer = peer;
        this.onremote = null;
        this._seq = 0;
        this._pending = null;           // the latest dot or ring not yet sent
        this._timer = 0;
        this._lastSent = -Infinity;
        this._clearTimer = 0;
        this._rxSeq = -1;
        this._rxTime = 0;
        peer.onlive = (buf) => this._receive(buf);
    }

    sendDot(x, y) { this._queue('dot', x, y, 0); }
    sendRing(x, y, size) { this._queue('ring', x, y, size); }

    sendClear() {
        this._cancelPending();
        this._cancelClearRepeat();
        const buf = encodePointer('clear', this._nextSeq());
        this._peer.sendLive(buf);
        this._clearTimer = setTimeout(() => { this._clearTimer = 0; this._peer.sendLive(buf); }, CLEAR_REPEAT_MS);
    }

    destroy() {
        this._cancelPending();
        this._cancelClearRepeat();
        this._peer.onlive = null;
        this.onremote = null;
    }

    _nextSeq() {
        this._seq = (this._seq + 1) & 0xffff;
        return this._seq;
    }

    _queue(kind, x, y, size) {
        if (!Number.isFinite(x) || !Number.isFinite(y)) return;
        this._cancelClearRepeat();
        this._pending = { kind, x, y, size };
        if (this._timer) return;
        const wait = this._lastSent + SEND_INTERVAL_MS - Date.now();
        if (wait <= 0) {
            this._flush();
        } else {
            this._timer = setTimeout(() => { this._timer = 0; this._flush(); }, wait);
        }
    }

    _flush() {
        const p = this._pending;
        this._pending = null;
        if (!p) return;
        this._lastSent = Date.now();
        this._peer.sendLive(encodePointer(p.kind, this._nextSeq(), p.x, p.y, p.size));
    }

    _cancelPending() {
        if (this._timer) clearTimeout(this._timer);
        this._timer = 0;
        this._pending = null;
    }

    _cancelClearRepeat() {
        if (this._clearTimer) clearTimeout(this._clearTimer);
        this._clearTimer = 0;
    }

    _receive(data) {
        const msg = decodePointer(data);
        if (!msg) return;
        const now = Date.now();
        if (this._rxSeq >= 0 && now - this._rxTime < SEQ_RESET_MS) {
            const ahead = (msg.seq - this._rxSeq) & 0xffff;
            if (ahead === 0 || ahead >= 0x8000) return;     // a duplicate or older than what is shown
        }
        this._rxSeq = msg.seq;
        this._rxTime = now;
        if (this.onremote) this.onremote({ kind: msg.kind, x: msg.x, y: msg.y, size: msg.size });
    }
}

// The other person's dot and ring, drawn over the painting in a full-window canvas. Positions are
// canvas px, mapped to the page on every frame, so zoom, pan and rotation are followed.
export class PointerOverlay {
    constructor(device) {
        this._device = device;
        this._dot = null;               // {x, y, color, name, t, releasedAt}
        this._ring = null;              // {x, y, size, color, t}
        this._raf = 0;
        this._w = 0; this._h = 0; this._dpr = 0;

        const el = document.createElement('canvas');
        el.className = 'pointer-overlay';
        el.setAttribute('aria-hidden', 'true');
        el.style.cssText = 'position:fixed;left:0;top:0;pointer-events:none;z-index:' + OVERLAY_Z;
        // a sibling of the painting, so it stacks with the panels and the toolbar
        const anchor = device.canvas;
        anchor.parentNode.insertBefore(el, anchor.nextSibling);
        this._el = el;
        this._ctx = el.getContext('2d');

        this._onResize = () => { this._resize(); this._draw(performance.now()); };
        window.addEventListener('resize', this._onResize, false);
        this._frame = () => {
            this._raf = 0;
            this._draw(performance.now());
            if (this._dot || this._ring) this._raf = requestAnimationFrame(this._frame);
        };
        this._resize();
    }

    /** kind 'dot' | 'ring' | 'clear' ('clear' releases: the dot fades, the ring goes). */
    show(kind, x, y, size, color, name) {
        const now = performance.now();
        if (kind === 'dot') {
            this._dot = { x, y, color, name: name || '', t: now, releasedAt: 0 };
        } else if (kind === 'ring') {
            this._ring = { x, y, size, color, t: now };
        } else {
            if (this._dot && !this._dot.releasedAt) this._dot.releasedAt = now;
            this._ring = null;
        }
        if (!this._raf) this._raf = requestAnimationFrame(this._frame);
    }

    /** Removes everything at once (session ended, connection lost). */
    clear() {
        this._dot = null;
        this._ring = null;
        this._draw(performance.now());
    }

    destroy() {
        if (this._raf) cancelAnimationFrame(this._raf);
        this._raf = 0;
        window.removeEventListener('resize', this._onResize, false);
        this._el.remove();
        this._dot = this._ring = null;
    }

    _resize() {
        const w = window.innerWidth, h = window.innerHeight, dpr = window.devicePixelRatio || 1;
        if (w === this._w && h === this._h && dpr === this._dpr) return;
        this._w = w; this._h = h; this._dpr = dpr;
        this._el.width = Math.round(w * dpr);
        this._el.height = Math.round(h * dpr);
        this._el.style.width = w + 'px';
        this._el.style.height = h + 'px';
    }

    _draw(now) {
        this._resize();
        const ctx = this._ctx, dpr = this._dpr;
        ctx.setTransform(1, 0, 0, 1, 0, 0);
        ctx.clearRect(0, 0, this._el.width, this._el.height);

        const dot = this._dot;
        if (dot && !dot.releasedAt && now - dot.t > DOT_STALE_MS) dot.releasedAt = now;
        if (dot && dot.releasedAt && now - dot.releasedAt >= DOT_FADE_MS) this._dot = null;
        if (this._ring && now - this._ring.t > RING_LIFE_MS) this._ring = null;
        if (!this._dot && !this._ring) return;

        const m = matrix.fromElement(this._device.canvas);
        const scale = Math.sqrt(Math.abs(m.a * m.d - m.b * m.c));
        ctx.setTransform(dpr, 0, 0, dpr, 0, 0);

        const ring = this._ring;
        if (ring) {
            const p = m.transformPoint(ring.x - 0.5, ring.y - 0.5);
            const r = Math.max(2, ring.size * scale / 2);
            ctx.globalAlpha = 1;
            ctx.beginPath();
            ctx.arc(p.x, p.y, r, 0, Math.PI * 2);
            ctx.lineWidth = 3.5;
            ctx.strokeStyle = 'rgba(0,0,0,0.35)';
            ctx.stroke();
            ctx.lineWidth = 1.75;
            ctx.strokeStyle = ring.color;
            ctx.stroke();
        }

        if (this._dot) {
            const d = this._dot;
            const p = m.transformPoint(d.x - 0.5, d.y - 0.5);
            ctx.globalAlpha = d.releasedAt ? Math.max(0, 1 - (now - d.releasedAt) / DOT_FADE_MS) : 1;
            ctx.beginPath();
            ctx.arc(p.x, p.y, DOT_RADIUS, 0, Math.PI * 2);
            ctx.fillStyle = d.color;
            ctx.fill();
            ctx.lineWidth = 2;
            ctx.strokeStyle = 'rgba(255,255,255,0.9)';
            ctx.stroke();
            if (d.name) {
                ctx.font = '600 13px system-ui, -apple-system, sans-serif';
                const tw = ctx.measureText(d.name).width;
                const lx = p.x + DOT_RADIUS + 6, ly = p.y - 11, lw = tw + 14, lh = 22;
                ctx.beginPath();
                if (ctx.roundRect) ctx.roundRect(lx, ly, lw, lh, lh / 2);
                else ctx.rect(lx, ly, lw, lh);
                ctx.fillStyle = d.color;
                ctx.fill();
                ctx.fillStyle = '#fff';
                ctx.textBaseline = 'middle';
                ctx.fillText(d.name, lx + 7, ly + lh / 2 + 0.5);
            }
        }
        ctx.globalAlpha = 1;
    }
}

// The device's stated brush size (canvas px) for the paint tools with a size, else 0.
const TOOL_WIDTH = { 0: 'brushWidth', 1: 'pencilWidth', 2: 'eraserWidth', 5: 'knifeWidth' };   // PaintTool values

function localBrushSize(device) {
    const field = TOOL_WIDTH[device.paintTool];
    return field ? device[field] || 0 : 0;
}

// The Point tool. While enabled, a press on the painting (#canvas or the #stage behind it) paints
// nothing: its pointer events are stopped in the window's capture phase, before app.touch's
// listeners (document capture, then the elements), and a dot follows it until release. A mouse
// hovering over the painting sends a ring of the brush size, whether or not Point is on; hover
// events are never stopped.
export class PointMode {
    constructor(device, channel) {
        this._device = device;
        this._channel = channel;
        this._enabled = false;
        this._pressId = null;           // the pointer that moves the dot
        this._blocked = new Set();      // every pointer whose press was kept from the painting
        this._last = null;              // the dot's last position
        this._heartbeat = 0;
        this._hovering = false;

        this._onDown = (e) => this.__down(e);
        this._onMove = (e) => this.__move(e);
        this._onUp = (e) => this.__up(e);
        this._onBlur = () => this.__releaseAll();
        this._listeners = [['pointerdown', this._onDown], ['pointermove', this._onMove],
                           ['pointerup', this._onUp], ['pointercancel', this._onUp]];
        for (const [type, fn] of this._listeners) window.addEventListener(type, fn, { capture: true, passive: false });
        window.addEventListener('blur', this._onBlur, false);
    }

    get enabled() { return this._enabled; }

    set enabled(value) {
        value = !!value;
        if (value === this._enabled) return;
        this._enabled = value;
        if (!value && this._pressId !== null) this.__release();   // the press's remaining events stay blocked
        const cursor = value ? 'pointer' : '';
        this._device.canvas.style.cursor = cursor;
        if (this._device.stage) this._device.stage.style.cursor = cursor;
    }

    destroy() {
        this.enabled = false;
        this.__releaseAll();
        if (this._hovering) this._channel.sendClear();
        this._hovering = false;
        for (const [type, fn] of this._listeners) window.removeEventListener(type, fn, { capture: true });
        window.removeEventListener('blur', this._onBlur, false);
    }

    __inPainting(target) {
        if (!target || typeof target.nodeType !== 'number') return false;
        const { canvas, stage } = this._device;
        return canvas.contains(target) || (!!stage && stage.contains(target));
    }

    __block(e) {
        e.stopPropagation();
        e.preventDefault();
    }

    __down(e) {
        if (!this._enabled || !this.__inPainting(e.target)) return;
        this.__block(e);
        this._blocked.add(e.pointerId);
        if (this._pressId !== null) return;     // a second finger: ignored, but not painted with either
        this._pressId = e.pointerId;
        this.__clearHover();
        this.__dot(e.pageX, e.pageY);
        this._heartbeat = setInterval(() => {
            if (this._last) this._channel.sendDot(this._last.x, this._last.y);
        }, DOT_HEARTBEAT_MS);
    }

    __move(e) {
        if (this._blocked.has(e.pointerId)) {
            this.__block(e);
            if (e.buttons === 0 && e.pointerType !== 'touch') {
                this.__up(e);                   // its pointerup was lost (released outside the window)
            } else if (e.pointerId === this._pressId) {
                this.__dot(e.pageX, e.pageY);
            }
            return;
        }
        if (e.pointerType !== 'mouse' || e.buttons !== 0 || this._pressId !== null) return;
        const size = localBrushSize(this._device);
        if (size > 0 && this.__inPainting(e.target)) {
            const c = this._device.toCanvasCoords(e.pageX, e.pageY);
            const { canvasWidth: w, canvasHeight: h } = this._device;
            if (c.x >= 0 && c.y >= 0 && c.x <= w && c.y <= h) {
                this._channel.sendRing(c.x, c.y, size);
                this._hovering = true;
                return;
            }
        }
        this.__clearHover();
    }

    __up(e) {
        if (!this._blocked.has(e.pointerId)) return;
        this.__block(e);
        this._blocked.delete(e.pointerId);
        if (e.pointerId === this._pressId) this.__release();
    }

    __dot(pageX, pageY) {
        const c = this._device.toCanvasCoords(pageX, pageY);
        this._last = { x: c.x, y: c.y };
        this._channel.sendDot(c.x, c.y);
    }

    __release() {
        this._pressId = null;
        this._last = null;
        if (this._heartbeat) clearInterval(this._heartbeat);
        this._heartbeat = 0;
        this._channel.sendClear();
    }

    __releaseAll() {
        if (this._pressId !== null) this.__release();
        this._blocked.clear();
    }

    __clearHover() {
        if (!this._hovering) return;
        this._hovering = false;
        this._channel.sendClear();
    }
}
