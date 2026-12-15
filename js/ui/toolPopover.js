/* Copyright 2014, Blaise Tine. */

import { PaintTool, TOOL_NAMES, valueTool, sizeStep } from '../tools/paintTools.js';
import { renderDab } from './valuePreview.js';
import { Globals } from '../settings.js';

var SLIDER_MAX = 1000;                  // the size slider's steps (logarithmic, 1 to MAX_BRUSH_SIZE px)
var SIZE_PRESETS = [1, 2, 4, 8, 16, 32, 64];
var OPACITY_PRESETS = [10, 25, 50, 75, 100];
var OPACITY_STEP = 5;                   // the - / + buttons
var KEY_OPACITY_STEP = 10;              // Shift+[ and Shift+]

function sizeToSlider(size) {
    //--
    return Math.round(Math.log(size) / Math.log(Globals.MAX_BRUSH_SIZE) * SLIDER_MAX);
}

function sliderToSize(pos) {
    //--
    return Math.round(Math.exp(pos / SLIDER_MAX * Math.log(Globals.MAX_BRUSH_SIZE)));
}

function clamp(v, lo, hi) {
    //--
    return Math.min(Math.max(Math.round(v), lo), hi);
}

// A key typed into a field is not a shortcut.
function isTyping(event) {
    //--
    var t = event.target;
    return (t instanceof Element) && (t.closest('input, textarea, select') !== null || t.isContentEditable);
}

// Exact values for a tool: its size (log slider, number field, - / +, presets) and opacity (slider,
// number field, - / +, presets), with a preview of the dab. A tap on the selected tool's button, or on
// the opacity button, opens it; it closes like the other panels (×, Escape, a tap outside, the button).
//
// Shortcuts, for the current tool (the brush while the eyedropper or the hand is selected):
// [ and ] a size step, Shift+[ and Shift+] opacity -10 / +10 %, 1 to 9 opacity 10 to 90 %, 0 100 %.
var ToolPopover = function () {
    //--
    this.panel = null;
    this.paintTool = PaintTool.BRUSH;
    this.isOpen = false;
    // what app.toolbar.close() and the panel placement work with: the button it was opened from
    this.widget = { object: this, opened: false, button: null, buttonId: 'toolPopover' };
    this.el = {};
};

ToolPopover.prototype.init = function () {
    //--
    var that = this;
    var el = this.el;
    this.panel = document.getElementById('toolPopover');
    ['title', 'dab', 'size-slider', 'size-value', 'size-presets', 'opacity-slider', 'opacity-value', 'opacity-presets']
        .forEach(function (id) { el[id] = document.getElementById('toolPopover-' + id); });

    //--
    el['size-slider'].max = String(SLIDER_MAX);
    el['size-value'].max = String(Globals.MAX_BRUSH_SIZE);
    el['size-slider'].addEventListener('input', function () { that.setSize(sliderToSize(Number(el['size-slider'].value))); }, false);
    el['opacity-slider'].addEventListener('input', function () { that.setOpacity(Number(el['opacity-slider'].value)); }, false);
    this.__bindField(el['size-value'], 1, Globals.MAX_BRUSH_SIZE, function (v) { that.setSize(v); });
    this.__bindField(el['opacity-value'], 0, 100, function (v) { that.setOpacity(v); });
    this.__addPresets(el['size-presets'], SIZE_PRESETS, ' px', function (v) { that.setSize(v); });
    this.__addPresets(el['opacity-presets'], OPACITY_PRESETS, ' %', function (v) { that.setOpacity(v); });
    this.panel.querySelectorAll('[data-step]').forEach(function (button) {
        button.addEventListener('click', function () {
            var dir = Number(button.dataset.step);
            if (button.dataset.value == 'size') {
                that.setSize(sizeStep(app.device.getBrushSize(that.paintTool), dir));
            } else {
                that.setOpacity(app.device.getBrushOpacity(that.paintTool) + dir * OPACITY_STEP);
            }
        }, false);
    });

    //--
    app.panels.register(this.panel, this, {outside: 'always'});
    window.addEventListener('keydown', function (event) { that.onKey(event); }, false);
};

// Typing sets each valid value as it comes; leaving the field (or Enter) brings it back in range.
ToolPopover.prototype.__bindField = function (field, lo, hi, set) {
    //--
    var that = this;
    field.addEventListener('input', function () {
        var v = Number(field.value);
        if (field.value !== '' && Number.isInteger(v) && v >= lo && v <= hi) {
            set(v);
        }
    }, false);
    field.addEventListener('change', function () {
        if (field.value !== '' && Number.isFinite(Number(field.value))) {
            set(Number(field.value));             // set() keeps it in range
        }
        that.render(true);
    }, false);
};

ToolPopover.prototype.__addPresets = function (row, values, unit, set) {
    //--
    values.forEach(function (v) {
        var chip = document.createElement('button');
        chip.type = 'button';
        chip.className = 'toolPopover-preset';
        chip.textContent = String(v);
        chip.dataset.value = String(v);
        chip.setAttribute('aria-label', v + unit);
        chip.addEventListener('click', function () { set(v); }, false);
        row.appendChild(chip);
    });
};

// Opens it for `paintTool` beside `button` (the tool's own by default), or closes it when it is
// already open for that tool.
ToolPopover.prototype.toggle = function (paintTool, button) {
    //--
    if (this.isOpen && this.paintTool == paintTool) {
        app.toolbar.close(this);
    } else {
        this.open(paintTool, button);
    }
};

ToolPopover.prototype.open = function (paintTool, button) {
    //--
    if (this.widget.button) {
        this.widget.button.classList.remove('is-open');
    }
    this.paintTool = valueTool(paintTool);
    this.widget.button = button || app.toolbar.paintTools[this.paintTool].button;
    this.widget.button.classList.add('is-open');
    this.el.title.textContent = TOOL_NAMES[this.paintTool];
    if (!this.isOpen) {
        this.isOpen = true;
        this.widget.opened = true;
        app.panels.open(this);
    }
    this.render(true);
};

// Called by app.toolbar.close().
ToolPopover.prototype.close = function () {
    //--
    this.isOpen = false;
    app.panels.close(this);
};

// Another tool was picked: a popover for a different tool closes.
ToolPopover.prototype.closeUnless = function (paintTool) {
    //--
    if (this.isOpen && this.paintTool != paintTool) {
        app.toolbar.close(this);
    }
};

ToolPopover.prototype.setSize = function (size) {
    //--
    size = clamp(size, 1, Globals.MAX_BRUSH_SIZE);
    if (size != app.device.getBrushSize(this.paintTool)) {
        app.device.setBrushSize(this.paintTool, size);
    }
    this.render();
};

ToolPopover.prototype.setOpacity = function (opacity) {
    //--
    opacity = clamp(opacity, 0, 100);
    if (opacity != app.device.getBrushOpacity(this.paintTool)) {
        app.device.setBrushOpacity(opacity, this.paintTool);
    }
    this.render();
};

// Shows the tool's values; a number field being typed into keeps its text unless `fields` is set.
ToolPopover.prototype.render = function (fields) {
    //--
    if (!this.isOpen) {
        return;
    }
    this.__renderValues(app.device.getBrushSize(this.paintTool), app.device.getBrushOpacity(this.paintTool), fields);
};

// Shows the panel for `paintTool` with `size` and `opacity`, without being open for the tools (the
// brush's values are not changed, the keys do nothing more): what a recording's player shows. The
// player closes it with app.panels.close().
ToolPopover.prototype.show = function (paintTool, size, opacity) {
    //--
    this.paintTool = valueTool(paintTool);
    this.widget.button = app.toolbar.paintTools[this.paintTool].button;
    this.el.title.textContent = TOOL_NAMES[this.paintTool];
    app.panels.open(this);
    this.__renderValues(size, opacity, true);
};

ToolPopover.prototype.__renderValues = function (size, opacity, fields) {
    //--
    var el = this.el;
    el['size-slider'].value = String(sizeToSlider(size));
    el['opacity-slider'].value = String(opacity);
    [[el['size-value'], size], [el['opacity-value'], opacity]].forEach(function (pair) {
        if (fields || document.activeElement !== pair[0]) {
            pair[0].value = String(pair[1]);
        }
    });
    [[el['size-presets'], size], [el['opacity-presets'], opacity]].forEach(function (pair) {
        pair[0].querySelectorAll('button').forEach(function (chip) {
            chip.setAttribute('aria-pressed', String(Number(chip.dataset.value) == pair[1]));
        });
    });
    renderDab(el.dab, this.paintTool, size, opacity);
};

ToolPopover.prototype.onKey = function (event) {
    //--
    if (event.ctrlKey || event.metaKey || event.altKey || isTyping(event) ||
        document.getElementById('mainframe').style.display == 'none') {
        return;
    }
    var tool = valueTool(app.device.paintTool);
    var kind, value;
    if (event.code == 'BracketLeft' || event.code == 'BracketRight') {
        var dir = (event.code == 'BracketRight') ? 1 : -1;
        if (event.shiftKey) {
            kind = 'opacity';
            value = clamp(app.device.getBrushOpacity(tool) + dir * KEY_OPACITY_STEP, 0, 100);
        } else {
            kind = 'size';
            value = sizeStep(app.device.getBrushSize(tool), dir);
        }
    } else if (!event.shiftKey && event.key.length == 1 && event.key >= '0' && event.key <= '9') {
        kind = 'opacity';
        value = (event.key == '0') ? 100 : Number(event.key) * 10;
    } else {
        return;
    }
    event.preventDefault();
    if (kind == 'size') {
        app.device.setBrushSize(tool, value);
    } else {
        app.device.setBrushOpacity(value, tool);
    }
    this.render(true);
    app.valuePreview.flash(tool, kind, value);
};

export { ToolPopover, sizeToSlider, sliderToSize };
