/* Copyright 2012, Blaise Tine. */

import { computeOccupancy } from '../tileUndo.js';
import * as utils from '../utils.js';
import { BlendMode, BlendOps } from '../rendering/blendOps.js';
import { BubbleCtrl } from '../tools/bubbleCtrl.js';
import { PageSlider } from './pageSlider.js';
import { Globals } from '../settings.js';
import { toast } from './toast.js';
import { PaperControls } from './paper.js';

//--
var TouchEvent = utils.TouchEvent;
var LAYER_SIZE = 100;
var LAYER_PREVIEW_SIZE = 96;
var LAYER_HOLD_MS = 500;    // a hold on a row lifts it for reordering (the handle lifts at once)

var LayerPanel = function () {
    //--
    this.device = null;
    this.history = null;
    this.layerPanel = null;
    this.container = null;
    this.blendOps = new BlendOps();
    this.visible = false;
    this.pageSlider = new PageSlider();

    //--
    /** @type {import('./document.js').PaintDocument | null} */
    this.doc = null;
    this.previewBuffer = null;
    this.previewBuffer32 = null;
    this.bubbleLayerIndex = -1;

    //--
    this.selectLayerOpacity = new BubbleCtrl(0.4, 0, 100);     // a sideways drag on the dial: 0.4 % a px
    this.paper = new PaperControls(this);      // the Paper row under the layers, and its popup
    this.popup = null;          // the open opacity slider, blend-mode list or paper popup
    this.popupLayer = -1;       // the layer it changes
    this.closePopupOnPress = null;
};

LayerPanel.prototype.init = function () {
    //--
    var that = this;

    //--
    this.device  = app.device;
    this.history = app.history;
    this.attachDocument(app.document);
    this.layerPanel = document.getElementById('layers');
    this.container = document.getElementById('layers-container');

    //--
    this.selectLayerOpacity.init(
        function (handler) {
            that.pageSlider.setTouchHandler(handler);
        },
        function () {
            var layer = that.layers[that.bubbleLayerIndex];
            return (layer.opacity * 100 + 0x8000) >> 16;
        },
        function (value) {
            that.setLayerOpacity(that.bubbleLayerIndex, Math.floor((value * 0x10000 + 50) / 100));
        },
        function (value) {
            var layer = that.layers[that.bubbleLayerIndex];
            that.__renderLayerOpacity(layer, Math.floor((value * 0x10000 + 50) / 100));
        }
    );

    //--
    this.blendOps.init();

    //--
    var page = document.getElementById('layers-page');
    this.pageSlider.init(page, "layer", LAYER_SIZE);
    this.pageSlider.holdMs = LAYER_HOLD_MS;
    this.pageSlider.handleClass = 'layer-handle';
    this.pageSlider.onClick = function (event, index, pageX, pageY) { that.onLayerClick(event, index, pageX, pageY); };
    this.pageSlider.onTouch = function (event, index) { return that.onLayerTouch(event, index); };
    this.pageSlider.onMove  = function (from, to) { that.onLayerMove(from, to); };
    this.pageSlider.onScroll = function (offset, max) { that.__renderScrollbar(offset, max); };
    this.container.addEventListener('wheel', function (event) {
        event.preventDefault();
        that.pageSlider.scrollBy(event.deltaY * ((event.deltaMode == 1) ? 16 : (event.deltaMode == 2) ? that.container.clientHeight : 1));
    }, {passive: false});
    this.__initPopups();
    this.paper.init();

    //--
    var canvas = document.createElement("canvas");
    var ctx = canvas.getContext("2d");
    this.previewBuffer = ctx.createImageData(LAYER_PREVIEW_SIZE, LAYER_PREVIEW_SIZE);
    this.previewBuffer32 = new Uint32Array(this.previewBuffer.data.buffer);

    //--
    this.__renderLayerPreview = utils.isLittleEndian() ? this.__renderLayerPreviewLE : this.__renderLayerPreviewBE;

    //--
    var addButton = document.getElementById('layers-add');
    addButton.addEventListener('click', function (event) { that.addLayer(true); }, false);

    //--
    var duplicateButton = document.getElementById('layers-duplicate');
    duplicateButton.addEventListener('click', function (event) { that.duplicateLayer(that.activeLayerIndex); }, false);

    //--
    this.mergeButton = document.getElementById('layers-merge');
    this.deleteButton = document.getElementById('layers-delete');
    var mergeButton = this.mergeButton;
    mergeButton.addEventListener('click', function (event) { that.mergeLayer(that.activeLayerIndex); }, false);

    //--
    var deleteButton = document.getElementById('layers-delete');
    deleteButton.addEventListener('click', function (event) { that.deleteLayer(that.activeLayerIndex); }, false);

    //--
    app.panels.register(this.layerPanel, this, {outside: 'compact', onMoved: function () { that.pageSlider.positionChanged(); }});
};

// The opacity slider and the blend-mode list, shown over the layer list for one layer.
LayerPanel.prototype.__initPopups = function () {
    //--
    var that = this;
    this.opacityPopup = document.getElementById('layers-opacity');
    this.opacityTrack = document.getElementById('layers-opacity-track');
    this.blendPopup   = document.getElementById('layers-blend');
    app.touch.attach(this.opacityTrack, TouchEvent.ALL, function (event) { that.__onOpacitySlide(event); });
    for (var mode = 0; mode < BlendMode.MAXVALUE; ++mode) {
        var item = document.createElement('button');
        item.type = 'button';
        item.className = 'layers-blend-item';
        item.setAttribute('role', 'menuitemradio');
        item.textContent = this.blendOps.getBlendModeLabel(mode);
        item.dataset.mode = String(mode);
        item.addEventListener('pointerdown', function (e) { that.pressedItem = e.currentTarget; }, false);
        item.addEventListener('click', function (e) {
            // the click that follows the tap which opened the list lands on an item: only a press
            // that began on the item (or the keyboard: detail 0) picks it
            if (e.detail === 0 || that.pressedItem === e.currentTarget) {
                that.__pickBlendMode(Number(e.currentTarget.dataset.mode));
            }
        }, false);
        this.blendPopup.appendChild(item);
    }
    // a press anywhere but on the open popup closes it
    this.closePopupOnPress = function (e) {
        if (that.popup && !that.popup.contains(e.target)) {
            that.closePopup();
        }
    };
};

// Shows `popup` for layer `index`, over its row, inside the panel.
LayerPanel.prototype.__openPopup = function (popup, index) {
    //--
    this.closePopup();
    var row = this.layers[index].__div.getBoundingClientRect();
    var panel = this.layerPanel.getBoundingClientRect();
    popup.hidden = false;
    var top = Math.min(Math.max(row.top - panel.top, 44), Math.max(44, panel.height - popup.offsetHeight - 4));
    popup.style.top = Math.round(top) + 'px';
    this.popup = popup;
    this.popupLayer = index;
    this.pressedItem = null;
    document.addEventListener('pointerdown', this.closePopupOnPress, true);
};

// The paper popup, over the layers, just above the Paper row.
LayerPanel.prototype.openPaperPopup = function () {
    //--
    var popup = this.paper.popup;
    this.closePopup();
    popup.hidden = false;
    this.paper.render();
    var panel = this.layerPanel.getBoundingClientRect(), row = this.paper.row.getBoundingClientRect();
    popup.style.top = Math.round(Math.max(44, row.top - panel.top - popup.offsetHeight - 4)) + 'px';
    this.popup = popup;
    this.popupLayer = -1;
    this.pressedItem = null;
    document.addEventListener('pointerdown', this.closePopupOnPress, true);
};

LayerPanel.prototype.closePopup = function () {
    //--
    if (this.popup === this.paper.popup) {
        this.paper.commit();
    }
    if (this.popup) {
        this.popup.hidden = true;
        this.popup = null;
        document.removeEventListener('pointerdown', this.closePopupOnPress, true);
    }
};

LayerPanel.prototype.openOpacitySlider = function (index) {
    //--
    this.__openPopup(this.opacityPopup, index);
    this.__renderOpacitySlider(this.layers[index].opacity);
};

LayerPanel.prototype.__renderOpacitySlider = function (opacity) {
    //--
    var percent = (opacity * 100 + 0x8000) >> 16;
    document.getElementById('layers-opacity-fill').style.width = percent + '%';
    document.getElementById('layers-opacity-value').textContent = percent + '%';
    this.opacityTrack.setAttribute('aria-valuenow', String(percent));
};

// A press or drag on the slider previews the opacity; lifting the finger commits it (one undo step).
LayerPanel.prototype.__onOpacitySlide = function (event) {
    //--
    var layer = this.layers[this.popupLayer];
    if (!layer) {
        return;
    }
    if (event.etype == TouchEvent.START) {
        this.slideFrom = layer.opacity;
    }
    var r = this.opacityTrack.getBoundingClientRect();
    var percent = Math.round(Math.min(Math.max((event.touches[0].pageX - r.left) / r.width, 0), 1) * 100);
    var opacity = Math.floor((percent * 0x10000 + 50) / 100);
    switch (event.etype) {
    case TouchEvent.START:
    case TouchEvent.MOVE:
        layer.opacity = opacity;
        this.__renderLayerOpacity(layer, opacity);
        this.__renderOpacitySlider(opacity);
        this.device.present(0, 0, this.canvasWidth, this.canvasHeight);
        break;
    case TouchEvent.END:
    case TouchEvent.CANCEL:
        layer.opacity = this.slideFrom;           // history records the value before the slide
        if (event.etype == TouchEvent.END && opacity != this.slideFrom) {
            this.setLayerOpacity(this.popupLayer, opacity);
        } else {
            this.__renderLayerOpacity(layer, this.slideFrom);
            this.__renderOpacitySlider(this.slideFrom);
            this.device.present(0, 0, this.canvasWidth, this.canvasHeight);
        }
        break;
    }
    event.stopPropagation();
};

LayerPanel.prototype.openBlendMenu = function (index) {
    //--
    var mode = this.layers[index].blendMode;
    this.blendPopup.querySelectorAll('.layers-blend-item').forEach(function (item) {
        item.setAttribute('aria-checked', String(Number(item.dataset.mode) === mode));
    });
    this.blendPopup.style.maxHeight = Math.max(88, this.layerPanel.clientHeight - 52) + 'px';
    this.__openPopup(this.blendPopup, index);
};

LayerPanel.prototype.__pickBlendMode = function (mode) {
    //--
    var index = this.popupLayer;
    this.closePopup();
    if (this.layers[index] && this.layers[index].blendMode !== mode) {
        this.setLayerBlendMode(index, mode);
    }
};

// A thin bar at the list's right edge: how much of it shows, and where.
LayerPanel.prototype.__renderScrollbar = function (offset, max) {
    //--
    var bar = document.getElementById('layers-scrollbar');
    var view = this.pageSlider.viewportSize;
    bar.hidden = !(max > 0 && view > 0);
    if (!bar.hidden) {
        var total = max + view;
        bar.style.height = Math.max(16, view * view / total) + 'px';
        bar.style.top = (view - Math.max(16, view * view / total)) * (offset / max) + 'px';
    }
};

// The layer stack and the active layer live in the document; the panel renders them.
Object.defineProperties(LayerPanel.prototype, {
    layers:           { get: function () { return this.doc.layers; } },
    activeLayer:      { get: function () { return this.doc.activeLayer; } },
    activeLayerIndex: { get: function () { return this.doc.activeIndex; } },
    canvasWidth:      { get: function () { return this.doc.width; } },
    canvasHeight:     { get: function () { return this.doc.height; } },
});

LayerPanel.prototype.attachDocument = function (doc) {
    //--
    var that = this;
    this.doc = doc;
    doc.on('reset', function () { that.reset(); });
    doc.on('layers', function () { that.__renderActive(); });
    doc.on('active', function () { that.__renderActive(); });
    doc.on('layer', function (e) {
        if (e.what === 'pixels') {
            e.layer.previewUpdate = true;
            if (that.visible) {
                that.updatePreviews();
            }
        }
    });
};

LayerPanel.prototype.reset = function () {
    //--
    this.pageSlider.reset();
};

LayerPanel.prototype.__renderActive = function () {
    //--
    var layers = this.layers;
    var active = this.activeLayer;
    for (var i = 0, n = layers.length; i < n; ++i) {
        var div = layers[i].__div;
        if (div) {
            div.classList.toggle('is-active', layers[i] === active);
            div.setAttribute('aria-selected', String(layers[i] === active));
        }
    }
    // the actions that cannot apply are off: merging the bottom layer, deleting the only one
    if (this.mergeButton) {
        this.mergeButton.disabled = (this.activeLayerIndex <= 0);
        this.deleteButton.disabled = (layers.length <= 1);
    }
    if (this.visible && this.activeLayerIndex >= 0) {
        this.pageSlider.scrollIntoView(layers.length - 1 - this.activeLayerIndex);
    }
};

LayerPanel.prototype.open = function () {
    //--
    app.panels.open(this);
    this.visible = true;

    //--
    this.updatePreviews();
    this.pageSlider.positionChanged();
    this.__renderActive();
    this.__renderScrollbar(this.pageSlider.scrollOffset, Math.max(0, this.pageSlider.pageSize - this.pageSlider.viewportSize));

    //--
    return true;
};

LayerPanel.prototype.close = function () {
    //--
    this.closePopup();
    app.panels.close(this);
    this.visible = false;
};

LayerPanel.prototype.updatePreviews = function () {
    //--
    var layers = this.layers;
    for (var i = 0, n = layers.length; i < n; ++i) {
        var layer = layers[i];
        if (layer.previewUpdate) {
            this.__renderLayerPreview(layer);
        }
    }
};

LayerPanel.prototype.onLayerClick = function (event, index, pageX, pageY) {
    //--
    var that = this;

    //--
    var layerIndex = this.layers.length - 1 - index;

    //--
    if (layerIndex < 0 || layerIndex >= this.layers.length) {
        return;                         // below the last row
    }
    var control = event.target.closest ? event.target.closest('.layer-opacity, .layer-blendMode, .layer-visible, .layer-locked') : null;
    switch (control ? control.className : '') {
    case 'layer-opacity':
        this.openOpacitySlider(layerIndex);
        break;
    case 'layer-blendMode':
        this.openBlendMenu(layerIndex);
        break;
    case 'layer-visible':
        this.toggleLayerVisible(layerIndex);
        break;
    case 'layer-locked':
        this.toggleLayerLocked(layerIndex);
        break;
    default:
        this.setActiveLayer(layerIndex);    // anywhere else on the row
        break;
    }
};

LayerPanel.prototype.onLayerTouch = function (event, index) {
    //--
    var that = this;

    //--
    var layerIndex = this.layers.length - 1 - index;
    var layer = this.layers[layerIndex];

    //--
    if (layer && event.target.closest && event.target.closest('.layer-opacity')) {
        this.bubbleLayerIndex = layerIndex;
        this.selectLayerOpacity.onTouch(event, this.pageSlider.touchStart());
        return true;
    }
    //--
    return false;
};

LayerPanel.prototype.onLayerMove = function (from, to) {
    //--
    var lastIndex = this.layers.length - 1;
    this.moveLayer(lastIndex - from, lastIndex - to, false);
};

LayerPanel.prototype.getLayers = function () {
    return this.layers;
};

LayerPanel.prototype.getActiveLayerIndex = function () {
    return this.activeLayerIndex;
};

LayerPanel.prototype.getActiveLayer = function () {
    return this.layers[this.activeLayerIndex];
};

LayerPanel.prototype.getLayer = function (index) {
    return this.layers[index];
};

LayerPanel.prototype.__createLayer = function (opacity, blendMode, visible, locked, colorBuffer, id) {
    //--
    var layer = {
        ID: id !== undefined ? id >>> 0 : (Math.random() * 0x100000000) >>> 0,
        opacity: opacity,
        canonicalOpacity: opacity,
        blendMode: blendMode,
        colorBuffer: null,
        visible: visible,
        locked: locked,
        blend: null,
        merge: null,
        previewUpdate: false,
        tiles: null,            // tile occupancy, see tileUndo.js
        __div: null,
    };

    //--
    var newColorBuffer = new Uint32Array(this.canvasWidth * this.canvasHeight);
    if (colorBuffer) {
        newColorBuffer.set(colorBuffer);
    }
    layer.colorBuffer = newColorBuffer;
    layer.tiles = colorBuffer ? computeOccupancy(newColorBuffer, this.canvasWidth, this.canvasHeight)
                              : new Uint8Array(((this.canvasWidth + 31) >> 5) * ((this.canvasHeight + 31) >> 5));

    //--
    layer.blend = this.blendOps.getBlendFunction(blendMode);
    layer.merge = this.blendOps.getMergeFunction(blendMode);

    //--
    return layer;
};

LayerPanel.prototype.__createLayerDiv = function (layer, index) {
    //--
    var layerDiv = document.createElement('div');
    layerDiv.id = "layer-"+layer.ID;
    layerDiv.className = 'layer';
    layerDiv.setAttribute('role', 'option');

    // left: the opacity dial and its value, the blend mode by name (tap: slider, list)
    var part = function (className, tag, title) {
        var el = document.createElement(tag || 'div');
        el.className = className;
        if (title) {
            el.title = title;
            el.setAttribute('aria-label', title);
        }
        layerDiv.appendChild(el);
        return el;
    };
    var layerOpacity = part('layer-opacity', 'div', 'Opacity');
    var dial = document.createElement('div');
    dial.className = 'layer-dial';
    layerOpacity.appendChild(dial);
    var value = document.createElement('span');
    value.className = 'layer-opacity-value';
    layerOpacity.appendChild(value);
    part('layer-blendMode', 'div', 'Blend mode');

    // middle: the thumbnail, with a padlock badge when locked
    var layerPreview = part('layer-preview', 'canvas');
    layerPreview.width = LAYER_PREVIEW_SIZE;
    layerPreview.height = LAYER_PREVIEW_SIZE;
    part('layer-badge');

    // right: visibility and lock, the number, the drag handle
    part('layer-visible', 'div', 'Show or hide');
    part('layer-locked', 'div', 'Lock or unlock');
    part('layer-number').innerHTML = index;
    part('layer-handle', 'div', 'Drag to reorder');

    //--
    layer.__div = layerDiv;
    return layerDiv;
};

LayerPanel.prototype.__renderLayer = function (layer, index) {
    //--
    this.__renderLayerNumber(layer, index);
    this.__renderLayerVisible(layer, layer.visible);
    this.__renderLayerLocked(layer, layer.locked);
    this.__renderLayerOpacity(layer, layer.opacity);
    this.__renderLayerBlendMode(layer, layer.blendMode);
    this.__renderLayerPreview(layer);
};

LayerPanel.prototype.__renderLayerNumber = function (layer, index) {
    //--
    layer.__div.getElementsByClassName('layer-number')[0].innerHTML = index;
};

LayerPanel.prototype.__renderLayerVisible = function (layer, visible) {
    //--
    layer.__div.classList.toggle('is-hidden', !visible);   // crossed-out eye, dimmed thumbnail
    layer.__div.getElementsByClassName('layer-visible')[0].setAttribute('aria-pressed', String(!visible));
};

LayerPanel.prototype.__renderLayerLocked = function (layer, locked) {
    //--
    layer.__div.classList.toggle('is-locked', locked);     // closed padlock, badge on the thumbnail
    layer.__div.getElementsByClassName('layer-locked')[0].setAttribute('aria-pressed', String(locked));
};

LayerPanel.prototype.__renderLayerOpacity = function (layer, opacity) {
    //--
    var color   = '#DAFF7F';
    var bgColor = '#7f7f7f';

    var src = "none";
    if (opacity != 0x10000) {
        if (opacity < 0x8000) {
            var degree = 90 + ((360 * opacity + 0x8000) >> 16);
            src = "linear-gradient(" + degree + "deg, transparent 50%, " + bgColor + " 50%), linear-gradient(90deg, " + bgColor + " 50%, transparent 50%)";
        } else if (opacity == 0x8000) {
            src = "linear-gradient(90deg, " + bgColor + " 50%, transparent 50%)";
        } else {
            var degree = 90 + ((360 * (opacity - 0x8000) + 0x8000) >> 16);
            src = "linear-gradient(" + degree + "deg, transparent 50%, " + color + " 50%), linear-gradient(90deg, " + bgColor + " 50%, transparent 50%)";
        }
    }
    layer.__div.getElementsByClassName('layer-dial')[0].style.backgroundImage = src;
    layer.__div.getElementsByClassName('layer-opacity-value')[0].textContent = ((opacity * 100 + 0x8000) >> 16) + '%';
};

LayerPanel.prototype.__renderLayerBlendMode = function (layer, blendMode) {
    //--
    layer.__div.getElementsByClassName('layer-blendMode')[0].textContent = this.blendOps.getBlendModeLabel(blendMode);
};

LayerPanel.prototype.__renderLayerPreviewLE = function (layer) {
    //--
    var srcWidth    = this.canvasWidth;
    var srcHeight   = this.canvasHeight;
    var colorBuffer = layer.colorBuffer;
    var previewBuffer32 = this.previewBuffer32;

    //--
    var size   = Math.max(srcWidth, srcHeight);
    var width  = Math.round(LAYER_PREVIEW_SIZE * srcWidth / size);
    var height = Math.round(LAYER_PREVIEW_SIZE * srcHeight / size);
    var x0 = (LAYER_PREVIEW_SIZE - width) >> 1;
    var y0 = (LAYER_PREVIEW_SIZE - height) >> 1;
    var x1 = x0 + width;
    var y1 = y0 + height;
    var dst_to_src_x = srcWidth / width;
    var dst_to_src_y = srcHeight / height;

    //--
    for (var y = y0; y < y1; ++y) {
        //--
        var dstRow = y * LAYER_PREVIEW_SIZE;
        var srcRow = Math.round((y - y0) * dst_to_src_y) * srcWidth;
        //--
        for (var x = x0; x < x1; ++x) {
            //--
            var srcX = Math.round((x - x0) * dst_to_src_x);
            previewBuffer32[x + dstRow] = colorBuffer[srcX + srcRow];
        }
    }

    //--
    var canvas = layer.__div.getElementsByClassName('layer-preview')[0];
    var ctx = canvas.getContext('2d');
    ctx.putImageData(this.previewBuffer, 0, 0);

    //-
    layer.previewUpdate = false;
};

LayerPanel.prototype.__renderLayerPreviewBE = function (layer) {
    //--
    var srcWidth    = this.canvasWidth;
    var srcHeight   = this.canvasHeight;
    var colorBuffer = layer.colorBuffer;
    var previewBuffer32 = this.previewBuffer32;

    //--
    var size   = Math.max(srcWidth, srcHeight);
    var width  = Math.round(LAYER_PREVIEW_SIZE * srcWidth / size);
    var height = Math.round(LAYER_PREVIEW_SIZE * srcHeight / size);
    var x0 = (LAYER_PREVIEW_SIZE - width) >> 1;
    var y0 = (LAYER_PREVIEW_SIZE - height) >> 1;
    var x1 = x0 + width;
    var y1 = y0 + height;
    var dst_to_src_x = srcWidth / width;
    var dst_to_src_y = srcHeight / height;

    //--
    for (var y = y0; y < y1; ++y) {
        //--
        var dstRow = y * LAYER_PREVIEW_SIZE;
        var srcRow = Math.round((y - y0) * dst_to_src_y) * srcWidth;
        //--
        for (var x = x0; x < x1; ++x) {
            //--
            var srcX = Math.round((x - x0) * dst_to_src_x);
            var srcColor = colorBuffer[srcX + srcRow];
            var swapped = ((srcColor >> 24) & 0xff)
                        | ((srcColor >>  8) & 0xff00)
                        | ((srcColor <<  8) & 0xff0000)
                        | ((srcColor << 24) & 0xff000000);
            previewBuffer32[x + dstRow] = swapped;
        }
    }

    //--
    var canvas = layer.__div.getElementsByClassName('layer-preview')[0];
    var ctx = canvas.getContext('2d');
    ctx.putImageData(this.previewBuffer, 0, 0);

    //-
    layer.previewUpdate = false;
};

LayerPanel.prototype.newLayer = function (opacity, blendMode, visible, locked, colorBuffer, history, id) {
    //--
    var layer = this.__createLayer(opacity, blendMode, visible, locked, colorBuffer, id);
    var index = this.layers.length;

    //--
    var layerDiv = this.__createLayerDiv(layer, index);
    this.__renderLayer(layer, index);
    this.pageSlider.addItem(0, layerDiv);
    this.doc.insertLayer(index, layer);

    //--
    if (history) {
        this.history.addLayerNew(index);
    }

    //--
    this.setActiveLayer(index);
};

// Whether another layer fits; says why not.
LayerPanel.prototype.canAddLayer = function () {
    //--
    if (this.layers.length < Globals.MAX_LAYERS) {
        return true;
    }
    toast('A painting can have at most ' + Globals.MAX_LAYERS + ' layers.', {kind: 'error'});
    return false;
};

LayerPanel.prototype.addLayer = function (history) {
    //--
    if (!this.canAddLayer()) {
        return;
    }
    this.newLayer(0x10000, BlendMode.NORMAL, true, false, null, history);
};

LayerPanel.prototype.duplicateLayer = function (index) {
    //--
    if (!this.canAddLayer()) {
        return;
    }
    var layer = this.layers[index];

    //--
    this.newLayer(layer.opacity, layer.blendMode, layer.visible, layer.locked, layer.colorBuffer, true);

    //--
    this.device.present(0, 0, this.canvasWidth, this.canvasHeight);
};

LayerPanel.prototype.mergeLayer = function (index) {
    //--
    if (index == 0) {
        return;
    }

    //--
    var srcLayer = this.layers[index];
    var dstLayer = this.layers[index - 1];

    //--
    var copyLayer = this.__createLayer(dstLayer.opacity, dstLayer.blendMode, dstLayer.visible, dstLayer.locked, dstLayer.colorBuffer);
    this.history.addLayerMerge(index, srcLayer, copyLayer);

    //--
    srcLayer.merge(
        dstLayer.colorBuffer,
        dstLayer.colorBuffer,
        srcLayer.colorBuffer,
        srcLayer.canonicalOpacity,
        this.canvasWidth,
        0,
        0,
        this.canvasWidth,
        this.canvasHeight
    );

    //--
    for (var t = 0, n = dstLayer.tiles.length; t < n; ++t) {
        dstLayer.tiles[t] |= srcLayer.tiles[t];
    }
    this.pageSlider.removeItem(this.layers.length - 1 - index);
    this.doc.layerChanged(dstLayer, 'pixels');
    this.doc.removeLayer(index);

    //--
    var layers = this.layers;
    for (var i = index, n = layers.length; i < n; ++i) {
        this.__renderLayerNumber(layers[i], i);
    }
    this.__renderLayerPreview(dstLayer);

    //--
    this.setActiveLayer(index - 1);

    //--
    this.device.present(0, 0, this.canvasWidth, this.canvasHeight);
};

LayerPanel.prototype.unmergeLayer = function (indexFrom, layerFrom, layerTo) {
    //--
    this.history.addLayerUnmerge(indexFrom);

    //--
    var dstLayer = this.layers[indexFrom - 1];
    dstLayer.colorBuffer.set(layerTo.colorBuffer);
    dstLayer.tiles.set(layerTo.tiles);
    this.doc.layerChanged(dstLayer, 'pixels');

    //--
    this.pageSlider.addItem(this.layers.length - indexFrom, layerFrom.__div);
    this.doc.insertLayer(indexFrom, layerFrom);

    //--
    var layers = this.layers;
    for (var i = indexFrom + 1, n = layers.length; i < n; ++i) {
        this.__renderLayerNumber(layers[i], i);
    }
    this.__renderLayerPreview(dstLayer);

    //--
    this.setActiveLayer(indexFrom);

    //--
    this.device.present(0, 0, this.canvasWidth, this.canvasHeight);
};

LayerPanel.prototype.insertLayer = function (index, layer) {
    //--
    this.history.addLayerNew(index);

    //--
    this.pageSlider.addItem(this.layers.length - index, layer.__div);
    this.doc.insertLayer(index, layer);

    //--
    var layers = this.layers;
    for (var i = index + 1, n = layers.length; i < n; ++i) {
        this.__renderLayerNumber(layers[i], i);
    }

    //--
    this.setActiveLayer(index);

    //--
    this.device.present(0, 0, this.canvasWidth, this.canvasHeight);
};

LayerPanel.prototype.deleteLayer = function (index) {
    //--
    if (this.layers.length == 1) {
        return; // Always keep at least one layer
    }
    var layer = this.layers[index];

    //--
    this.history.addLayerDelete(index, layer);

    //--
    this.pageSlider.removeItem(this.layers.length - 1 - index);
    this.doc.removeLayer(index);

    //--
    var layers = this.layers;
    for (var i = index, n = layers.length; i < n; ++i) {
        this.__renderLayerNumber(layers[i], i);
    }

    //--
    this.device.present(0, 0, this.canvasWidth, this.canvasHeight);
};

LayerPanel.prototype.setActiveLayer = function (index) {
    //--
    console.assert(index >= 0 && index < this.layers.length);
    this.doc.setActiveLayer(this.layers[index]);
};

LayerPanel.prototype.toggleLayerLocked = function (index) {
    //--
    var layer = this.layers[index];

    //--
    var locked = !layer.locked;
    layer.locked = locked;
    this.__renderLayerLocked(layer, locked);
    this.doc.layerChanged(layer, 'locked');
};

LayerPanel.prototype.toggleLayerVisible = function (index) {
    //--
    var layer = this.layers[index];

    //--
    this.history.addLayerVisible(index);

    //--
    var visible = !layer.visible;
    layer.visible = visible;
    this.__renderLayerVisible(layer, visible);
    this.doc.layerChanged(layer, 'visible');

    //--
    this.device.present(0, 0, this.canvasWidth, this.canvasHeight);
};

LayerPanel.prototype.setLayerOpacity = function (index, opacity) {
    //--
    var layer = this.layers[index];

    //--
    this.history.addLayerOpacity(index, layer.opacity);

    //--
    layer.opacity = opacity;
    layer.canonicalOpacity = opacity;
    this.__renderLayerOpacity(layer, opacity);
    this.doc.layerChanged(layer, 'opacity');

    //--
    this.device.present(0, 0, this.canvasWidth, this.canvasHeight);
};

LayerPanel.prototype.setLayerBlendMode = function (index, blendMode) {
    //--
    var layer = this.layers[index];

    //--
    this.history.addLayerBlendMode(index, layer.blendMode);

    //--
    layer.blendMode = blendMode;
    layer.blend = this.blendOps.getBlendFunction(blendMode);
    layer.merge = this.blendOps.getMergeFunction(blendMode);
    this.__renderLayerBlendMode(layer, blendMode);
    this.doc.layerChanged(layer, 'blend');

    //--
    this.device.present(0, 0, this.canvasWidth, this.canvasHeight);
};

LayerPanel.prototype.moveLayer = function (fromIndex, toIndex, updateDisplayList) {
    //--
    this.history.addLayerMove(fromIndex, toIndex);

    //--
    this.doc.moveLayer(fromIndex, toIndex);
    var layers = this.layers;
    for (var i = Math.min(fromIndex, toIndex), n = Math.max(fromIndex, toIndex); i <= n; ++i) {
        this.__renderLayerNumber(layers[i], i);
    }

    //--
    if (updateDisplayList) {
        var lastIndex = this.layers.length - 1;
        this.pageSlider.moveItem(lastIndex - fromIndex, lastIndex - toIndex);
    }

    //--
    this.device.present(0, 0, this.canvasWidth, this.canvasHeight);
};

export { LayerPanel };
