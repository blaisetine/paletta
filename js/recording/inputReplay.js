// Plays a recording's raw input (eventCapture.js) back through the app, as the painter's hand did it:
// the pointer samples go to the element under them, a tap ends with a click, keys go to the focused
// element. The recording's ops are not applied: the app paints the document again from the input, and
// the result can be compared with the one recorded (header.finalHash, a canvas.js pictureHash) when the
// recording was made alone (header.solo): in a session, others' strokes are in the picture, not in the input. Tests use it to replay real
// sessions; on a desktop, it replays an iPad's pen input to study what the app made of it.
//
// The window must have the recorded size (header.viewport): the input is in window coordinates. The view
// events are applied at their times (a pinch or a trackpad gesture is not input a page can replay); a
// wheel turn is left out for that reason. With `ui` (default), the brush and toolbar values recorded are
// also set at their times: the input sets most of them, but not a value a script set, nor the toolbar's
// scroll by a wheel; without them the replayed taps can land on other buttons. Gaps between events shorter than `minGap` ms are not waited for; longer ones
// are, up to `maxGap`.

import { PaintTool } from '../tools/paintTools.js';

const POINTER_TYPES = ['mouse', 'pen', 'touch'];
const POINTER_EVENTS = ['pointerdown', 'pointermove', 'pointerup', 'pointercancel'];
const UI_SETTERS = new Set(['tool', 'color', 'size', 'opacity', 'mixing', 'blending', 'clean', 'layer', 'scroll']);

const sleep = (ms) => new Promise((r) => setTimeout(r, ms));

/** The brush and toolbar of `app` as `start` (header.start) says; the document is loaded already. */
export function applyStartState(app, start) {
    if (!start) return;
    const d = app.device, tb = app.toolbar;
    if (Array.isArray(start.order) && tb.restoreOrder) tb.restoreOrder(start.order);
    if (typeof start.toolbar === 'boolean' && !!tb.__visible !== start.toolbar) tb.toggle();
    if (tb.pageSlider && typeof start.scroll === 'number') tb.pageSlider.__setScroll(start.scroll);
    (start.sizes || []).forEach((v, i) => { if (v !== null && v !== undefined) d.setBrushSize(i, v); });
    (start.opacities || []).forEach((v, i) => { if (v !== null && v !== undefined) d.setBrushOpacity(v, i); });
    if (start.mixing) d.setMixing(start.mixing);
    if (typeof start.blending === 'number') d.setBlending(start.blending);
    if (Number.isInteger(start.tool) && start.tool >= 0 && start.tool < PaintTool.MAXVALUE) tb.selectPaintTool(start.tool);
    if (Number.isInteger(start.color)) d.setBrushColor(start.color);
    if (Number.isInteger(start.layer) && start.layer >= 0 && start.layer < d.layers.length) d.layerPanel.setActiveLayer(start.layer);
}

function applyUI(app, e) {
    const d = app.device, [, , action, a, b] = e;
    switch (action) {
    case 'tool':     app.toolbar.selectPaintTool(a); break;
    case 'color':    d.setBrushColor(a); break;
    case 'size':     d.setBrushSize(a, b); break;
    case 'opacity':  d.setBrushOpacity(b, a); break;
    case 'mixing':   d.setMixing(a); break;
    case 'blending': d.setBlending(a); break;
    case 'clean':    d.cleanBrush(); break;
    case 'layer':    if (a >= 0 && a < d.layers.length) d.layerPanel.setActiveLayer(a); break;
    case 'scroll':   if (app.toolbar.pageSlider) app.toolbar.pageSlider.__setScroll(a); break;
    }
}

function applyView(app, e) {
    const d = app.device, [, , s, r, cx, cy] = e;
    d.updateTransform({ tx: cx - d.canvasWidth / 2, ty: cy - d.canvasHeight / 2, s, r });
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
            if (pointer(e, down)) counts.clicks++;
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

/** Dispatches one pointer sample. @returns whether it ended a tap with a click */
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
    if (type < 2) return false;
    down.delete(id);
    if (type !== 2) return false;
    const under = document.elementFromPoint(x, y);
    if (!under || !(under === target || target.contains(under) || under.contains(target))) return false;
    target.dispatchEvent(new MouseEvent('click', { bubbles: true, cancelable: true, composed: true, view: window,
                                                   clientX: x, clientY: y, button: 0, detail: 1 }));
    return true;
}

function key(e) {
    const [, , type, k, code, m] = e;
    const target = document.activeElement || document.body;
    target.dispatchEvent(new KeyboardEvent(type === 0 ? 'keydown' : 'keyup', {
        bubbles: true, cancelable: true, composed: true, key: k, code,
        shiftKey: !!(m & 1), ctrlKey: !!(m & 2), altKey: !!(m & 4), metaKey: !!(m & 8),
    }));
}
