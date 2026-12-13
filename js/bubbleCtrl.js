/* Copyright 2014, Blaise Tine. */

import * as utils from './utils.js';

//--
var TouchEvent = utils.TouchEvent;

// The start button shows the value of the size and opacity controls, all four sharing it: its resting
// colour (the brush colour) is kept while any of them shows a value, and one timer ends a flash.
var display = { restColor: null, timer: 0 };

function showValue(ctrl, value) {
    //--
    window.clearTimeout(display.timer);
    display.timer = 0;
    if (display.restColor === null) {
        display.restColor = ctrl.style.backgroundColor;
    }
    ctrl.style.backgroundColor = '#fff';
    ctrl.innerHTML = value;
}

function hideValue(ctrl) {
    //--
    window.clearTimeout(display.timer);
    display.timer = 0;
    if (display.restColor !== null) {
        ctrl.style.backgroundColor = display.restColor;
        display.restColor = null;
    }
    ctrl.innerHTML = '';
}

//--
var BubbleCtrl = function (scaleValue, offsetValue, maxValue) {
    //--
    this.scaleValue  = scaleValue;
    this.offsetValue = offsetValue;
    this.maxValue    = maxValue;
    //--
    this.ctrl = null;
    //--
    this.handlerCB  = null;
    this.getValueCB = null;
    this.setValueCB = null;
    this.displayCB  = null;
    //--
    this.button = null;
    this.originalValue = null;
    this.currentValue  = null;
    this.prevPos = {x:0, y:0};
};

BubbleCtrl.prototype.init = function (handlerCB, getValueCB, setValueCB, displayCB) {
    //--
    this.ctrl = document.getElementById('startButton');
    this.handlerCB  = handlerCB;
    this.getValueCB = getValueCB;
    this.setValueCB = setValueCB;
    this.displayCB  = displayCB;
};

BubbleCtrl.prototype.onTouch = function (event) {
    //--
    var that = this;

    //
    this.originalValue = this.getValueCB();
    this.currentValue  = this.originalValue;

    //--
    this.button = event.target;

    //--
    showValue(this.ctrl, this.originalValue);

    //--
    this.handlerCB(function (event) {that.__onTouch(event);});
};

BubbleCtrl.prototype.onClick = function (event) {
    //--
    var that = this;

    //--
    showValue(this.ctrl, this.getValueCB());
    display.timer = window.setTimeout(function () { hideValue(that.ctrl); }, 300);
};

BubbleCtrl.prototype.__onTouch = function (event) {
    //--
    switch (event.etype) {
    case TouchEvent.MOVE:
        //--
        var pageX = event.touches[0].pageX;
        var pageY = event.touches[0].pageY;
        var target = document.elementFromPoint(event.touches[0].pageX, event.touches[0].pageY);
        if (target == this.button) {
            this.prevPos.x = pageX;
            this.prevPos.y = pageY;
            this.currentValue = this.originalValue;
        } else {
            var x = this.prevPos.x - pageX;
            var y = this.prevPos.y - pageY;
            var length = Math.sqrt(x * x + y * y);
            this.currentValue = Math.min(Math.floor(length * this.scaleValue + this.offsetValue), this.maxValue);
        }
        this.ctrl.innerHTML = this.currentValue;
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
        hideValue(this.ctrl);
        this.handlerCB(null);
        break;
    }
};

export { BubbleCtrl };
