/* Copyright 2014, Blaise Tine. */

import { toast } from './ui/toast.js';

var Globals = {        
    MAX_CANVAS_WIDTH:       2048,
    MAX_CANVAS_HEIGHT:      2048,
    MIN_CANVAS_WIDTH:       64,
    MIN_CANVAS_HEIGHT:      64,
    DEFAULT_CANVAS_COLOR:   0xffffff, // white
    MAX_BRUSH_SIZE:         64,                
    DEFAULT_BRUSH_SIZE:     24,
    DEFAULT_PENCIL_SIZE:    4,
    DEFAULT_ERASER_SIZE:    32,
    DEFAULT_KNIFE_SIZE:     32,
    DEFAULT_KNIFE_OPACITY:  60,     // the palette knife's strength (percent)
    DEFAULT_BRUSH_LOAD:     1638, // in fixed-point 16.16 format: Blending 2.5%
    DEFAULT_BRUSH_COLOR:    0x000000, // black
    EYEDROPPER_TIMEOUT:     1000,  // 1 sec
    GALLERY_THUMBNAIL_SIZE: 150,
    MAX_BRUSH_LEVELS:       256,  // brush pressure levels   
    MAX_LAYERS:             64,   // a 2048² painting at the cap holds 1 GiB of layers
};

// Pen pressure curves: pressure p adds p^gamma of the range above the stated size and opacity.
var PEN_CURVES = { soft: 0.5, medium: 1, firm: 2 };

// What Paletta starts with, and what Reset settings goes back to.
var DEFAULT_SETTINGS = { 'brush.mixing': 'paint', 'brush.blending': 2.5, 'pen.curve': 'medium', 'pen.size': true, 'pen.opacity': true,
                         'view.rotate': true };

// The settings panel. Each option applies to the app at once and is remembered (app.preferences).
var Settings = function () {
    //--
    this.panel = null;
    this.values = Object.assign({}, DEFAULT_SETTINGS);
};

Settings.prototype.init = function () {
    //--
    var that = this;
    this.panel = document.getElementById('settings');
    app.panels.register(this.panel, this, {outside: 'always'});
    this.panel.querySelectorAll('input[name="settings-mixing"]').forEach(function (input) {
        input.addEventListener('change', function () { if (input.checked) that.set('brush.mixing', input.value); }, false);
    });
    this.panel.querySelectorAll('input[name="settings-blending"]').forEach(function (input) {
        input.addEventListener('change', function () { if (input.checked) that.set('brush.blending', Number(input.value)); }, false);
    });
    this.panel.querySelectorAll('input[name="settings-pen-curve"]').forEach(function (input) {
        input.addEventListener('change', function () { if (input.checked) that.set('pen.curve', input.value); }, false);
    });
    document.getElementById('settings-pen-size').addEventListener('change', function (e) { that.set('pen.size', e.target.checked); }, false);
    document.getElementById('settings-pen-opacity').addEventListener('change', function (e) { that.set('pen.opacity', e.target.checked); }, false);
    document.getElementById('settings-view-rotate').addEventListener('change', function (e) { that.set('view.rotate', e.target.checked); }, false);
    document.getElementById('settings-reset').addEventListener('click', function () {
        toast('Put every setting, and the tools\' sizes and opacity, back to how Paletta starts?', {
            timeout: 8000, action: {label: 'Reset', run: function () { that.reset(); toast('Settings reset.'); }}});
    }, false);
    // turning the screen is for phones and tablets
    var touch = window.matchMedia && window.matchMedia('(any-pointer: coarse)').matches;
    document.getElementById('settings-view').hidden = !touch;
    this.__apply();
};

// Applies remembered values (already validated by app.preferences) without writing them back.
Settings.prototype.restore = function (values) {
    //--
    for (var key in this.values) {
        if (values[key] !== undefined) {
            this.values[key] = values[key];
        }
    }
    this.__apply();
};

Settings.prototype.set = function (key, value) {
    //--
    this.values[key] = value;
    this.__apply();
    if (app.preferences) {
        app.preferences.save(key, value);
    }
};

// Every setting, and the tools' sizes and opacity, as Paletta starts (remembered so). Paintings, recordings,
// the colour, the swatches and the reference stay.
Settings.prototype.reset = function () {
    //--
    for (var key in DEFAULT_SETTINGS) {
        this.set(key, DEFAULT_SETTINGS[key]);
    }
    app.device.resetTools();
};

Settings.prototype.__apply = function () {
    //--
    var v = this.values;
    app.device.setMixing(v['brush.mixing']);
    app.device.setBlending(v['brush.blending']);
    app.device.penCurve = PEN_CURVES[v['pen.curve']];
    app.device.pressureSize = v['pen.size'];
    app.device.pressureOpacity = v['pen.opacity'];
    app.device.rotateWithDevice = v['view.rotate'];
    if (this.panel) {
        this.panel.querySelectorAll('input[name="settings-mixing"]').forEach(function (input) { input.checked = (input.value == v['brush.mixing']); });
        this.panel.querySelectorAll('input[name="settings-blending"]').forEach(function (input) { input.checked = (Number(input.value) == v['brush.blending']); });
        this.panel.querySelectorAll('input[name="settings-pen-curve"]').forEach(function (input) { input.checked = (input.value == v['pen.curve']); });
        document.getElementById('settings-pen-size').checked = v['pen.size'];
        document.getElementById('settings-pen-opacity').checked = v['pen.opacity'];
        document.getElementById('settings-view-rotate').checked = v['view.rotate'];
    }
};

Settings.prototype.open = function () {
    //--
    app.panels.open(this);
    return true;
};

Settings.prototype.close = function () {
    //--
    app.panels.close(this);
};

export { Globals, Settings, PEN_CURVES, DEFAULT_SETTINGS };
