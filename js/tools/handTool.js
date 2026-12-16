/* Copyright 2012, Blaise Tine. */

import * as utils from '../utils.js';
import { PaintTool, PaintToolBase } from './paintTools.js';

//--
var TouchEvent = utils.TouchEvent;

//--
var SCALE_MAX   = 4.0;      // for targets without their own limits (the reference panel)
var SCALE_MIN   = 0.25;

// Two taps (one finger or two) this close in time and place return the view to the fit.
var TAP_MS      = 300;
var TAP_SLOP_PX = 10;
var DOUBLE_TAP_MS = 400;

var HandTool = function () {
    //--
    var that = this;

    //--
    PaintToolBase.call(this, PaintTool.HANDTOOL);

    //--
    this.target = null;
    this.prevPosition = {x:0, y:0};
    this.cvTransform = null;
    this.distance = 0.0;
    this.transformMode = null;
    this.enabled = false;
    this.transient = false;     // bound for one pinch only, see Device.__onRebaseline
    this.savedTransform = null;
    this.centroid = {x:0, y:0};
    this.keydown = null;
    this.keyup = null;
    this.rotateKey = false;
    this.keydownRotate = false;
    this.tapStart = null;       // {time, x, y, fingers} of the current gesture, while it can be a tap
    this.lastTap = null;        // {time, x, y, fingers} of the last tap

    //--
    this.keydown = function (event) {
        if (event.keyCode == "82") {
            that.rotateKey = true;
        } else if ((event.ctrlKey || event.metaKey) && event.key == '0' && app.device.canvasWidth) {
            event.preventDefault();             // the page zoom is not ours to reset
            app.device.fitView();
        }
    };

    //--
    this.keyup = function (event) {
        if (event.keyCode == "82") {
            that.rotateKey = false;
        }
    };
};

HandTool.prototype = new PaintToolBase();
HandTool.prototype.constructor = HandTool;

HandTool.prototype.init = function () {
    //--
    // the R key turns the wheel into rotation whether or not the tool is bound
    window.addEventListener("keydown", this.keydown, false);
    window.addEventListener("keyup", this.keyup, false);
};

HandTool.prototype.bind = function (target, options) {
    //--
    var that = this;

    //--
    if (this.target) {
        this.unbind();
    }

    //--
    this.target = target;
    this.cvTransform = target.cvTransform;
    this.transient = !!(options && options.transient);
    this.savedTransform = {tx: target.cvTransform.tx, ty: target.cvTransform.ty, s: target.cvTransform.s, r: target.cvTransform.r,
                           fit: !!target.viewIsFit};

    //--
    target.setInputCallback(function (event) {that.onTouch(event);});

    //--
    target.canvas.className = "canvas_move";
    if (target.stage) {
        target.stage.className = "canvas_move";
    }
};

HandTool.prototype.unbind = function () {
    //--
    this.target.canvas.className = "canvas_draw";
    if (this.target.stage) {
        this.target.stage.className = "";
    }
    this.target.setInputCallback(null);
    this.target = null;
};

HandTool.prototype.open = function () {
    //--
    app.toolbar.selectPaintTool(this.paintTool);

    //--
    this.enabled = true;

    return false;
};

HandTool.prototype.close = function () {
    //--
    if (this.target) {
        this.unbind();
    }
    //--
    this.enabled = false;
};

HandTool.prototype.drag = function (deltaX, deltaY) {
    //--
    this.cvTransform.tx += deltaX;
    this.cvTransform.ty += deltaY;
    //--
    setView(this.target, this.cvTransform);
};

// The device keeps part of the canvas on screen; the reference panel takes any view.
function setView(target, cv) {
    //--
    if (target.setView) {
        target.setView(cv);
    } else {
        target.updateTransform(cv);
    }
}

// Scales by k and rotates by a (radians) about screen point (pageX, pageY): the canvas point under it
// stays under it. The CSS transform is translate(T) scale(s) rotate(r) about the canvas centre C0,
// so a canvas point p shows at C0 + T + s·R(r)·(p - c).
HandTool.prototype.transformAt = function (target, pageX, pageY, k, a) {
    //--
    this.transformAround(target, pageX, pageY, pageX, pageY, k, a);
};

// The canvas point under (x0, y0) moves under (x1, y1), scaled by k and rotated by a:
//   s' = clamp(k·s), r' = r + a, T' = m1 - C0 + k'·R(a)·(C0 + T - m0), k' = s'/s.
HandTool.prototype.transformAround = function (target, x0, y0, x1, y1, k, a) {
    //--
    var cv = target.cvTransform;
    var canvas = target.canvas;
    var c0x = canvas.offsetLeft + canvas.width / 2;
    var c0y = canvas.offsetTop + canvas.height / 2;
    var limits = target.scaleLimits ? target.scaleLimits() : {min: SCALE_MIN, max: SCALE_MAX};
    var s = Math.min(Math.max(cv.s * k, Math.min(limits.min, cv.s)), Math.max(limits.max, cv.s));
    var kk = s / cv.s;
    var vx = c0x + cv.tx - x0, vy = c0y + cv.ty - y0;
    var cos = Math.cos(a), sin = Math.sin(a);
    cv.tx = x1 - c0x + kk * (cos * vx - sin * vy);
    cv.ty = y1 - c0y + kk * (sin * vx + cos * vy);
    cv.s = s;
    cv.r += a;
    setView(target, cv);
};

// A gesture that ends quickly where it began is a tap; a second tap with as many fingers returns
// the device's view to the fit.
HandTool.prototype.__trackTap = function (event) {
    //--
    var touches = event.touches;
    var x = touches[0].pageX, y = touches[0].pageY;
    switch (event.etype) {
    case TouchEvent.START:
        if (!this.tapStart) {
            this.tapStart = {time: event.timeStamp, x: x, y: y, fingers: touches.length};
        } else if (touches.length > this.tapStart.fingers) {
            this.tapStart.fingers = touches.length;     // the second finger of a two-finger tap
        }
        break;
    case TouchEvent.MOVE:
        if (this.tapStart && utils.distance(this.tapStart.x, this.tapStart.y, x, y) > TAP_SLOP_PX) {
            this.tapStart = null;
        }
        break;
    case TouchEvent.END:
        var tap = this.tapStart;
        this.tapStart = null;
        if (!tap || event.timeStamp - tap.time > TAP_MS) {
            this.lastTap = null;
            return;
        }
        var last = this.lastTap;
        if (last && last.fingers == tap.fingers && tap.time - last.time < DOUBLE_TAP_MS
         && utils.distance(last.x, last.y, tap.x, tap.y) < 4 * TAP_SLOP_PX && this.target.fitView) {
            this.lastTap = null;
            this.target.fitView();
            return;
        }
        this.lastTap = tap;
        break;
    default:
        this.tapStart = null;
        break;
    }
};

HandTool.prototype.onTouch = function (event) {
    //--
    var touches = event.touches;
    if (!event.discard) {
        this.__trackTap(event);
    }
    switch (event.etype) {
    case TouchEvent.START:
        //--
        if (touches.length == 1) {
            this.prevPosition.x = touches[0].pageX;
            this.prevPosition.y = touches[0].pageY;
            this.transformMode = 'drag';
        } else if (touches.length == 2) {
            this.distance = utils.distance(touches[0].pageX, touches[0].pageY, touches[1].pageX, touches[1].pageY);
            this.angle = utils.angle(touches[0].pageX, touches[0].pageY, touches[1].pageX, touches[1].pageY);
            this.centroid.x = (touches[0].pageX + touches[1].pageX) / 2;
            this.centroid.y = (touches[0].pageY + touches[1].pageY) / 2;
            this.transformMode = 'gesture';
        } else {
            this.transformMode = null;
        }
        break;
    case TouchEvent.MOVE:
        //--
        if (this.transformMode == 'drag') {
            var deltaX = touches[0].pageX - this.prevPosition.x;
            var deltaY = touches[0].pageY - this.prevPosition.y;
            this.prevPosition.x = touches[0].pageX;
            this.prevPosition.y = touches[0].pageY;
            this.drag(deltaX, deltaY);
        } else if (this.transformMode == 'gesture' && touches.length >= 2) {
            var distance = utils.distance(touches[0].pageX, touches[0].pageY, touches[1].pageX, touches[1].pageY);
            var angle = utils.angle(touches[0].pageX, touches[0].pageY, touches[1].pageX, touches[1].pageY);
            var cx = (touches[0].pageX + touches[1].pageX) / 2;
            var cy = (touches[0].pageY + touches[1].pageY) / 2;
            this.transformAround(this.target, this.centroid.x, this.centroid.y, cx, cy,
                                 (this.distance > 0) ? distance / this.distance : 1, angle - this.angle);
            this.distance = distance;
            this.angle = angle;
            this.centroid.x = cx;
            this.centroid.y = cy;
        }
        break;
    case TouchEvent.END:
    case TouchEvent.CANCEL:
        //--
        this.transformMode = null;
        if (event.discard && this.savedTransform) {
            // the gesture was a palm: put the view back
            var cv = this.cvTransform;
            cv.tx = this.savedTransform.tx; cv.ty = this.savedTransform.ty;
            cv.s = this.savedTransform.s; cv.r = this.savedTransform.r;
            this.target.__fitting = this.savedTransform.fit;    // an automatic fit stays one
            this.target.updateTransform(cv);
            this.target.__fitting = false;
        }
        if (this.transient) {
            this.unbind();
        }
        break;
    }
    event.stopPropagation();
};

export { HandTool };
