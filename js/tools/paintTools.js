/* Copyright 2014, Blaise Tine. */

import { BubbleCtrl } from './bubbleCtrl.js';
import { Globals } from '../settings.js';

//--
var PaintTool = {
    BRUSH:      0,
    PENCIL:     1,
    ERASER:     2,
    EYEDROPPER: 3,
    HANDTOOL:   4,
    KNIFE:      5,
    MAXVALUE:   6,
};

///////////////////////////////////////////////////////////////////////////////

// The tools with a size and an opacity, and their names in the preview and the popover.
var VALUE_TOOLS = [PaintTool.BRUSH, PaintTool.PENCIL, PaintTool.ERASER, PaintTool.KNIFE];
var TOOL_NAMES = ['Brush', 'Pencil', 'Eraser', '', '', 'Palette knife'];

// The tool whose opacity the opacity button and the shortcuts change: the current one, or the brush
// while a tool without one (the eyedropper, the hand) is selected.
function valueTool(paintTool) {
    //--
    return (VALUE_TOOLS.indexOf(paintTool) >= 0) ? paintTool : PaintTool.BRUSH;
}

// Size drags are logarithmic: each SIZE_TRAVEL px multiplies the size by SIZE_GROWTH, so small sizes
// get fine control and large ones still move quickly (about 750 px from 1 to 64, 180 px from 24 to 64).
var SIZE_GROWTH = 1.25;
var SIZE_TRAVEL = 40;

function sizeMap(start, dx) {
    //--
    return start * Math.pow(SIZE_GROWTH, dx / SIZE_TRAVEL);
}

// One size step up (dir > 0) or down: a SIZE_GROWTH factor, at least 1 px.
function sizeStep(size, dir) {
    //--
    var v = (dir > 0) ? Math.max(size + 1, Math.round(size * SIZE_GROWTH))
                      : Math.min(size - 1, Math.round(size / SIZE_GROWTH));
    return Math.min(Math.max(v, 1), Globals.MAX_BRUSH_SIZE);
}

///////////////////////////////////////////////////////////////////////////////

var PaintToolBase = function (paintTool) {
    //--
    this.paintTool = paintTool;
};

// A sideways drag on the button selects the tool and changes its size.
PaintToolBase.prototype.onTouch = function (event, start) {
    //--
    app.toolPopover.closeUnless(this.paintTool);
    app.toolbar.selectPaintTool(this.paintTool);
    this.bubbleCtrl.onTouch(event, start);
};

// The first tap selects the tool; a tap on the selected tool opens (or closes) its popover.
PaintToolBase.prototype.onClick = function (event) {
    //--
    var selected = (app.toolbar.paintTool == this.paintTool);
    app.toolbar.selectPaintTool(this.paintTool);
    if (selected) {
        app.toolPopover.toggle(this.paintTool);
    } else {
        app.toolPopover.closeUnless(this.paintTool);
    }
};

PaintToolBase.prototype.init = function () {
    //--
    var that = this;
    this.bubbleCtrl = new BubbleCtrl(0, 1, Globals.MAX_BRUSH_SIZE, sizeMap);
    this.bubbleCtrl.init(
        function (handler) {
            that.widget.toolbar.pageSlider.setTouchHandler(handler);
        },
        function () {
            return app.device.getBrushSize(that.paintTool);
        },
        function (value) {
            app.device.setBrushSize(that.paintTool, value);
            app.toolPopover.render();
        },
        function (value) {
            app.valuePreview.show(that.paintTool, 'size', value);
        }
    );
    this.bubbleCtrl.onEnd = function () { app.valuePreview.hide(); };
};

///////////////////////////////////////////////////////////////////////////////

var BrushTool = function () {
    //--
    PaintToolBase.call(this, PaintTool.BRUSH);
};

BrushTool.prototype = new PaintToolBase();
BrushTool.prototype.constructor = BrushTool;

///////////////////////////////////////////////////////////////////////////////

var PencilTool = function () {
    //--
    PaintToolBase.call(this, PaintTool.PENCIL);
};

PencilTool.prototype = new PaintToolBase();
PencilTool.prototype.constructor = PencilTool;

///////////////////////////////////////////////////////////////////////////////

var EraserTool = function () {
    //--
    PaintToolBase.call(this, PaintTool.ERASER);
};

EraserTool.prototype = new PaintToolBase();
EraserTool.prototype.constructor = EraserTool;

///////////////////////////////////////////////////////////////////////////////

// The palette knife: smears the paint on the canvas without adding any (Device.__dab).
var PaletteKnifeTool = function () {
    //--
    PaintToolBase.call(this, PaintTool.KNIFE);
};

PaletteKnifeTool.prototype = new PaintToolBase();
PaletteKnifeTool.prototype.constructor = PaletteKnifeTool;

///////////////////////////////////////////////////////////////////////////////

var EyeDropperTool = function () {
    //--
    PaintToolBase.call(this, PaintTool.EYEDROPPER);
};

EyeDropperTool.prototype = new PaintToolBase();
EyeDropperTool.prototype.constructor = EyeDropperTool;

EyeDropperTool.prototype.init = function () {
    //--
};

EyeDropperTool.prototype.open = function () {
    //--
    app.toolbar.selectPaintTool(this.paintTool);
    app.eyeDropper.open(false);
    return false;
};

EyeDropperTool.prototype.close = function () {
    //--
    app.eyeDropper.close();
};

///////////////////////////////////////////////////////////////////////////////

// The opacity button: a sideways drag changes the opacity of the current tool (valueTool), 0.4 % a
// px; a tap opens the popover.
var OpacityTool = function () {
    //--
    this.bubbleCtrl = new BubbleCtrl(0.4, 0, 100);
};

OpacityTool.prototype.init = function () {
    //--
    var that = this;

    //--
    this.bubbleCtrl.init(
        function (handler) {
            that.widget.toolbar.pageSlider.setTouchHandler(handler);
        },
        function () {
            return app.device.getBrushOpacity(valueTool(app.device.paintTool));
        },
        function (value) {
            app.device.setBrushOpacity(value, valueTool(app.device.paintTool));
            app.toolPopover.render();
        },
        function (value) {
            app.valuePreview.show(valueTool(app.device.paintTool), 'opacity', value);
        }
    );
    this.bubbleCtrl.onEnd = function () { app.valuePreview.hide(); };
};

OpacityTool.prototype.onTouch = function (event, start) {
    //--
    this.bubbleCtrl.onTouch(event, start);
};

OpacityTool.prototype.onClick = function (event) {
    //--
    app.toolPopover.toggle(valueTool(app.device.paintTool), this.widget.button);
};

///////////////////////////////////////////////////////////////////////////////

var CleanBrushTool = function () {
    //--
};

CleanBrushTool.prototype.init = function () {
    //--
    this.isDirty(false);
};

CleanBrushTool.prototype.open = function () {
    //--
    app.device.cleanBrush();
    this.isDirty(false);
    return false;
};

CleanBrushTool.prototype.isDirty = function (isDirty) {
    //--
    app.toolbar.disable(this.widget, !isDirty);
};

export { PaintTool, VALUE_TOOLS, TOOL_NAMES, valueTool, sizeMap, sizeStep, PaintToolBase, BrushTool, PencilTool, EraserTool, PaletteKnifeTool, EyeDropperTool, OpacityTool, CleanBrushTool };
