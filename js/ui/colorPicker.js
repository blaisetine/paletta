/* Copyright 2014, Blaise Tine. */

import * as utils from '../utils.js';
import { PaintTool } from '../tools/paintTools.js';

//--
var TouchEvent = utils.TouchEvent;

var ColorPicker = function () {
    //--
    this.colorPicker = null;
    this.valuePanel  = null;
    this.valueKnob   = null;
    this.huePanel    = null;
    this.hueKnob     = null;
    this.colorR      = null;
    this.colorG      = null;
    this.colorB      = null;
    this.startButton = null;
    this.colorsTab   = null;
    this.swatchesTab = null;
    this.colors      = null;
    this.swatches    = null;

    //--
    this.valuePanelPos = null;
    this.huePanelPos = null;

    //--
    this.colorHSV = null;

    //--
    this.panelPositionChanged = true;
};

ColorPicker.prototype.init = function () {
    var that = this;

    //--
    this.colorPicker = document.getElementById('colorPicker');
    this.valuePanel  = document.getElementById('colorPicker-valuePanel');
    this.valueKnob   = document.getElementById('colorPicker-valueKnob');
    this.huePanel    = document.getElementById('colorPicker-huePanel');
    this.hueKnob     = document.getElementById('colorPicker-hueKnob');
    this.colorR      = document.getElementById('colorPicker-colorR');
    this.colorG      = document.getElementById('colorPicker-colorG');
    this.colorB      = document.getElementById('colorPicker-colorB');
    this.startButton = document.getElementById('startButton');
    this.colorsTab   = document.getElementById('colorPicker-tabs-colors');
    this.swatchesTab = document.getElementById('colorPicker-tabs-swatches');
    this.colors      = document.getElementById('colorPicker-colors');
    this.swatches    = document.getElementById('colorPicker-swatches');

    //--
    function __onColorChangeHandler(event) {
        function channel(input) {
            var v = parseInt(input.value, 10);
            v = isNaN(v) ? 0 : Math.max(0, Math.min(255, v));
            input.value = v;
            return v;
        }
        var rgb = (channel(that.colorR) << 16) | (channel(that.colorG) << 8) | channel(that.colorB);
        that.__setColor(rgb, false);
    }
    this.colorR.addEventListener('change', __onColorChangeHandler, false);
    this.colorG.addEventListener('change', __onColorChangeHandler, false);
    this.colorB.addEventListener('change', __onColorChangeHandler, false);

    //--
    this.colorsTab.addEventListener('click',
        function (event) {
            that.swatchesTab.classList.remove('selected');
            that.swatches.style.display = 'none';
            that.colorsTab.classList.add('selected');
            that.colors.style.display   = 'block';
        }, false);

    //--
    this.swatchesTab.addEventListener('click',
        function (event) {
            that.colorsTab.classList.remove('selected');
            that.colors.style.display   = 'none';
            that.swatchesTab.classList.add('selected');
            that.swatches.style.display = 'block';
        }, false);

    //--
    this.swatches.addEventListener('click',
        function (event) {
            that.onClickSwatches(event);
        }, false);

    //--
    for (var j = 0; j < 8; ++j) {
        for (var i = 0; i < 8; ++i) {
            var div = document.createElement('div');
            div.className = 'swatch';
            this.swatches.appendChild(div);
        }
    }

    //--
    app.panels.register(this.colorPicker, this, {outside: 'compact', onMoved: function () { that.panelPositionChanged = true; }});
    app.touch.attach(this.valuePanel, TouchEvent.ALL, function (event) {that.onTouchValue(event);});
    app.touch.attach(this.huePanel, TouchEvent.ALL, function (event) {that.onTouchHue(event);});
};

ColorPicker.prototype.open = function () {
    //--
    this.setColor(app.device.getBrushColor());
    app.panels.open(this);
    return true;
};

ColorPicker.prototype.close = function () {
    //--
    app.panels.close(this);
};

ColorPicker.prototype.getColor = function (event) {
    return this.colorHSV;
}
;
ColorPicker.prototype.setColor = function (rgb) {
    this.__setColor(rgb, true);
};

ColorPicker.prototype.__setColor = function (rgb, updateRGBControls) {
    //--
    this.showColor(rgb, updateRGBControls);

    //--
    // only a real color change cleans the brush's mixed paint
    if ((rgb & 0xffffff) != (app.device.getBrushColor() & 0xffffff)) {
        app.device.setBrushColor(rgb);
    }
};

// Shows `rgb` on the wheel, the sample and (unless `updateRGBControls` is false) the fields, without
// making it the brush's colour: what a recording's player shows.
ColorPicker.prototype.showColor = function (rgb, updateRGBControls) {
    //--
    this.__show(utils.rgb2hsv(rgb), rgb, updateRGBControls);
};

// Shows the colour of `hsv` ({h, s, v}) as a drag on the wheel leaves it: what a recording's player shows.
ColorPicker.prototype.showHSV = function (hsv) {
    //--
    this.__show({h: hsv.h, s: hsv.s, v: hsv.v}, utils.hsv2rgb(hsv), true);
};

ColorPicker.prototype.__show = function (hsv, rgb, updateRGBControls) {
    //--
    var vx = Math.round((hsv.s) / (100/200)) - 5;
    var vy = Math.round((100 - hsv.v) / (100/200)) - 5;
    var hy = 200 - 1 - Math.round(hsv.h / (360/200));

    //--
    this.colorHSV = hsv;
    this.__updateValueControls(vx, vy);
    this.__updateHueControls(hy, hsv.h);

    //--
    if (updateRGBControls !== false) {
        this.__updateRGBControls(rgb);
    }

    //--
    var hex = utils.rgb2hex(rgb);
    this.__updateSampleControl(hex);
};

ColorPicker.prototype.__updateValueControls = function (x, y) {
    //--
    this.valueKnob.style.left = x + "px";
    this.valueKnob.style.top = y + "px";
};

ColorPicker.prototype.__updateHueControls = function (y, h) {
    //--
    this.hueKnob.style.top = y + "px";
    //--
    var bgColor = utils.rgb2hex(utils.hsv2rgb({h:h, s:100, v:100}));
    this.valuePanel.style.backgroundColor = bgColor;
};

ColorPicker.prototype.__updateRGBControls = function (rgb) {
    //--
    this.colorR.value = (rgb >> 16) & 0xff;
    this.colorG.value = (rgb >> 8) & 0xff;
    this.colorB.value = rgb & 0xff;
};

ColorPicker.prototype.__updateSampleControl = function (hex) {
    //--
    this.startButton.style.backgroundColor = hex;
};

ColorPicker.prototype.__updatePanelPosition = function () {
    //--
    this.valuePanelPos = this.valuePanel.getBoundingClientRect();
    this.huePanelPos = this.huePanel.getBoundingClientRect();
    this.panelPositionChanged = false;
};

ColorPicker.prototype.onTouchValue = function (event) {
    //--
    if (event.etype == TouchEvent.END) {
        app.device.setBrushColor(utils.hsv2rgb(this.colorHSV));
        return;
    }

    //--
    if (this.panelPositionChanged) {
        this.__updatePanelPosition();
    }

    var x = event.touches[0].pageX - this.valuePanelPos.left - 5;
    var y = event.touches[0].pageY - this.valuePanelPos.top - 5;
    x = Math.max(-5, Math.min(x, 194));
    y = Math.max(-5, Math.min(y, 194));

    var s = Math.round((x + 5) * (100/200));
    var v = 100 - Math.round((y + 5) * (100/200));
    s = Math.max(0, Math.min(s, 100));
    v = Math.max(0, Math.min(v, 100));

    //--
    this.colorHSV.s = s;
    this.colorHSV.v = v;
    this.__updateValueControls(x, y);
    var rgb = utils.hsv2rgb(this.colorHSV);
    var hex = utils.rgb2hex(rgb);
    this.__updateRGBControls(rgb);
    this.__updateSampleControl(hex);

    //--
    event.stopPropagation();
};

ColorPicker.prototype.onTouchHue = function (event) {
    //--
    if (event.etype == TouchEvent.END) {
        app.device.setBrushColor(utils.hsv2rgb(this.colorHSV));
        return;
    }
    //--
    if (this.panelPositionChanged) {
        this.__updatePanelPosition();
    }

    var y = event.touches[0].pageY - this.huePanelPos.top - 1;
    y = Math.max(-1, Math.min(y, 199));

    var h = Math.round((200 - y - 1) * (360/200));
    h = Math.max(0, Math.min(h, 360));

    //--
    this.colorHSV.h = h;
    this.__updateHueControls(y, h);
    var rgb = utils.hsv2rgb(this.colorHSV);
    var hex = utils.rgb2hex(rgb);
    this.__updateRGBControls(rgb);
    this.__updateSampleControl(hex);

    //--
    event.stopPropagation();
};

// The swatch colours as '#rrggbb', '' for an empty one.
ColorPicker.prototype.getSwatches = function () {
    //--
    return Array.prototype.map.call(this.swatches.children, function (swatch) {
        var color = swatch.style.backgroundColor;
        return color ? utils.csscolor2hex(color).toLowerCase() : '';
    });
};

ColorPicker.prototype.setSwatches = function (colors) {
    //--
    Array.prototype.forEach.call(this.swatches.children, function (swatch, i) {
        swatch.style.backgroundColor = colors[i] || '';
    });
};

ColorPicker.prototype.onClickSwatches = function (event) {
    //--
    var swatch = event.target;
    if (swatch.className != 'swatch') {
        return;
    }

    if (app.device.paintTool == PaintTool.EYEDROPPER) {
        //--
        var rgb = utils.hsv2rgb(this.colorHSV);
        var hex = utils.rgb2hex(rgb);
        swatch.style.backgroundColor = hex;
        app.preferences.save('swatches', this.getSwatches());
    } else {
        //--
        var color = swatch.style.backgroundColor;
        if (color != "") {
            var hex = utils.csscolor2hex(color);
            var rgb = utils.hex2rgb(hex);
            this.setColor(rgb);
        }
    }
};

export { ColorPicker };
