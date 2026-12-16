/* Copyright 2012, Blaise Tine. */

import { PaintTool, TOOL_NAMES } from '../tools/paintTools.js';
import { tipHalves, TIP_SHAPES } from '../rendering/brushMask.js';

var FLASH_MS = 600;         // how long a keyboard change shows the preview
var MIN_SWATCH = 64;        // the checkerboard around a small dab

// Draws a dab of `paintTool` at `size` and `opacity` into `dab`, an element on a checkerboard: the
// real on-screen diameter, the tool's colour at that opacity (the brush colour, the pencil's grey, or
// `color`, 0xRRGGBB); the eraser and the knife, which lay no colour, as an outline. A shaped tip shows
// as it lies across a stroke down the screen: as wide as the dab, as thick as the tip.
function renderDab(dab, paintTool, size, opacity, color) {
    //--
    var d = app.device.dabScreenDiameter(size);
    var tip = (paintTool == PaintTool.BRUSH || paintTool == PaintTool.PENCIL) ? app.device.getTip(paintTool) : 0;
    var h = tip ? 2 * tipHalves(tip, d).b : d;
    var outline = (paintTool == PaintTool.ERASER || paintTool == PaintTool.KNIFE);
    var rgb = (color !== undefined) ? color
            : ((paintTool == PaintTool.PENCIL) ? app.device.getPencilColor() : app.device.getBrushColor()) & 0xffffff;
    var a = opacity / 100;
    dab.style.width = d + 'px';
    dab.style.height = h + 'px';
    dab.classList.toggle('is-outline', outline);
    dab.classList.toggle('is-flat', !!tip && TIP_SHAPES[tip].rect);
    dab.style.backgroundColor = outline ? 'rgba(255, 255, 255, ' + (a * 0.5) + ')'
                              : 'rgba(' + (rgb >> 16) + ', ' + ((rgb >> 8) & 0xff) + ', ' + (rgb & 0xff) + ', ' + a + ')';
    return d;
}

// The preview at the centre of the screen while a size or opacity changes (from a drag on a tool
// button or a shortcut), labelled "Brush size 26 px" or "Opacity 40 %".
var ValuePreview = function () {
    //--
    this.el = null;
    this.swatch = null;
    this.dab = null;
    this.label = null;
    this.timer = 0;
};

ValuePreview.prototype.init = function () {
    //--
    this.el = document.getElementById('valuePreview');
    this.swatch = this.el.querySelector('.value-swatch');
    this.dab = this.el.querySelector('.value-dab');
    this.label = this.el.querySelector('.value-label');
};

// `kind` is 'size' or 'opacity'; the tool's other value is its current one.
ValuePreview.prototype.show = function (paintTool, kind, value) {
    //--
    window.clearTimeout(this.timer);
    this.timer = 0;
    var size = (kind == 'size') ? value : app.device.getBrushSize(paintTool);
    var opacity = (kind == 'opacity') ? value : app.device.getBrushOpacity(paintTool);
    var d = renderDab(this.dab, paintTool, size, opacity);
    // the swatch fits the dab, up to the window (a larger dab is cut at its edge)
    var box = Math.min(Math.max(MIN_SWATCH, Math.ceil(d) + 16), Math.min(window.innerWidth, window.innerHeight) - 48);
    this.swatch.style.width = box + 'px';
    this.swatch.style.height = box + 'px';
    this.label.textContent = (kind == 'size') ? TOOL_NAMES[paintTool] + ' size ' + value + ' px' : 'Opacity ' + value + ' %';
    this.el.hidden = false;
};

ValuePreview.prototype.flash = function (paintTool, kind, value) {
    //--
    var that = this;
    this.show(paintTool, kind, value);
    this.timer = window.setTimeout(function () { that.hide(); }, FLASH_MS);
};

ValuePreview.prototype.hide = function () {
    //--
    window.clearTimeout(this.timer);
    this.timer = 0;
    this.el.hidden = true;
};

export { ValuePreview, renderDab };
