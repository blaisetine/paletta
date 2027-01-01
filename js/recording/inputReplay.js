// Plays a recording's raw input (eventCapture.js) back through the app, as the painter's hand did it:
// the pointer samples go to the element under them (a press's later samples to the element pressed), the
// clicks the browser made go where they were made, keys go to the focused element. The recording's ops are not applied: the app paints the document again from the input, and
// the result can be compared with the one recorded (header.finalHash, a canvas.js pictureHash) when the
// recording was made alone (header.solo): in a session, others' strokes are in the picture, not in the input. Tests use it to replay real
// sessions; on a desktop, it replays an iPad's pen input to study what the app made of it.
//
// The window must have the recorded size (header.viewport): the input is in window coordinates. The view
// events are applied at their times (a pinch or a trackpad gesture is not input a page can replay); a
// wheel turn is left out for that reason. The notices (toasts) are hidden while it plays: they come and go
// on their own clocks (a stored-paintings warning, a saved notice), not with the input, and one lying
// over the canvas at another moment than in the recording would take a stroke. With `ui` (default), the brush and toolbar values recorded are
// also set at their times: the input sets most of them, but not a value a script set, nor the toolbar's
// or the size panel's scroll by a wheel; without them the replayed taps can land on other buttons. Gaps between events shorter than `minGap` ms are not waited for; longer ones
// are, up to `maxGap`.

import { PaintTool } from '../tools/paintTools.js';

const POINTER_TYPES = ['mouse', 'pen', 'touch'];
const POINTER_EVENTS = ['pointerdown', 'pointermove', 'pointerup', 'pointercancel'];
const UI_SETTERS = new Set(['tool', 'color', 'size', 'opacity', 'mixing', 'blending', 'autoClean', 'pressureSize', 'grain', 'edge', 'clean',
                            'preset', 'presetReset', 'presetsReset', 'layer', 'scroll', 'popoverScroll']);

const sleep = (ms) => new Promise((r) => setTimeout(r, ms));

/** The brush and toolbar of `app` as `start` (header.start) says; the document is loaded already. */
export function applyStartState(app, start) {
    if (!start) return;
    const d = app.device, tb = app.toolbar;
    if (Array.isArray(start.order) && tb.restoreOrder) tb.restoreOrder(start.order);
    // the scroll while the toolbar shows (its viewport measured as when it was recorded), then its visibility
    if (tb.pageSlider && typeof start.scroll === 'number') {
        if (!tb.__visible) tb.toggle();
        tb.pageSlider.scrollTo(start.scroll);
    }
    if (typeof start.toolbar === 'boolean' && !!tb.__visible !== start.toolbar) tb.toggle();
    // the presets as recorded (the defaults when the start has none), not this browser's remembered ones
    if (app.presets) app.presets.load(start.presets);
    (start.sizes || []).forEach((v, i) => { if (v !== null && v !== undefined) d.setBrushSize(i, v); });
    (start.opacities || []).forEach((v, i) => { if (v !== null && v !== undefined) d.setBrushOpacity(v, i); });
    if (start.mixing) d.setMixing(start.mixing);
    if (typeof start.blending === 'number') d.setBlending(start.blending);
    if (typeof start.autoClean === 'boolean') d.setAutoClean(start.autoClean);
    if (Number.isInteger(start.tool) && start.tool >= 0 && start.tool < PaintTool.MAXVALUE) tb.selectPaintTool(start.tool);
    if (Number.isInteger(start.color)) d.setBrushColor(start.color);
    if (Number.isInteger(start.layer) && start.layer >= 0 && start.layer < d.layers.length) d.layerPanel.setActiveLayer(start.layer);
}

/** A recorded brush or toolbar value ('u' event) set again. */
export function applyUI(app, e) {
    const d = app.device, [, , action, a, b] = e;
    switch (action) {
    case 'tool':     app.toolbar.selectPaintTool(a); break;
    case 'color':    d.setBrushColor(a); break;
    case 'size':     d.setBrushSize(a, b); break;
    case 'opacity':  d.setBrushOpacity(b, a); break;
    case 'mixing':   d.setMixing(a); break;
    case 'blending': d.setBlending(a); break;
    case 'autoClean': d.setAutoClean(a === true); break;
    case 'pressureSize': d.setPressureSize(a, b); break;
    case 'grain':    d.setGrain(a, b); break;
    case 'edge':     d.setEdge(a, b); break;
    case 'clean':    d.cleanBrush(); break;
    case 'preset':   app.presets.select(a, b); break;
    case 'presetReset': app.presets.reset(a, b); break;
    case 'presetsReset': app.presets.resetAll(); break;
    case 'layer':    if (a >= 0 && a < d.layers.length) d.layerPanel.setActiveLayer(a); break;
    case 'scroll':   if (app.toolbar.pageSlider) app.toolbar.pageSlider.scrollTo(a); break;
    case 'popoverScroll': if (app.toolPopover && app.toolPopover.body) app.toolPopover.body.scrollTop = a; break;
    }
}

// The recorded transform exactly, and as the automatic fit when it was one (the app shows the view's zoom
// and angle on a button otherwise, which would lie over the canvas).
function applyView(app, e) {
    const d = app.device, [, , s, r, cx, cy, , , tx = cx - d.canvasWidth / 2, ty = cy - d.canvasHeight / 2, fit = 0] = e;
    d.__fitting = !!fit;
    try {
        d.updateTransform({ tx, ty, s, r });
    } finally {
        d.__fitting = false;
    }
}

/**
 * Replays the input of `recording` (from readRecording) on `app`, from its initial project.
 * @param {any} app
 * @param {{header: any, project: Blob, events: any[][]}} recording
 * @param {{ui?: boolean, minGap?: number, maxGap?: number, onProgress?: (fraction: number) => void}} [options]
 * @returns {Promise<{pointers: number, keys: number, clicks: number}>}
 */
export async function replayInput(app, recording, { ui = true, minGap = 30, maxGap = 1000, onProgress } = {}) {
    const { header, events } = recording;
    const vp = header.viewport;
    if (vp && (window.innerWidth !== vp.w || window.innerHeight !== vp.h)) {
        throw new Error(`The replay needs a window of ${vp.w}×${vp.h} (this one is ${window.innerWidth}×${window.innerHeight}).`);
    }
    await app.device.loadStorageData(recording.project);
    applyStartState(app, header.start);
    const toasts = document.getElementById('toasts');
    const shown = toasts ? toasts.style.visibility : '';
    if (toasts) toasts.style.visibility = 'hidden';
    try {
        return await play(app, events, { ui, minGap, maxGap, onProgress });
    } finally {
        if (toasts) toasts.style.visibility = shown;
    }
}

async function play(app, events, { ui, minGap, maxGap, onProgress }) {
    const down = new Map();         // pointerId → the element pressed
    const counts = { pointers: 0, keys: 0, clicks: 0 };
    let last = events.length ? events[0][0] : 0;
    for (let i = 0; i < events.length; i++) {
        const e = events[i], t = e[0];
        const gap = t - last;
        if (gap > minGap) {
            await sleep(Math.min(gap, maxGap));
            onProgress?.(i / events.length);
        }
        last = t;
        switch (e[1]) {
        case 'v':
            applyView(app, e);
            break;
        case 'u':
            if (ui && UI_SETTERS.has(e[2])) applyUI(app, e);
            break;
        case 'p':
            counts.pointers++;
            pointer(e, down);
            break;
        case 'c':
            counts.clicks++;
            click(e);
            break;
        case 'k':
            counts.keys++;
            key(e);
            break;
        }
    }
    onProgress?.(1);
    return counts;
}

/** Dispatches one pointer sample. */
function pointer(e, down) {
    const [, , type, id, pt, x, y, pressure, tiltX, tiltY, buttons] = e;
    let target = down.get(id);
    if (type === 0 || !target) {
        target = document.elementFromPoint(x, y) || document.body;
        if (type === 0) down.set(id, target);
    }
    const init = {
        bubbles: true, cancelable: true, composed: true, view: window,
        pointerId: id, pointerType: POINTER_TYPES[pt] || 'mouse', isPrimary: true,
        clientX: x, clientY: y, screenX: x, screenY: y, pressure, tiltX, tiltY, buttons,
        button: (type === 0 || type === 2) ? 0 : -1, width: 1, height: 1,
    };
    target.dispatchEvent(new PointerEvent(POINTER_EVENTS[type], init));
    if (type >= 2) down.delete(id);
}

function click(e) {
    const [, , x, y, detail, m] = e;
    const target = document.elementFromPoint(x, y) || document.body;
    target.dispatchEvent(new MouseEvent('click', { bubbles: true, cancelable: true, composed: true, view: window,
                                                   clientX: x, clientY: y, screenX: x, screenY: y, button: 0, detail,
                                                   shiftKey: !!(m & 1), ctrlKey: !!(m & 2), altKey: !!(m & 4), metaKey: !!(m & 8) }));
}

function key(e) {
    const [, , type, k, code, m] = e;
    const target = document.activeElement || document.body;
    target.dispatchEvent(new KeyboardEvent(type === 0 ? 'keydown' : 'keyup', {
        bubbles: true, cancelable: true, composed: true, key: k, code,
        shiftKey: !!(m & 1), ctrlKey: !!(m & 2), altKey: !!(m & 4), metaKey: !!(m & 8),
    }));
}
