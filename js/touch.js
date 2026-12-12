// @ts-check
/* Copyright 2014, Blaise Tine. */

// Pointer input: turns Pointer Events into one gesture at a time, delivered to the attached element
// it started on as START / MOVE / END / CANCEL events with a `touches` list.
//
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
        /** @type {Gesture | null} */
        this.gesture = null;
        this.numAttached = 0;
        this.penContacts = 0;
        this.penUntil = 0;

        // capture phase: runs before the element handlers, to see joins and pen contact first
        this.onDownCapture = (/** @type {PointerEvent} */ e) => this.__onDownCapture(e);
        this.onMove = (/** @type {PointerEvent} */ e) => this.__onMove(e);
        this.onUp = (/** @type {PointerEvent} */ e) => this.__onUp(e);
        this.onCancel = (/** @type {PointerEvent} */ e) => this.__onCancel(e);
        this.onBlur = () => { if (this.gesture) this.__end(TouchEvent.CANCEL, {}); };

        const prevent = (/** @type {Event} */ e) => e.preventDefault();
        document.addEventListener('contextmenu', prevent, false);
        document.addEventListener('selectstart', prevent, false);
        document.addEventListener('MSHoldVisual', prevent, false);
        // iPadOS system gestures and Scribble may otherwise cancel Pencil strokes
        const viewport = document.getElementById('viewport');
        if (viewport) viewport.addEventListener('touchmove', prevent, { passive: false });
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

    /** @param {number} type @param {object} extra */
    __end(type, extra) {
        const g = this.gesture;
        this.gesture = null;
        if (g) this.__dispatch(g, type, extra);
    }

    /** @param {any} object @param {PointerEvent} e */
    __onDown(object, e) {
        if (this.gesture) return;   // one gesture at a time; joins are handled in the capture phase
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
        this.gesture = g;
        if (g.capture) capture(object, e.pointerId);
        this.__dispatch(g, TouchEvent.START, { native: e, samples: [{ pageX: e.pageX, pageY: e.pageY, force: e.pressure }] });
    }

    /** @param {PointerEvent} e */
    __onDownCapture(e) {
        if (e.pointerType === 'pen') this.penContacts++;
        const g = this.gesture;
        if (!g || g.pointers.has(e.pointerId) || !g.multi) return;
        if (e.pointerType === 'pen' && g.pointerType === 'touch') {
            this.__end(TouchEvent.CANCEL, { discard: true });   // palm first, then pen
            return;                                             // the element handler starts the pen gesture
        }
        if (g.capture) capture(g.owner, e.pointerId);           // its click must not reach a panel button
        if (e.pointerType !== g.pointerType || (e.pointerType === 'touch' && this.__penActive(e.timeStamp))) {
            return;                                             // rejected
        }
        g.pointers.set(e.pointerId, contact(e));
        this.__dispatch(g, TouchEvent.START, { native: e, rebaseline: true });
    }

    /** @param {PointerEvent} e */
    __onMove(e) {
        const g = this.gesture;
        const p = g && g.pointers.get(e.pointerId);
        if (!g || !p) return;
        if (e.buttons === 0 && (e.pointerType === 'mouse' || e.pointerType === 'pen')) {
            this.__end(TouchEvent.CANCEL, {});                  // its pointerup was lost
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
        const g = this.gesture;
        const p = g && g.pointers.get(e.pointerId);
        if (!g || !p) return;
        p.pageX = e.pageX; p.pageY = e.pageY;
        if (g.pointers.size === 1) {
            this.__end(TouchEvent.END, { native: e, touches: [{ ...p }] });
            return;
        }
        g.pointers.delete(e.pointerId);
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
        const g = this.gesture;
        if (g && g.pointers.has(e.pointerId)) this.__end(TouchEvent.CANCEL, { native: e });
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
        if (this.gesture && this.gesture.owner === object) this.gesture = null;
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
