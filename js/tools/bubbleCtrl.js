/* Copyright 2014, Blaise Tine. */

import * as utils from '../utils.js';

//--
var TouchEvent = utils.TouchEvent;

// A sideways drag that changes a value: it moves from the value at the press by the signed horizontal
// travel from the press point, right for more and left for less; vertical travel is ignored. The
// mapping is linear (`scaleValue` a px) unless `map(start, dx)` is given (the size tools' is
// logarithmic). Lifting the finger sets the value; a cancelled drag, or one back at its start, leaves it.
var BubbleCtrl = function (scaleValue, offsetValue, maxValue, map) {
    //--
    this.scaleValue  = scaleValue;
    this.offsetValue = offsetValue;     // the least value
    this.maxValue    = maxValue;
    this.map         = map || null;
    //--
    this.handlerCB  = null;
    this.getValueCB = null;
    this.setValueCB = null;
    this.displayCB  = null;             // shows a value while it changes
    this.onEnd      = null;             // after the drag, set or not
    //--
    this.originalValue = null;
    this.currentValue  = null;
    this.anchorX = 0;
};

BubbleCtrl.prototype.init = function (handlerCB, getValueCB, setValueCB, displayCB) {
    //--
    this.handlerCB  = handlerCB;
    this.getValueCB = getValueCB;
    this.setValueCB = setValueCB;
    this.displayCB  = displayCB;
};

// The value a drag of `dx` px gives from `start`, rounded and kept in range.
BubbleCtrl.prototype.valueAt = function (start, dx) {
    //--
    var v = this.map ? this.map(start, dx) : start + dx * this.scaleValue;
    return Math.min(Math.max(Math.round(v), this.offsetValue), this.maxValue);
};

// `start` is the press point (the event's own point otherwise).
BubbleCtrl.prototype.onTouch = function (event, start) {
    //--
    var that = this;

    //--
    this.originalValue = this.getValueCB();
    this.currentValue  = this.originalValue;
    this.anchorX = (start || event.touches[0]).pageX;

    //--
    this.handlerCB(function (event) {that.__onTouch(event);});
    this.__onTouch(event);
};

BubbleCtrl.prototype.__onTouch = function (event) {
    //--
    switch (event.etype) {
    case TouchEvent.MOVE:
        //--
        this.currentValue = this.valueAt(this.originalValue, event.touches[0].pageX - this.anchorX);
        if (this.displayCB != null) {
            this.displayCB(this.currentValue);
        }
        break;
    case TouchEvent.END:
    case TouchEvent.CANCEL:
        //--
        if (event.etype == TouchEvent.END && this.currentValue != this.originalValue) {
            this.setValueCB(this.currentValue);
        } else if (this.displayCB != null) {
            this.displayCB(this.originalValue);   // revert the live preview
        }
        //--
        this.handlerCB(null);
        if (this.onEnd != null) {
            this.onEnd();
        }
        break;
    }
};

export { BubbleCtrl };
