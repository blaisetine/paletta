// @ts-check
/* Copyright 2012, Blaise Tine. */

// Popup panels (colour picker, layers, reference, settings): stacking order, placement beside the
// toolbar, dragging by the header, keeping them inside the window, and the ways to close them:
// the close button, the toolbar button, Escape, a tap outside (some panels), a swipe down on phones.
// On phones a panel is a sheet docked at the bottom: its header drags it up (it stays where it is let go)
// and back down; a swipe on down, past where it docks, closes it.

import { TouchEvent } from '../touch.js';

const BASE_Z = 3;          // the toolbar and the start button stack above every panel (css/toolbar.css, main.css)
const MARGIN = 8;
const HEADER = 44;         // the header height, and how much of it stays on screen while dragging
const STACK_SHIFT = 24;    // a panel that would open exactly on top of another one moves by this much
const SWIPE_CLOSE = 80;    // px below its dock that closes a sheet
const FLICK = 0.5;         // px/ms down that closes a sheet

/**
 * @typedef {'always' | 'compact' | 'never'} Outside   when a tap outside the panel closes it
 * @typedef {{el: HTMLElement, owner: any, header: HTMLElement | null, outside: Outside,
 *            onMoved: (() => void) | null, z: number, moved: boolean, isOpen: boolean, lift: number,
 *            drag: {dx: number, dy: number, y0: number, t0: number, sheet: boolean, lift: number} | null}} Panel
 *   lift: how far a sheet was dragged up from its dock (px)
 */

/** Small screens: panels dock at the bottom, as sheets. */
function isCompact() {
    return window.innerWidth < 600 || (window.innerHeight < 500 && window.innerWidth > window.innerHeight);
}

/**
 * The position along one axis that keeps `size` inside `total`, with a margin when there is room.
 * @param {number} v @param {number} size @param {number} total @param {number} margin
 */
function fit(v, size, total, margin) {
    var lo = margin, hi = total - size - margin;
    if (hi < lo) {
        lo = 0;
        hi = Math.max(0, total - size);
    }
    return Math.max(lo, Math.min(v, hi));
}

/** @param {EventTarget | null} target */
function isControl(target) {
    return target instanceof Element && target.closest('button, input, select, textarea') !== null;
}

class PanelManager {
    constructor() {
        /** @type {Panel[]} */
        this.panels = [];
        /** @type {HTMLElement | null} */
        this.scrim = null;
        this.held = false;      // a recording's player shows the panels: nothing the user does closes them
    }

    init() {
        var scrim = document.createElement('div');
        scrim.id = 'panel-scrim';
        scrim.style.display = 'none';
        scrim.addEventListener('pointerdown', (e) => this.__onScrim(e), false);
        (document.getElementById('mainframe') || document.body).appendChild(scrim);
        this.scrim = scrim;
        document.addEventListener('keydown', (e) => this.__onKey(e), false);
    }

    /**
     * @param {HTMLElement} el      the panel, with a `.panel-header` and a `.panel-close` button
     * @param {any} owner           the toolbar widget's object: `app.toolbar.close(owner)` closes it; its `anchorButton`, when set, is the button the panel stands beside
     * @param {{outside?: Outside, onMoved?: () => void}} [options]
     */
    register(el, owner, options) {
        options = options || {};
        /** @type {Panel} */
        var p = {
            el: el, owner: owner, header: el.querySelector('.panel-header'),
            outside: options.outside || 'never', onMoved: options.onMoved || null,
            z: BASE_Z + this.panels.length, moved: false, isOpen: false, lift: 0, drag: null,
        };
        el.style.zIndex = String(p.z);
        this.panels.push(p);
        var close = el.querySelector('.panel-close');
        if (close) {
            close.addEventListener('click', () => this.requestClose(p), false);
        }
        el.addEventListener('pointerdown', () => this.raise(p), true);
        if (p.header) {
            app.touch.attach(p.header, TouchEvent.ALL, (/** @type {any} */ e) => this.__onDrag(p, e));
        }
    }

    /** @param {any} owner */
    __find(owner) {
        var p = this.panels.find(function (q) { return q.owner === owner; });
        if (!p) {
            throw new Error('PanelManager: panel not registered');
        }
        return p;
    }

    /** Shows the panel beside the toolbar (or where it was left), on top of the others. @param {any} owner */
    open(owner) {
        var p = this.__find(owner);
        p.isOpen = true;
        p.el.style.display = '';            // the panel's own CSS display (the layer panel is a flex column)
        this.raise(p);
        this.__place(p);
        this.__updateScrim();
    }

    /** @param {any} owner */
    close(owner) {
        var p = this.__find(owner);
        p.isOpen = false;
        p.drag = null;
        p.el.style.display = 'none';
        p.el.style.transform = '';
        this.lower(p);
        this.__updateScrim();
    }

    /** Closes the panel the way its toolbar button does, so the button shows it closed. @param {Panel} p */
    requestClose(p) {
        if (p.isOpen && !this.held) {
            app.toolbar.close(p.owner);
        }
    }

    /** The open panel on top, or null. */
    topmost() {
        var top = null;
        for (var p of this.panels) {
            if (p.isOpen && (!top || p.z > top.z)) {
                top = p;
            }
        }
        return top;
    }

    /** @param {Panel} p */
    raise(p) {
        var max = BASE_Z + this.panels.length - 1;
        if (p.z === max) {
            return;
        }
        for (var q of this.panels) {
            if (q.z > p.z) {
                q.el.style.zIndex = String(--q.z);
            }
        }
        p.z = max;
        p.el.style.zIndex = String(max);
    }

    /** @param {Panel} p */
    lower(p) {
        if (p.z === BASE_Z) {
            return;
        }
        for (var q of this.panels) {
            if (q.z < p.z) {
                q.el.style.zIndex = String(++q.z);
            }
        }
        p.z = BASE_Z;
        p.el.style.zIndex = String(BASE_Z);
    }

    /** Keeps every open panel inside the window, after a resize or a rotation. */
    onResize() {
        var compact = isCompact();
        for (var p of this.panels) {
            if (!p.isOpen) {
                continue;
            }
            if (compact || p.el.classList.contains('is-sheet')) {
                this.__place(p);
            } else {
                var el = p.el;
                this.__setPosition(p, fit(el.offsetLeft, el.offsetWidth, window.innerWidth, 0),
                                      fit(el.offsetTop, el.offsetHeight, window.innerHeight, 0));
            }
        }
        this.__updateScrim();
    }

    /** The right edge of the toolbar column (the start button's when the toolbar is hidden). */
    __toolbarRight() {
        var toolbar = document.getElementById('toolbar');
        var start = document.getElementById('startButton');
        var el = (toolbar && toolbar.style.display !== 'none') ? toolbar : start;
        return el ? el.getBoundingClientRect().right : 0;
    }

    /** @param {Panel} p */
    __place(p) {
        var el = p.el;
        var compact = isCompact();
        el.classList.toggle('is-sheet', compact);
        var w = el.offsetWidth, h = el.offsetHeight, W = window.innerWidth, H = window.innerHeight;
        var left = this.__toolbarRight();
        var x, y;
        if (compact) {
            // docked at the bottom, centred in the space beside the toolbar; up by its lift, inside the window
            x = (w <= W - left) ? left + Math.floor((W - left - w) / 2) : Math.max(0, W - w);
            p.lift = Math.max(0, Math.min(p.lift, H - h));
            y = Math.max(0, H - h - p.lift);
        } else if (p.moved) {
            x = fit(el.offsetLeft, w, W, 0);
            y = fit(el.offsetTop, h, H, 0);
        } else {
            x = left + MARGIN;
            y = MARGIN;
            var button = p.owner && (p.owner.anchorButton || (p.owner.widget && p.owner.widget.button));
            var toolbar = document.getElementById('toolbar');
            if (button && toolbar && toolbar.style.display !== 'none') {
                y = button.getBoundingClientRect().top;
            }
            x = fit(x, w, W, MARGIN);
            y = fit(y, h, H, MARGIN);
            while (this.panels.some(function (q) { return q !== p && q.isOpen && q.el.offsetLeft === x && q.el.offsetTop === y; })) {
                var nx = fit(x + STACK_SHIFT, w, W, MARGIN), ny = fit(y + STACK_SHIFT, h, H, MARGIN);
                if (nx === x && ny === y) {
                    break;
                }
                x = nx;
                y = ny;
            }
        }
        el.classList.toggle('is-lifted', compact && p.lift > 0);
        this.__setPosition(p, x, y);
    }

    /** @param {Panel} p @param {number} x @param {number} y */
    __setPosition(p, x, y) {
        p.el.style.left = Math.round(x) + 'px';
        p.el.style.top = Math.round(y) + 'px';
        if (p.onMoved) {
            p.onMoved();
        }
    }

    /** @param {Panel} p @param {any} event */
    __onDrag(p, event) {
        var t = event.touches[0];
        switch (event.etype) {
        case TouchEvent.START:
            event.stopPropagation();
            if (isControl(event.target)) {
                p.drag = null;      // a press on the close button or a header action never drags
                return;
            }
            this.raise(p);
            p.drag = {
                dx: p.el.offsetLeft - t.pageX, dy: p.el.offsetTop - t.pageY,
                y0: t.pageY, t0: event.timeStamp, sheet: p.el.classList.contains('is-sheet'), lift: p.lift,
            };
            break;
        case TouchEvent.MOVE:
            if (!p.drag) {
                return;
            }
            if (p.drag.sheet) {
                // up from the dock moves it; down past the dock previews the swipe that closes it
                var lift = p.drag.lift - (t.pageY - p.drag.y0);
                p.lift = Math.max(0, lift);
                this.__place(p);
                p.el.style.transform = lift < 0 ? 'translateY(' + (-lift) + 'px)' : '';
            } else {
                // at least HEADER px of the header stay on screen
                var w = p.el.offsetWidth, W = window.innerWidth, H = window.innerHeight;
                var x = Math.max(HEADER - w, Math.min(p.drag.dx + t.pageX, W - HEADER));
                var y = Math.max(0, Math.min(p.drag.dy + t.pageY, H - HEADER));
                p.moved = true;
                this.__setPosition(p, x, y);
            }
            break;
        case TouchEvent.END:
        case TouchEvent.CANCEL:
            var drag = p.drag;
            p.drag = null;
            if (!drag) {
                return;
            }
            if (drag.sheet) {
                p.el.style.transform = '';
                var dy = t ? t.pageY - drag.y0 : 0;
                var below = dy - drag.lift;         // how far below its dock it was let go
                var dt = Math.max(1, event.timeStamp - drag.t0);
                if (event.etype === TouchEvent.END && (below > SWIPE_CLOSE || (below > HEADER / 2 && dy / dt > FLICK))) {
                    this.requestClose(p);
                }
            } else {
                this.__place(p);    // released partly outside: back inside the window
            }
            break;
        }
    }

    /** @param {KeyboardEvent} e */
    __onKey(e) {
        if (e.key !== 'Escape') {
            return;
        }
        var top = this.topmost();
        if (top) {
            e.preventDefault();
            this.requestClose(top);
        }
    }

    /** @param {Panel} p */
    __closesOnOutside(p) {
        return p.isOpen && (p.outside === 'always' || (p.outside === 'compact' && p.el.classList.contains('is-sheet')));
    }

    __updateScrim() {
        if (this.scrim) {
            this.scrim.style.display = !this.held && this.panels.some((p) => this.__closesOnOutside(p)) ? 'block' : 'none';
        }
    }

    /** A tap outside: closes those panels, and goes no further (it does not paint). @param {PointerEvent} e */
    __onScrim(e) {
        e.preventDefault();
        e.stopPropagation();
        for (var p of this.panels.slice()) {
            if (this.__closesOnOutside(p)) {
                this.requestClose(p);
            }
        }
        this.__updateScrim();
    }
}

export { PanelManager, isCompact };
