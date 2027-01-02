/* Copyright 2012, Blaise Tine. */

// The painting's paper (PaintDocument.paper, bgColor): the Paper row under the layers, and its popup to change
// the surface, the texture (the strength of its relief) and the colour. The surface swatches here and in the
// New painting bar are rendered from the surfaces themselves.
//
// A change is display only but for the surface's tooth, which later grainy strokes catch: it is not yet
// something a recording or a shared painting carries, so while either runs the popup shows the paper
// without changing it. Each committed change is one undo step (History.addPaper): a surface picked, the
// texture slider let go, a colour chosen; what shows while the slider or the colour is dragged is not.

import * as utils from '../utils.js';
import { SURFACES, surfaceOf } from '../rendering/surface.js';
import { newLight, reliefLight, lightRect } from '../rendering/relief.js';

var TouchEvent = utils.TouchEvent;
var SWATCH_SIZE = 40;               // CSS px
var TEXTURE_KEY_STEP = 5;           // percent an arrow key moves the texture

var swatchLights = new Map();       // a light per surface

/**
 * Draws `surface` on `canvas`, `size` CSS px square at the screen's resolution (a canvas pixel to a device
 * pixel, as a new painting shows), in `bgColor` (A|B|G|R) at texture 100 %.
 */
function renderSwatch(canvas, surface, bgColor, size) {
    //--
    var n = Math.max(1, Math.round((size || SWATCH_SIZE) * (window.devicePixelRatio || 1)));
    if (canvas.width !== n || canvas.height !== n) {
        canvas.width = n;
        canvas.height = n;
    }
    var ctx = canvas.getContext('2d');
    var image = ctx.createImageData(n, n);
    var px = new Uint32Array(image.data.buffer);
    px.fill(0xff000000 | bgColor);
    var light = swatchLights.get(surface) || newLight();
    swatchLights.set(surface, light);
    if (reliefLight(surface, 100, 0xff000000 | bgColor, light)) {
        lightRect(px, n, 0, 0, n, n, light, surfaceOf(surface).stagger);
    }
    ctx.putImageData(image, 0, 0);
}

// A row of swatch buttons, one per surface, in `group`; `onPick(id)` when one is tapped.
function makeSwatchButtons(group, className, onPick) {
    //--
    SURFACES.forEach(function (s) {
        var button = document.createElement('button');
        button.type = 'button';
        button.className = className;
        button.dataset.surface = s.id;
        button.title = s.name;
        button.setAttribute('aria-label', s.name);
        button.setAttribute('aria-pressed', 'false');
        button.appendChild(document.createElement('canvas'));
        button.addEventListener('click', function () { onPick(s.id); }, false);
        group.appendChild(button);
    });
}

// Marks the swatch of `surface` pressed; redraws them all in `bgColor` when it changed.
function renderSwatchButtons(group, surface, bgColor) {
    //--
    group.querySelectorAll('button[data-surface]').forEach(function (button) {
        button.setAttribute('aria-pressed', String(button.dataset.surface === surface));
        if (button.__bgColor !== bgColor) {
            button.__bgColor = bgColor;
            renderSwatch(button.firstChild, button.dataset.surface, bgColor);
        }
    });
}

/** The colour input's value for a bgColor (A|B|G|R). */
function bgToHex(bgColor) {
    //--
    return utils.rgb2hex(utils.rgba2bgra(bgColor) & 0xffffff);
}

/** The bgColor (A|B|G|R, opaque) of a colour input's value. */
function hexToBg(hex) {
    //--
    return (0xff000000 | utils.rgba2bgra(utils.hex2rgb(hex))) >>> 0;
}

// The Paper row and popup, inside the layers panel (ui/layers.js opens and closes the popup).
var PaperControls = function (layerPanel) {
    //--
    this.layerPanel = layerPanel;
    this.row = null;
    this.popup = null;
    this.el = {};
    this.editFrom = null;           // the paper before a preview moved it ({surface, texture, bgColor}), until committed
};

PaperControls.prototype.init = function () {
    //--
    var that = this, el = this.el;
    this.row = document.getElementById('layers-paper');
    this.popup = document.getElementById('layers-paper-popup');
    ['swatch', 'info', 'surfaces', 'name', 'texture', 'texture-fill', 'texture-value', 'color', 'note'].forEach(function (id) {
        el[id] = document.getElementById('layers-paper-' + id);
    });
    this.row.addEventListener('click', function () { that.layerPanel.openPaperPopup(); }, false);
    makeSwatchButtons(el.surfaces, 'paper-surface', function (id) {
        if (that.__editable()) that.set(that.__with({ surface: id }));
    });
    app.touch.attach(el.texture, TouchEvent.ALL, function (event) { that.__onTextureSlide(event); });
    el.texture.addEventListener('keydown', function (e) {
        var step = (e.key === 'ArrowRight' || e.key === 'ArrowUp') ? TEXTURE_KEY_STEP : (e.key === 'ArrowLeft' || e.key === 'ArrowDown') ? -TEXTURE_KEY_STEP : 0;
        if (step && that.__editable()) {
            e.preventDefault();
            that.set(that.__with({ texture: Math.min(Math.max(that.doc.paper.texture + step, 0), 100) }));
        }
    }, false);
    // the colour previews as it is picked; the whole painting is redrawn once it is chosen
    el.color.addEventListener('input', function () {
        if (that.__editable()) that.__preview({ bgColor: hexToBg(el.color.value) });
    }, false);
    el.color.addEventListener('change', function () {
        if (that.__editable()) that.set(that.__with({ bgColor: hexToBg(el.color.value) }), that.editFrom);
    }, false);
    var doc = this.doc;
    doc.on('reset', function () { that.editFrom = null; that.render(); });
    doc.on('paper', function () { that.render(); });
    this.render();
};

Object.defineProperty(PaperControls.prototype, 'doc', { get: function () { return this.layerPanel.doc; } });

// Whether the paper may change now: not while a recording or a shared painting runs (they do not carry it yet).
PaperControls.prototype.__editable = function () {
    //--
    var c = app.collabUI;
    return !(c && (c.isSessionActive || c.isRecording));
};

// The paper as History.addPaper records it: {surface, texture, bgColor}.
PaperControls.prototype.__state = function () {
    //--
    var doc = this.doc;
    return { surface: doc.paper.surface, texture: doc.paper.texture, bgColor: doc.bgColor };
};

// The paper as it is, with `change` ({surface, texture, bgColor}, any of them).
PaperControls.prototype.__with = function (change) {
    //--
    var p = this.__state();
    return { surface: change.surface !== undefined ? change.surface : p.surface,
             texture: change.texture !== undefined ? change.texture : p.texture,
             bgColor: change.bgColor !== undefined ? change.bgColor : p.bgColor };
};

// Changes the paper to `to` ({surface, texture, bgColor}) as one undo step from `from` (by default what it was
// before a preview moved it, else what it is), and shows it. Undo and redo call it too.
PaperControls.prototype.set = function (to, from) {
    //--
    from = from || this.editFrom || this.__state();
    this.editFrom = null;
    if (from.surface !== to.surface || from.texture !== to.texture || from.bgColor !== to.bgColor) {
        this.layerPanel.history.addPaper(from, to);
    }
    this.__show(to, from.bgColor !== to.bgColor, false);
};

// Shows the paper changed by `change` without committing it (the first preview remembers what it was).
PaperControls.prototype.__preview = function (change) {
    //--
    var to = this.__with(change);
    if (!this.editFrom) {
        this.editFrom = this.__state();
    }
    this.__show(to, to.bgColor !== this.doc.bgColor, true);
};

// Commits what a preview left, as the popup closes (a colour picker that never said 'change').
PaperControls.prototype.commit = function () {
    //--
    if (this.editFrom) {
        this.set(this.__state(), this.editFrom);
    }
};

// Puts `to` on the document and shows it: a new surface or texture lights the painting again (what is on the
// screen first, see Device.relight); a new colour redraws it, only the part on the screen during a `preview`.
PaperControls.prototype.__show = function (to, colored, preview) {
    //--
    var doc = this.doc, device = this.layerPanel.device;
    doc.setPaper({ surface: to.surface, texture: to.texture }, to.bgColor);
    if (!colored) {
        device.relight();                           // the lighting alone changed
    } else if (preview) {
        device.presentVisible();
    } else {
        device.present(0, 0, doc.width, doc.height);
    }
};

// A press or drag on the Texture slider shows the texture as it goes; letting go commits it, one undo step.
PaperControls.prototype.__onTextureSlide = function (event) {
    //--
    event.stopPropagation();
    if (!this.__editable()) {
        return;
    }
    var r = this.el.texture.getBoundingClientRect();
    var texture = Math.round(Math.min(Math.max((event.touches[0].pageX - r.left) / r.width, 0), 1) * 100);
    switch (event.etype) {
    case TouchEvent.START:
    case TouchEvent.MOVE:
        this.__preview({ texture: texture });
        break;
    case TouchEvent.END:
        this.set(this.__with({ texture: texture }), this.editFrom);
        break;
    case TouchEvent.CANCEL:
        if (this.editFrom) {
            var from = this.editFrom;
            this.editFrom = null;
            this.__show(from, from.bgColor !== this.doc.bgColor, false);
        }
        break;
    }
};

// The row (the surface's swatch, its name and texture) and, when open, the popup.
PaperControls.prototype.render = function () {
    //--
    if (!this.row) {
        return;
    }
    var doc = this.doc, p = doc.paper, el = this.el, name = surfaceOf(p.surface).name;
    var key = p.surface + ' ' + doc.bgColor;
    if (this.rowKey !== key) {
        this.rowKey = key;
        renderSwatch(el.swatch, p.surface, doc.bgColor);
    }
    el.info.textContent = name + ' \u00b7 texture ' + p.texture + ' %';
    this.row.setAttribute('aria-label', 'Paper: ' + name + ', texture ' + p.texture + ' %');
    if (!this.popup.hidden) {
        this.__renderPopup();
    }
};

PaperControls.prototype.__renderPopup = function () {
    //--
    var doc = this.doc, p = doc.paper, el = this.el, editable = this.__editable();
    renderSwatchButtons(el.surfaces, p.surface, doc.bgColor);
    el.name.textContent = surfaceOf(p.surface).name;
    el['texture-fill'].style.width = p.texture + '%';
    el['texture-value'].textContent = p.texture + ' %';
    el.texture.setAttribute('aria-valuenow', String(p.texture));
    el.color.value = bgToHex(doc.bgColor);
    el.note.hidden = editable;
    this.popup.classList.toggle('is-disabled', !editable);
    el.surfaces.querySelectorAll('button').forEach(function (b) { b.disabled = !editable; });
    el.color.disabled = !editable;
    el.texture.setAttribute('aria-disabled', String(!editable));
};

export { PaperControls, renderSwatch, makeSwatchButtons, renderSwatchButtons, bgToHex, hexToBg };
