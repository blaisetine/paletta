// @ts-check
/* Copyright 2012, Blaise Tine. */

// Pointer input: turns Pointer Events into gestures, delivered to the attached element each started
// on as START / MOVE / END / CANCEL events with a `touches` list. Each element has at most one gesture
// at a time, so a thumb resting on the toolbar or a panel does not keep the canvas from painting.
//
// - A MULTI gesture (a stroke or pinch on the canvas) takes every pointer while it lasts: other
//   elements' gestures are cancelled when it starts (their pointers are captured, so their clicks
//   never land), and later pointers anywhere join it or are rejected.
// - Non-MULTI listeners see only the gesture's primary pointer; other pointers are ignored.
// - MULTI listeners (the canvas) also get pointers that join or leave: each change is announced by a
//   START with `rebaseline: true` and every contact in `touches` (primary first).
// - CAPTURE listeners get pointer capture, so the gesture keeps its moves outside the element.
// - Palm rejection on MULTI listeners: touches are ignored during pen contact and for 500 ms after;
//   a pen landing on a touch-only gesture cancels it with `discard: true`.

const TouchEvent = {
    START:   0x01,
    MOVE:    0x02,
    END:     0x04,
    CANCEL:  0x08,
    ALL:     0x0f,
    MULTI:   0x10,
    CAPTURE: 0x20,
};

const PEN_GRACE_MS = 500;
const HANDLER = { [TouchEvent.START]: '__touchstart', [TouchEvent.MOVE]: '__touchmove',
                  [TouchEvent.END]: '__touchend', [TouchEvent.CANCEL]: '__touchcancel' };

/**
 * @typedef {{id: number, pageX: number, pageY: number, force: number, pointerType: string}} Contact
 * @typedef {{pageX: number, pageY: number, force: number}} Sample
 * @typedef {{owner: any, target: any, pointers: Map<number, Contact>, primaryId: number,
 *            multi: boolean, capture: boolean, pointerType: string}} Gesture
 */

/** @param {PointerEvent} e @returns {Contact} */
function contact(e) {
    return { id: e.pointerId, pageX: e.pageX, pageY: e.pageY, force: e.pressure, pointerType: e.pointerType };
}

/** @param {any} element @param {number} pointerId */
function capture(element, pointerId) {
    try {
        element.setPointerCapture(pointerId);
    } catch {
        // NotFoundError: the pointer is no longer active
    }
}

class TouchInput {
    constructor() {
        /** @type {Map<any, Gesture>} the gesture of each attached element */
        this.gestures = new Map();
        /** @type {Map<number, Gesture>} the gesture each pointer belongs to */
        this.owners = new Map();
        this.numAttached = 0;
        this.penContacts = 0;
        this.penUntil = 0;

        // capture phase: runs before the element handlers, to see joins and pen contact first
        this.onDownCapture = (/** @type {PointerEvent} */ e) => this.__onDownCapture(e);
        this.onMove = (/** @type {PointerEvent} */ e) => this.__onMove(e);
        this.onUp = (/** @type {PointerEvent} */ e) => this.__onUp(e);
        this.onCancel = (/** @type {PointerEvent} */ e) => this.__onCancel(e);
        this.onBlur = () => { for (const g of [...this.gestures.values()]) this.__end(g, TouchEvent.CANCEL, {}); };

        const prevent = (/** @type {Event} */ e) => e.preventDefault();
        document.addEventListener('contextmenu', prevent, false);
        document.addEventListener('selectstart', prevent, false);
        document.addEventListener('MSHoldVisual', prevent, false);
        // iPadOS system gestures and Scribble may otherwise cancel Pencil strokes; a panel's body scrolls
        const viewport = document.getElementById('viewport');
        const preventUnlessScroll = (/** @type {Event} */ e) => {
            const t = /** @type {any} */ (e.target);
            if (!(t && t.closest && t.closest('.panel-body, .scroll-area'))) e.preventDefault();
        };
        if (viewport) viewport.addEventListener('touchmove', preventUnlessScroll, { passive: false });
    }

    /** The MULTI gesture, when one is active. */
    get gesture() {
        for (const g of this.gestures.values()) if (g.multi) return g;
        return null;
    }

    /** @param {number} timeStamp */
    __penActive(timeStamp) {
        return this.penContacts > 0 || timeStamp < this.penUntil;
    }

    /**
     * @param {Gesture} g
     * @param {number} type
     * @param {{native?: Event, samples?: Sample[], rebaseline?: boolean, primaryChanged?: boolean,
     *          discard?: boolean, touches?: Contact[]}} extra
     */
    __dispatch(g, type, extra) {
        const callback = g.owner[HANDLER[type]];
        if (!callback) return;
        let touches = extra.touches;
        if (!touches) {
            const primary = g.pointers.get(g.primaryId);
            touches = primary ? [{ ...primary }] : [];
            if (g.multi) {
                for (const [id, p] of g.pointers) if (id !== g.primaryId) touches.push({ ...p });
            }
        }
        const native = extra.native;
        callback({
            etype: type,
            touches,
            target: g.target,
            pointerType: g.pointerType,
            samples: extra.samples || [],
            rebaseline: !!extra.rebaseline,
            primaryChanged: !!extra.primaryChanged,
            discard: !!extra.discard,
            endTarget: type === TouchEvent.END && native ? native.target : null,   // element under the lifted pointer
            timeStamp: native ? native.timeStamp : performance.now(),
            stopPropagation() { if (native) native.stopPropagation(); },
            preventDefault() { if (native) native.preventDefault(); },
        });
    }

    /** @param {Gesture} g @param {number} type @param {object} extra */
    __end(g, type, extra) {
        if (this.gestures.get(g.owner) !== g) return;
        this.gestures.delete(g.owner);
        for (const id of g.pointers.keys()) this.owners.delete(id);
        this.__dispatch(g, type, extra);
    }

    /** @param {any} object @param {PointerEvent} e */
    __onDown(object, e) {
        if (this.owners.has(e.pointerId) || this.gestures.has(object)) return;  // joined, or this element is busy
        if (this.gesture) return;   // a stroke is on: the pointer joined it or was rejected in the capture phase
        const flags = object.__touch_flags;
        if (e.pointerType === 'touch' && (flags & TouchEvent.MULTI) && this.__penActive(e.timeStamp)) {
            return;                 // palm
        }
        /** @type {Gesture} */
        const g = {
            owner: object,
            target: e.target,
            pointers: new Map([[e.pointerId, contact(e)]]),
            primaryId: e.pointerId,
            multi: !!(flags & TouchEvent.MULTI),
            capture: !!(flags & TouchEvent.CAPTURE),
            pointerType: e.pointerType,
        };
        if (g.multi) {
            // a stroke takes over: presses elsewhere end without a click
            for (const other of [...this.gestures.values()]) {
                for (const id of other.pointers.keys()) capture(object, id);
                this.__end(other, TouchEvent.CANCEL, {});
            }
        }
        this.gestures.set(object, g);
        this.owners.set(e.pointerId, g);
        if (g.capture) capture(object, e.pointerId);
        this.__dispatch(g, TouchEvent.START, { native: e, samples: [{ pageX: e.pageX, pageY: e.pageY, force: e.pressure }] });
    }

    /** @param {PointerEvent} e */
    __onDownCapture(e) {
        if (e.pointerType === 'pen') this.penContacts++;
        const g = this.gesture;
        if (!g || g.pointers.has(e.pointerId)) return;
        if (e.pointerType === 'pen' && g.pointerType === 'touch') {
            this.__end(g, TouchEvent.CANCEL, { discard: true });    // palm first, then pen
            return;                                             // the element handler starts the pen gesture
        }
        if (g.capture) capture(g.owner, e.pointerId);           // its click must not reach a panel button
        if (e.pointerType !== g.pointerType || (e.pointerType === 'touch' && this.__penActive(e.timeStamp))) {
            return;                                             // rejected
        }
        g.pointers.set(e.pointerId, contact(e));
        this.owners.set(e.pointerId, g);
        this.__dispatch(g, TouchEvent.START, { native: e, rebaseline: true });
    }

    /** @param {PointerEvent} e */
    __onMove(e) {
        const g = this.owners.get(e.pointerId);
        const p = g && g.pointers.get(e.pointerId);
        if (!g || !p) return;
        if (e.buttons === 0 && (e.pointerType === 'mouse' || e.pointerType === 'pen')) {
            this.__end(g, TouchEvent.CANCEL, {});               // its pointerup was lost
            return;
        }
        if (e.pageX === p.pageX && e.pageY === p.pageY && e.pressure === p.force) return;
        p.pageX = e.pageX; p.pageY = e.pageY; p.force = e.pressure;
        /** @type {Sample[]} */
        let samples = [];
        if (e.pointerId === g.primaryId) {
            const list = typeof e.getCoalescedEvents === 'function' ? e.getCoalescedEvents() : [];
            samples = (list.length ? list : [e]).map((c) => ({ pageX: c.pageX, pageY: c.pageY, force: c.pressure }));
        }
        this.__dispatch(g, TouchEvent.MOVE, { native: e, samples });
    }

    /** @param {PointerEvent} e */
    __onUp(e) {
        if (e.pointerType === 'pen') this.__penLifted(e);
        const g = this.owners.get(e.pointerId);
        const p = g && g.pointers.get(e.pointerId);
        if (!g || !p) return;
        p.pageX = e.pageX; p.pageY = e.pageY;
        if (g.pointers.size === 1) {
            this.__end(g, TouchEvent.END, { native: e, touches: [{ ...p }] });
            return;
        }
        g.pointers.delete(e.pointerId);
        this.owners.delete(e.pointerId);
        let primaryChanged = false;
        if (e.pointerId === g.primaryId) {
            g.primaryId = g.pointers.keys().next().value;
            primaryChanged = true;
        }
        this.__dispatch(g, TouchEvent.START, { native: e, rebaseline: true, primaryChanged });
    }

    /** @param {PointerEvent} e */
    __onCancel(e) {
        if (e.type === 'pointercancel' && e.pointerType === 'pen') this.__penLifted(e);
        const g = this.owners.get(e.pointerId);
        if (g) this.__end(g, TouchEvent.CANCEL, { native: e });
    }

    /** @param {PointerEvent} e */
    __penLifted(e) {
        this.penContacts = Math.max(0, this.penContacts - 1);
        this.penUntil = e.timeStamp + PEN_GRACE_MS;
    }

    /**
     * @param {any} object
     * @param {number} flags   TouchEvent bits
     * @param {(event: any) => void} callback
     */
    attach(object, flags, callback) {
        if (object.__touch_flags == null) {
            object.__pointerdown_handler = (/** @type {PointerEvent} */ e) => this.__onDown(object, e);
            object.addEventListener('pointerdown', object.__pointerdown_handler, false);
            object.__touch_flags = 0;
            if (this.numAttached++ === 0) {
                document.addEventListener('pointerdown', this.onDownCapture, true);
                document.addEventListener('pointermove', this.onMove, false);
                document.addEventListener('pointerup', this.onUp, false);
                document.addEventListener('pointercancel', this.onCancel, false);
                document.addEventListener('lostpointercapture', this.onCancel, false);
                window.addEventListener('blur', this.onBlur, false);
            }
        }
        for (const type of [TouchEvent.START, TouchEvent.MOVE, TouchEvent.END, TouchEvent.CANCEL]) {
            if (flags & type) object[HANDLER[type]] = callback;
        }
        object.__touch_flags |= flags;
    }

    /** @param {any} object @param {number} flags */
    detach(object, flags) {
        for (const type of [TouchEvent.START, TouchEvent.MOVE, TouchEvent.END, TouchEvent.CANCEL]) {
            if (flags & type) object[HANDLER[type]] = null;
        }
        console.assert(object.__touch_flags != null, 'TouchInput.detach: not attached');
        object.__touch_flags &= ~flags;
        if ((object.__touch_flags & TouchEvent.ALL) !== 0) return;
        object.removeEventListener('pointerdown', object.__pointerdown_handler, false);
        object.__pointerdown_handler = null;
        object.__touch_flags = null;
        const g = this.gestures.get(object);
        if (g) {
            this.gestures.delete(object);
            for (const id of g.pointers.keys()) this.owners.delete(id);
        }
        if (--this.numAttached === 0) {
            document.removeEventListener('pointerdown', this.onDownCapture, true);
            document.removeEventListener('pointermove', this.onMove, false);
            document.removeEventListener('pointerup', this.onUp, false);
            document.removeEventListener('pointercancel', this.onCancel, false);
            document.removeEventListener('lostpointercapture', this.onCancel, false);
            window.removeEventListener('blur', this.onBlur, false);
        }
    }
}

export { TouchInput as Touch, TouchEvent };
