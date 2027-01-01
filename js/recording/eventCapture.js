// What the painter did while a recording runs, beside what the canvas recorded: the view, the toolbar
// and the raw input. A player shows the first two (to teach the process); a test replays the input
// through the app and compares the painting it makes with the recorded one.
//
// Events are arrays [t, kind, …], t in ms (performance.now() until stop(), since the recording's start after):
//   [t, 'v', s, r, cx, cy, vw, vh, tx, ty, fit]   the view: scale, rotation (rad), the canvas centre on the window, the
//        window (CSS px), the transform's own translation and whether it is the automatic fit (1) or the painter's (0)
//   [t, 'u', action, …values]        the toolbar and the brush:
//        'tool' paintTool · 'color' rgb · 'size' paintTool size · 'opacity' paintTool opacity · 'mixing' mode ·
//        'blending' percent · 'autoClean' on · 'pressureSize' paintTool percent · 'grain' paintTool percent · 'edge' paintTool percent ·
//        'clean' · 'preset' paintTool id: a brush or pencil
//        preset picked · 'presetReset' paintTool id: a preset back to its defaults · 'presetsReset': every preset
//        (Reset settings). The values a preset sets (size, opacity…) follow its event, at the same time. · 'layer' index · 'tap' buttonId · 'open' buttonId · 'close' buttonId ·
//        'toolbar' visible · 'scroll' the toolbar's scroll offset (px) · 'touch' panel x y phase: a finger (or the
//        pen, the mouse) on an open panel, panel its toolbar buttonId, x, y from its top left (CSS px), phase 0 down,
//        1 move, 2 up · 'popup' kind index: the layer panel's 'blend' or 'opacity' popup for a layer, or none (null)
//        · 'pick' h s v: the colour panel showing a colour (a drag on the wheel previews it, 'color' comes when
//        the finger lifts) · 'slide' percent: its opacity slider · 'layerScroll' the layer list's scroll offset (px)
//        · 'popoverScroll' the size panel's own scroll offset (px): a short window scrolls its presets and details.
//        'open' 'toolPopover' comes with the tool it shows, and its scroll then.
//   [t, 'p', type, id, pointerType, x, y, pressure, tiltX, tiltY, buttons]
//        a pointer sample (each coalesced one): type 0 down, 1 move, 2 up, 3 cancel; pointerType 0 mouse, 1 pen,
//        2 touch; x, y on the window (CSS px). Moves with no button down (hovering) are left out. The values
//        are kept exactly as the browser gave them (and the view's): a replay must paint the same pixels.
//   [t, 'c', x, y, detail, mods]     a click the browser made from a press (not a script's, not a key's: those come again)
//   [t, 'k', type, key, code, mods]   a key: type 0 down, 1 up; mods 1 shift, 2 ctrl, 4 alt, 8 meta. Not typed text.
//   [t, 'w', x, y, dx, dy, mode, mods]   a wheel turn
//
// The capture wraps a few methods of the app's own objects for its duration and puts them back at stop.
// The events are kept in an EventLog: the pointer samples as columns of numbers, not an array each.

import { rgba2bgra } from '../utils.js';
import { EventLog } from './eventLog.js';

const VIEW_EVERY_MS = 33;           // a view gesture is kept at about 30 per second, and its end
const MERGE_MS = 33;                // a value dragged (a colour, a size) keeps its last value per interval
const POINTER_TYPES = { mouse: 0, pen: 1, touch: 2 };
const POINTER_KINDS = { pointerdown: 0, pointermove: 1, pointerup: 2, pointercancel: 3 };
const MERGED = new Set(['color', 'pick', 'size', 'opacity', 'blending', 'pressureSize', 'grain', 'edge', 'scroll', 'slide', 'layerScroll',
                        'popoverScroll', 'touch']);
const PER_TOOL = new Set(['size', 'opacity', 'pressureSize', 'grain', 'edge']);     // merged only with a value for the same tool

const now = () => performance.now();
const mods = (e) => (e.shiftKey ? 1 : 0) | (e.ctrlKey ? 2 : 0) | (e.altKey ? 4 : 0) | (e.metaKey ? 8 : 0);

function editable(el) {
    if (!el || el.nodeType !== 1) return false;
    if (el.isContentEditable) return true;
    const tag = el.tagName;
    if (tag === 'TEXTAREA' || tag === 'SELECT') return true;
    return tag === 'INPUT' && !/^(button|checkbox|radio|range|color|submit|reset)$/i.test(el.type || '');
}

/** The view of `device` as an event (canvas centre on the window, the window's size). */
export function viewEvent(device, t, tf = device.cvTransform, fit = device.viewIsFit) {
    if (!tf) return null;
    return [t, 'v', tf.s, tf.r, tf.tx + device.canvasWidth / 2, tf.ty + device.canvasHeight / 2,
            window.innerWidth, window.innerHeight, tf.tx, tf.ty, fit ? 1 : 0];
}

/** The brush and toolbar state a player starts from. */
export function uiState(app) {
    const d = app.device, tb = app.toolbar;
    const active = d.layerPanel && d.layerPanel.doc ? d.layerPanel.doc.activeIndex : -1;
    return {
        tool: tb.paintTool,
        color: rgba2bgra(d.brushColor) & 0xffffff,
        sizes: Array.from(d.toolSizes || [], (v) => (v === undefined ? null : v)),
        opacities: Array.from(d.toolOpacity || [], (v) => (v === undefined ? null : v)),
        mixing: d.mixing,
        blending: Math.round((d.loading || 0) * 1000 / 0x10000) / 10,
        autoClean: !!d.autoClean,
        presets: app.presets ? app.presets.toJSON() : null,    // what each preset holds, and the one picked per tool
        layer: active,
        toolbar: !!tb.__visible,
        order: typeof tb.__order === 'function' ? tb.__order() : null,     // where its buttons are, for a replay
        scroll: tb.pageSlider ? tb.pageSlider.scrollOffset : 0,
    };
}

export class EventCapture {
    /** @param {any} app */
    constructor(app) {
        this.app = app;
        this.log = new EventLog();
        this._undo = [];            // fns putting back what start() changed, in reverse order
        this._view = null;          // a view not written yet: {t, tf}
        this._viewAt = -Infinity;
        this._viewTimer = 0;
        this.started = 0;
        this._at = null;            // the time of the events being made (see _together), else now
        this.state = null;
        this.viewport = null;
        this._merge = new Map();    // action → its last event, while a value dragged may still go into it
        this._touches = new Map();  // pointerId → {el, id}: a press that began on a panel
    }

    get running() { return this._undo.length > 0; }

    /** The events as arrays [t, kind, …] (in arrival order while running, in time order after stop). */
    get events() { return this.log.toArray(); }

    start() {
        if (this.running) return;
        const app = this.app, d = app.device, tb = app.toolbar, self = this;
        this.log = new EventLog();
        this._merge = new Map();
        this._touches = new Map();
        this.started = now();
        this.state = uiState(app);
        this.viewport = { w: window.innerWidth, h: window.innerHeight, dpr: window.devicePixelRatio || 1 };
        const v = viewEvent(d, this.started);
        if (v) this.log.push(v);

        this._wrap(d, 'updateTransform', (orig) => function (tf) {
            const r = orig.apply(this, arguments);
            self._viewChanged(tf, this.viewIsFit);
            return r;
        });
        this._wrap(tb, 'selectPaintTool', (orig) => function (tool) {
            if (this.paintTool != tool) self.ui('tool', tool);
            return orig.apply(this, arguments);
        });
        this._wrap(tb, 'onWidgetClick', (orig) => function (event) {
            const w = this.__widgetFromElement(event.target);
            const was = w && w.opened;
            if (w) self.ui('tap', w.buttonId);
            const r = orig.apply(this, arguments);
            if (w && !was && w.opened) self.ui('open', w.buttonId);
            return r;
        });
        this._wrap(tb, '__close', (orig) => function (widget) {
            if (widget && widget.opened) self.ui('close', widget.buttonId);
            return orig.apply(this, arguments);
        });
        this._wrap(tb, 'toggle', (orig) => function () {
            const r = orig.apply(this, arguments);
            self.ui('toolbar', !!this.__visible);
            return r;
        });
        this._wrap(d, 'setBrushColor', (orig) => function (color) {
            self.ui('color', color & 0xffffff);
            return orig.apply(this, arguments);
        });
        this._wrap(d, 'setBrushSize', (orig) => function (tool, size) {
            self.ui('size', tool, size);
            return orig.apply(this, arguments);
        });
        this._wrap(d, 'setBrushOpacity', (orig) => function (opacity, tool) {
            self.ui('opacity', tool === undefined ? this.paintTool : tool, opacity);
            return orig.apply(this, arguments);
        });
        this._wrap(d, 'setMixing', (orig) => function (mode) {
            self.ui('mixing', mode == 'light' ? 'light' : 'paint');
            return orig.apply(this, arguments);
        });
        this._wrap(d, 'setBlending', (orig) => function (percent) {
            self.ui('blending', percent);
            return orig.apply(this, arguments);
        });
        this._wrap(d, 'setAutoClean', (orig) => function (on) {
            self.ui('autoClean', !!on);
            return orig.apply(this, arguments);
        });
        this._wrap(d, 'setPressureSize', (orig) => function (tool, percent) {
            self.ui('pressureSize', tool, percent);
            return orig.apply(this, arguments);
        });
        this._wrap(d, 'setGrain', (orig) => function (tool, percent) {
            self.ui('grain', tool, percent);
            return orig.apply(this, arguments);
        });
        this._wrap(d, 'setEdge', (orig) => function (tool, percent) {
            self.ui('edge', tool, percent);
            return orig.apply(this, arguments);
        });
        this._wrap(d, 'cleanBrush', (orig) => function () {
            self.ui('clean');
            return orig.apply(this, arguments);
        });
        if (app.presets) {
            this._wrap(app.presets, 'select', (orig) => function (tool, id) {
                if (!this.preset(tool, id)) return orig.apply(this, arguments);
                return self._together(['preset', tool, id], () => orig.apply(this, arguments));
            });
            this._wrap(app.presets, 'reset', (orig) => function (tool, id = this.selected[tool]) {
                if (!this.preset(tool, id)) return orig.apply(this, arguments);
                return self._together(['presetReset', tool, id], () => orig.apply(this, arguments));
            });
            this._wrap(app.presets, 'resetAll', (orig) => function () {
                return self._together(['presetsReset'], () => orig.apply(this, arguments));
            });
        }
        if (d.layerPanel) {
            this._wrap(d.layerPanel, 'setActiveLayer', (orig) => function (index) {
                self.ui('layer', index);
                return orig.apply(this, arguments);
            });
        }
        this._wrap(app.colorPicker, '__updateRGBControls', (orig) => function () {
            const hsv = this.colorHSV;
            if (hsv) self.ui('pick', hsv.h, hsv.s, hsv.v);
            return orig.apply(this, arguments);
        });
        const lp = d.layerPanel;
        if (lp) {
            this._wrap(lp, '__openPopup', (orig) => function (popup, index) {
                const r = orig.apply(this, arguments);
                self.ui('popup', popup === this.blendPopup ? 'blend' : 'opacity', index);
                return r;
            });
            this._wrap(lp, 'closePopup', (orig) => function () {
                if (this.popup) self.ui('popup', null);
                return orig.apply(this, arguments);
            });
            this._wrap(lp, '__renderOpacitySlider', (orig) => function (opacity) {
                self.ui('slide', (opacity * 100 + 0x8000) >> 16);
                return orig.apply(this, arguments);
            });
            if (lp.pageSlider) {
                this._wrap(lp.pageSlider, '__setScroll', (orig) => function (offset) {
                    const before = this.scrollOffset;
                    const r = orig.apply(this, arguments);
                    if (this.scrollOffset !== before) self.ui('layerScroll', this.scrollOffset);
                    return r;
                });
            }
        }
        if (tb.pageSlider) {
            this._wrap(tb.pageSlider, '__setScroll', (orig) => function (offset) {
                const before = this.scrollOffset;
                const r = orig.apply(this, arguments);
                if (this.scrollOffset !== before) self.ui('scroll', this.scrollOffset);
                return r;
            });
        }
        if (app.toolPopover) {
            const pop = app.toolPopover, body = pop.body;
            const scrolled = () => self.ui('popoverScroll', Math.round(body.scrollTop));
            this._wrap(pop, 'open', (orig) => function (tool) {
                const was = this.isOpen, before = this.paintTool;
                const r = orig.apply(this, arguments);
                if (this.isOpen && (!was || this.paintTool !== before)) {
                    self.ui('open', 'toolPopover', this.paintTool);
                    if (body) scrolled();
                }
                return r;
            });
            if (body) this._listen('scroll', (e) => { if (e.target === body) scrolled(); });
        }

        this._listen('pointerdown', (e) => this._pointer(e));
        this._listen('pointermove', (e) => this._pointer(e));
        this._listen('pointerup', (e) => this._pointer(e));
        this._listen('pointercancel', (e) => this._pointer(e));
        this._listen('click', (e) => { if (e.detail > 0) this._push([e.timeStamp || now(), 'c', e.clientX, e.clientY, e.detail, mods(e)]); });
        this._listen('keydown', (e) => this._key(e, 0));
        this._listen('keyup', (e) => this._key(e, 1));
        this._listen('wheel', (e) => this._push([e.timeStamp || now(), 'w', e.clientX, e.clientY,
                                                 e.deltaX, e.deltaY, e.deltaMode, mods(e)]));
    }

    /**
     * Ends the capture and puts the app back. @param {number} [t0] the recording's start (performance.now()):
     * the events' times become ms since it (earlier ones at 0). @returns the events, in time order
     */
    stop(t0 = this.started) {
        return this.stopLog(t0).toArray();
    }

    /** stop(), the events left in their EventLog (what a recording file encodes, without an array per sample). */
    stopLog(t0 = this.started) {
        if (!this.running) return this.log;
        this._flushView();
        while (this._undo.length) this._undo.pop()();
        this.log.finish(t0);
        return this.log;
    }

    /**
     * A toolbar or brush event now. A value dragged goes into its event from less than MERGE_MS before (the
     * pointer samples and other events in between notwithstanding), so it is kept about 30 times a second.
     */
    ui(action, ...values) {
        const t = this._at ?? now(), last = this._merge.get(action);
        if (last && t - last[0] < MERGE_MS && this._merges(action, last, values)) {
            last.length = 3;
            last.push(...values);
            return;
        }
        const e = [t, 'u', action, ...values];
        if (MERGED.has(action)) this._merge.set(action, e);
        this._push(e);
    }

    /**
     * `action` now, then what fn() makes, at the same time: a preset's values come with its event (a player
     * names the preset, not its values). Values dragged before or after are not merged into them.
     */
    _together(action, fn) {
        this._merge.clear();
        this._at = now();
        this.ui(...action);
        try {
            return fn();
        } finally {
            this._at = null;
            this._merge.clear();
        }
    }

    _merges(action, last, values) {
        if (PER_TOOL.has(action)) return last[3] === values[0];
        if (action === 'touch') return last[3] === values[0] && last[6] === 1 && values[3] === 1;  // moves on one panel
        return true;
    }

    // ── internals ────────────────────────────────────────────────────────────

    _push(e) {
        this.log.push(e);
    }

    _wrap(obj, name, make) {
        if (!obj || typeof obj[name] !== 'function') return;
        const own = Object.prototype.hasOwnProperty.call(obj, name), prev = obj[name];
        obj[name] = make(prev);
        this._undo.push(() => { if (own) obj[name] = prev; else delete obj[name]; });
    }

    _listen(type, fn) {
        const opts = { capture: true, passive: true };
        window.addEventListener(type, fn, opts);
        this._undo.push(() => window.removeEventListener(type, fn, opts));
    }

    _viewChanged(tf, fit) {
        this._view = { t: now(), tf: { s: tf.s, r: tf.r, tx: tf.tx, ty: tf.ty }, fit };
        const wait = this._viewAt + VIEW_EVERY_MS - this._view.t;
        if (wait <= 0) {
            this._flushView();
        } else if (!this._viewTimer) {
            this._viewTimer = setTimeout(() => { this._viewTimer = 0; this._flushView(); }, wait);
        }
    }

    _flushView() {
        if (this._viewTimer) clearTimeout(this._viewTimer);
        this._viewTimer = 0;
        const v = this._view;
        this._view = null;
        if (!v) return;
        this._viewAt = v.t;
        const e = viewEvent(this.app.device, v.t, v.tf, v.fit);
        if (e) this._push(e);
    }

    _pointer(e) {
        const type = POINTER_KINDS[e.type];
        if (type === 1 && !e.buttons) return;
        this._panelTouch(e, type);
        const pt = POINTER_TYPES[e.pointerType] ?? 0;
        const samples = (type === 1 && e.getCoalescedEvents) ? e.getCoalescedEvents() : [];
        for (const s of samples.length ? samples : [e]) {
            this.log.pointer(s.timeStamp || e.timeStamp || now(), type, e.pointerId, pt, s.clientX, s.clientY,
                             s.pressure || 0, s.tiltX || 0, s.tiltY || 0, e.buttons);
        }
    }

    /** A press on an open panel, and its moves until it lifts: where, on the panel, for a player to show. */
    _panelTouch(e, type) {
        let touch = this._touches.get(e.pointerId);
        if (type === 0) {
            const pm = this.app.panels;
            const p = pm && pm.panels && pm.panels.find((q) => q.isOpen && q.el.contains(e.target));
            const id = p && p.owner && p.owner.widget && p.owner.widget.buttonId;
            touch = id ? { el: p.el, id } : null;
            if (touch) this._touches.set(e.pointerId, touch);
        }
        if (!touch) return;
        if (type >= 2) this._touches.delete(e.pointerId);
        const r = touch.el.getBoundingClientRect();
        this.ui('touch', touch.id, Math.round(e.clientX - r.left), Math.round(e.clientY - r.top), Math.min(type, 2));
    }

    _key(e, type) {
        if (editable(e.target)) return;
        this._push([e.timeStamp || now(), 'k', type, e.key, e.code, mods(e)]);
    }
}
