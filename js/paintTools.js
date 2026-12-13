/* Copyright 2014, Blaise Tine. */

import { BubbleCtrl } from './bubbleCtrl.js';
import { Globals } from './settings.js';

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

var PaintToolBase = function (paintTool) {
    //--
    this.paintTool = paintTool;
};

PaintToolBase.prototype.onTouch = function (event, start) {
    //--
    app.toolbar.selectPaintTool(this.paintTool);
    this.bubbleCtrl.onTouch(event, start);
};

PaintToolBase.prototype.onClick = function (event) {
    //--
    app.toolbar.selectPaintTool(this.paintTool);
    this.bubbleCtrl.onClick(event);
};

///////////////////////////////////////////////////////////////////////////////

var BrushTool = function () {
    //--
    PaintToolBase.call(this, PaintTool.BRUSH);
    //--
    this.bubbleCtrl = new BubbleCtrl(1/4, 1, Globals.MAX_BRUSH_SIZE);
};

BrushTool.prototype = new PaintToolBase();
BrushTool.prototype.constructor = BrushTool;

BrushTool.prototype.init = function () {
    //--
    var that = this;

    //--
    this.bubbleCtrl.init(
        function (handler) {
            that.widget.toolbar.pageSlider.setTouchHandler(handler);
        },
        function () {
            return app.device.getBrushSize(that.paintTool);
        },
        function (value) {
            app.device.setBrushSize(that.paintTool, value);
        },
        null
    );
};

///////////////////////////////////////////////////////////////////////////////

var PencilTool = function () {
    //--
    PaintToolBase.call(this, PaintTool.PENCIL);
    //--
    this.bubbleCtrl = new BubbleCtrl(1/4, 1, Globals.MAX_BRUSH_SIZE);
};

PencilTool.prototype = new PaintToolBase();
PencilTool.prototype.constructor = PencilTool;

PencilTool.prototype.init = function () {
    //--
    var that = this;

    //--
    this.bubbleCtrl.init(
        function (handler) {
            that.widget.toolbar.pageSlider.setTouchHandler(handler);
        },
        function () {
            return app.device.getBrushSize(that.paintTool);
        },
        function (value) {
            app.device.setBrushSize(that.paintTool, value);
        },
        null
    );
};

///////////////////////////////////////////////////////////////////////////////

var EraserTool = function () {
    //--
    PaintToolBase.call(this, PaintTool.ERASER);
    //--
    this.bubbleCtrl = new BubbleCtrl(1/4, 1, Globals.MAX_BRUSH_SIZE);
};

EraserTool.prototype = new PaintToolBase();
EraserTool.prototype.constructor = EraserTool;

EraserTool.prototype.init = function () {
    //--
    var that = this;
    //--
    this.bubbleCtrl.init(
        function (handler) {
            that.widget.toolbar.pageSlider.setTouchHandler(handler);
        },
        function () {
            return app.device.getBrushSize(that.paintTool);
        },
        function (value) {
            app.device.setBrushSize(that.paintTool, value);
        },
        null
    );
};

///////////////////////////////////////////////////////////////////////////////

// The palette knife: smears the paint on the canvas without adding any (Device.__dab).
var PaletteKnifeTool = function () {
    //--
    PaintToolBase.call(this, PaintTool.KNIFE);
    //--
    this.bubbleCtrl = new BubbleCtrl(1/4, 1, Globals.MAX_BRUSH_SIZE);
};

PaletteKnifeTool.prototype = new PaintToolBase();
PaletteKnifeTool.prototype.constructor = PaletteKnifeTool;
PaletteKnifeTool.prototype.init = EraserTool.prototype.init;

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

var OpacityTool = function () {
    //--
    this.bubbleCtrl = new BubbleCtrl(1/2, 0, 100);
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
            return app.device.getBrushOpacity();
        },
        function (value) {
            app.device.setBrushOpacity(value);
        },
        null
    );
};

OpacityTool.prototype.onTouch = function (event, start) {
    //--
    this.bubbleCtrl.onTouch(event, start);
};

OpacityTool.prototype.onClick = function (event) {
    //--
    this.bubbleCtrl.onClick(event);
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

export { PaintTool, PaintToolBase, BrushTool, PencilTool, EraserTool, PaletteKnifeTool, EyeDropperTool, OpacityTool, CleanBrushTool };
