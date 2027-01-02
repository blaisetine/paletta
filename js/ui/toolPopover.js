/* Copyright 2012, Blaise Tine. */

import { PaintTool, TOOL_NAMES, valueTool, sizeStep } from '../tools/paintTools.js';
import { renderDab } from './valuePreview.js';
import { Globals } from '../settings.js';
import { hasPresets, presetsOf, KIND_NAMES } from '../tools/presets.js';

var SLIDER_MAX = 1000;                  // the size slider's steps (logarithmic, 1 to MAX_BRUSH_SIZE px)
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

// Exact values for a tool, one row each: a slider and a number field for its size (the slider
// logarithmic) and opacity, with a preview of the dab. A tap on the selected tool's button opens it;
// it closes like the other panels (×, Escape, a tap outside, the button).
// For the brush and the pencil, a row of presets (tools/presets.js) comes first: the values below edit
// the one picked, and its own rows (Blending, pressure, grain, edge, Auto clean and Reset) come last.
//
// Shortcuts, for the current tool (the brush while the eyedropper or the hand is selected):
// [ and ] a size step, Shift+[ and Shift+] opacity -10 / +10 %, 1 to 9 opacity 10 to 90 %, 0 100 %.
var ToolPopover = function () {
    //--
    this.panel = null;
    this.body = null;       // its presets and details, under the header: scrolled in a short window
    this.paintTool = PaintTool.BRUSH;
    this.isOpen = false;
    // what app.toolbar.close() and the panel placement work with: the button it was opened from
    this.widget = { object: this, opened: false, button: null, buttonId: 'toolPopover' };
    this.el = {};
    this.kindsTool = -1;    // the tool the preset chips were made for
};

ToolPopover.prototype.init = function () {
    //--
    var that = this;
    var el = this.el;
    this.panel = document.getElementById('toolPopover');
    this.body = this.panel.querySelector('.panel-body');
    ['title', 'dab', 'kinds', 'kinds-legend', 'kind-chips', 'details', 'blending-row', 'autoClean-row', 'autoClean', 'reset']
        .forEach(function (id) { el[id] = document.getElementById('toolPopover-' + id); });

    //--
    document.getElementById('toolPopover-size-value').max = String(Globals.MAX_BRUSH_SIZE);
    document.getElementById('toolPopover-size-slider').max = String(SLIDER_MAX);
    var setter = function (set) { return function (v) { set(v); that.render(); }; };
    this.attrs = [
        this.__bindAttr('size', 1, Globals.MAX_BRUSH_SIZE, function (v) { that.setSize(v); }, sizeToSlider, sliderToSize),
        this.__bindAttr('opacity', 0, 100, function (v) { that.setOpacity(v); }),
        this.__bindAttr('blending', 0, 100, setter(function (v) { app.device.setBlending(v); })),
        this.__bindAttr('pressure', 0, 100, setter(function (v) { app.device.setPressureSize(that.paintTool, v); })),
        this.__bindAttr('grain', 0, 100, setter(function (v) { app.device.setGrain(that.paintTool, v); })),
        this.__bindAttr('edge', 0, 100, setter(function (v) { app.device.setEdge(that.paintTool, v); })),
    ];
    el.autoClean.addEventListener('change', function () {
        app.device.setAutoClean(el.autoClean.checked);
        that.render();
    }, false);
    el.reset.addEventListener('click', function () {
        app.presets.reset(that.paintTool);
        that.render(true);
    }, false);

    //--
    app.panels.register(this.panel, this, {outside: 'always'});
    window.addEventListener('keydown', function (event) { that.onKey(event); }, false);
};

// The slider and number field of value `name` (toolPopover-<name>-slider / -value), from `lo` to `hi`:
// the slider sets it as it moves (through toSlider / fromSlider when not linear); typing sets each valid
// value as it comes, and leaving the field (or Enter) brings it back in range.
ToolPopover.prototype.__bindAttr = function (name, lo, hi, set, toSlider, fromSlider) {
    //--
    var that = this;
    var slider = document.getElementById('toolPopover-' + name + '-slider');
    var field = document.getElementById('toolPopover-' + name + '-value');
    var step = Number(field.step) || 1;
    slider.addEventListener('input', function () {
        set(fromSlider ? fromSlider(Number(slider.value)) : Number(slider.value));
    }, false);
    field.addEventListener('input', function () {
        var v = Number(field.value);
        if (field.value !== '' && Number.isFinite(v) && v >= lo && v <= hi && Number.isInteger(v / step)) {
            set(v);
        }
    }, false);
    field.addEventListener('change', function () {
        if (field.value !== '' && Number.isFinite(Number(field.value))) {
            set(Math.min(Math.max(Math.round(Number(field.value) / step) * step, lo), hi));
        }
        that.render(true);
    }, false);
    return {
        // shows `v`; the field keeps the text being typed into it unless `fields` is set
        show: function (v, fields) {
            slider.value = String(toSlider ? toSlider(v) : v);
            if (fields || document.activeElement !== field) {
                field.value = String(v);
            }
        },
    };
};

// The preset chips of `paintTool` (none for a tool without presets).
ToolPopover.prototype.__buildKinds = function (paintTool) {
    //--
    var el = this.el;
    var has = hasPresets(paintTool);
    el.kinds.hidden = !has;
    el.details.hidden = !has;
    if (this.kindsTool === paintTool) {
        return;
    }
    this.kindsTool = paintTool;
    var row = el['kind-chips'];
    row.textContent = '';
    if (!has) {
        return;
    }
    el['kinds-legend'].textContent = KIND_NAMES[paintTool];
    el['blending-row'].hidden = el['autoClean-row'].hidden = (paintTool != PaintTool.BRUSH);
    presetsOf(paintTool).forEach(function (p) {
        var chip = document.createElement('button');
        chip.type = 'button';
        chip.className = 'toolPopover-preset toolPopover-kind';
        chip.textContent = p.label;
        chip.dataset.value = p.id;
        chip.setAttribute('aria-label', p.name);
        chip.title = p.name;
        chip.addEventListener('click', function () {
            app.presets.select(paintTool, p.id);
            app.toolPopover.render(true);
        }, false);
        row.appendChild(chip);
    });
};

// Opens it for `paintTool` beside the tool's button, or closes it when it is already open for that tool.
ToolPopover.prototype.toggle = function (paintTool) {
    //--
    if (this.isOpen && this.paintTool == paintTool) {
        app.toolbar.close(this);
    } else {
        this.open(paintTool);
    }
};

ToolPopover.prototype.open = function (paintTool) {
    //--
    if (this.widget.button) {
        this.widget.button.classList.remove('is-open');
    }
    this.paintTool = valueTool(paintTool);
    this.widget.button = app.toolbar.paintTools[this.paintTool].button;
    this.widget.button.classList.add('is-open');
    this.el.title.textContent = TOOL_NAMES[this.paintTool];
    this.__buildKinds(this.paintTool);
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
    this.__renderValues(app.device.getBrushSize(this.paintTool), app.device.getBrushOpacity(this.paintTool), fields, app.presets);
};

// Shows the panel for `paintTool` with `size` and `opacity`, and the presets as `presets` (a Presets)
// has them, without being open for the tools (the brush's values are not changed, the keys do nothing
// more): what a recording's player shows. The player closes it with app.panels.close().
ToolPopover.prototype.show = function (paintTool, size, opacity, presets) {
    //--
    this.paintTool = valueTool(paintTool);
    this.widget.button = app.toolbar.paintTools[this.paintTool].button;
    this.el.title.textContent = TOOL_NAMES[this.paintTool];
    this.__buildKinds(this.paintTool);
    app.panels.open(this);
    this.__renderValues(size, opacity, true, presets);
};

ToolPopover.prototype.__renderValues = function (size, opacity, fields, presets) {
    //--
    var el = this.el, tool = this.paintTool, attrs = this.attrs;
    var preset = (presets && hasPresets(tool)) ? presets.preset(tool) : null;
    if (preset) {
        var values = presets.values(tool);
        el['kind-chips'].querySelectorAll('button').forEach(function (chip) {
            chip.setAttribute('aria-pressed', String(chip.dataset.value === preset.id));
            chip.dataset.modified = String(presets.isModified(tool, chip.dataset.value));
        });
        if (values.blending !== undefined) {
            attrs[2].show(values.blending, fields);
        }
        if (values.autoClean !== undefined) {
            el.autoClean.checked = values.autoClean;
        }
        attrs[3].show(values.pressureSize, fields);
        attrs[4].show(values.grain, fields);
        attrs[5].show(values.edge, fields);
        el.reset.disabled = !presets.isModified(tool);
        el.reset.textContent = 'Reset ' + preset.name;
    }
    attrs[0].show(size, fields);
    attrs[1].show(opacity, fields);
    renderDab(el.dab, tool, size, opacity, (preset && preset.grey !== undefined) ? preset.grey : undefined);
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
