/* Copyright 2014, Blaise Tine. */

import { PageSlider } from './pageSlider.js';
import { PaintTool } from '../tools/paintTools.js';

//--

//--
var WIDGET_SIZE = 48;
var MAX_COLUMNS = 4;        // a landscape phone: every tool in view, in up to 4 columns
var PHONE_HEIGHT = 480;     // shorter than this in landscape: a phone on its side

var Toolbar = function () {
    //--
    this.widgets = [];
    this.pageSlider  = new PageSlider();
    this.toolbar     = null;
    this.paintTools  = new Array(PaintTool.MAXVALUE);
    this.opacityTool = null;
    //--
    this.selectPaintToolValue = null;
    this.selectBrushSizeValue = -1;
    this.selectBrushOpacityValue = -1;
    this.prevPos = {x:0, y:0};
    this.__visible = false;
    this.paintTool = -1;
    this.__firstUse = false;
};

Toolbar.prototype.init = function () {
    //--
    var that = this;

    //--
    this.addWidget('gallery', app.gallery);
    this.addWidget('colorPicker', app.colorPicker);
    this.opacityTool = this.addWidget('opacityTool', app.opacityTool);

    this.paintTools[PaintTool.BRUSH] = this.addWidget('brushTool', app.brushTool);
    this.paintTools[PaintTool.PENCIL] = this.addWidget('pencilTool', app.pencilTool);
    this.paintTools[PaintTool.ERASER] = this.addWidget('eraserTool', app.eraserTool);
    this.paintTools[PaintTool.KNIFE] = this.addWidget('paletteKnifeTool', app.paletteKnifeTool);
    this.paintTools[PaintTool.EYEDROPPER] = this.addWidget('eyeDropperTool', app.eyeDropperTool);
    this.paintTools[PaintTool.HANDTOOL] = this.addWidget('handTool', app.handTool);

    this.addWidget('cleanBrush', app.cleanBrushTool);
    this.addWidget('layers', app.layerPanel);
    this.addWidget('reference', app.reference);
    this.addWidget('imageTool', app.imageTool);
    this.addWidget('historyPrev', app.historyPrev);
    this.addWidget('historyNext', app.historyNext);
    this.addWidget('settings', app.settings);
    this.addWidget('collab', app.collabUI);
    this.addWidget('record', app.recordButton);
    this.addWidget('info', app.info);

    //--
    this.toolbar = document.getElementById('toolbar');

    //--
    var page = document.getElementById('toolbar-page');
    this.pageSlider.init(page, "widget", WIDGET_SIZE);
    this.pageSlider.onClick = function (event, index) { that.onWidgetClick(event, index); };
    this.pageSlider.onTouch = function (event, index) { return that.onWidgetTouch(event, index); };
    this.pageSlider.onMove = function () { app.preferences.save('toolbar.order', that.__order()); };
    this.pageSlider.onScroll = function (offset, max) { that.__showOverflow(offset, max); };

    //--
    var widgets = this.widgets;
    for (var i = 0, n = widgets.length; i < n; ++i) {
        //--
        var widget = widgets[i];

        //--
        var div = document.createElement('div');
        div.id = 'toolbar-' + widget.buttonId;
        div.className = 'widget';
        this.pageSlider.addItem(i, div);

        //--
        widget.button = div;
        widget.toolbar = this;

        widget.object.init();
    }

    //--
    this.selectPaintTool(PaintTool.BRUSH);
};

// The button ids from top to bottom.
Toolbar.prototype.__order = function () {
    //--
    return this.pageSlider.items.map(function (item) { return item.id.slice('toolbar-'.length); });
};

// A remembered order: unknown ids are skipped, and a button it does not list (one added by a later
// version) keeps its default slot.
Toolbar.prototype.restoreOrder = function (ids) {
    //--
    var buttons = new Map(this.widgets.map(function (w) { return [w.buttonId, w.button]; }));
    var order = ids.filter(function (id, i) { return buttons.has(id) && ids.indexOf(id) == i; })
                   .map(function (id) { return buttons.get(id); });
    this.widgets.forEach(function (w, i) {
        if (order.indexOf(w.button) < 0) {
            order.splice(Math.min(i, order.length), 0, w.button);
        }
    });
    var items = this.pageSlider.items;
    order.forEach(function (item, i) {
        items[i] = item;
        item.style.top = i * WIDGET_SIZE + 'px';
    });
    if (this.toolbar) {
        this.onResize();
    }
};

Toolbar.prototype.firstUse = function () {
    //--
    if (this.__firstUse) {
        return;
    }
    this.toggle();
    this.onResize();
    this.__firstUse = true;
};

Toolbar.prototype.onWidgetTouch = function (event, index) {
    //--
    var that = this;

    //--
    switch (event.target.id) {
    case 'toolbar-brushTool':
        this.paintTools[PaintTool.BRUSH].object.onTouch(event, this.pageSlider.touchStart());
        return true;
    case 'toolbar-pencilTool':
        this.paintTools[PaintTool.PENCIL].object.onTouch(event, this.pageSlider.touchStart());
        return true;
    case 'toolbar-eraserTool':
        this.paintTools[PaintTool.ERASER].object.onTouch(event, this.pageSlider.touchStart());
        return true;
    case 'toolbar-paletteKnifeTool':
        this.paintTools[PaintTool.KNIFE].object.onTouch(event, this.pageSlider.touchStart());
        return true;
    case 'toolbar-opacityTool':
        this.opacityTool.object.onTouch(event, this.pageSlider.touchStart());
        return true;
    }
    //--
    return false;
};

Toolbar.prototype.onWidgetClick = function (event, index) {
    //--
    var that = this;

    //--
    // resolve the widget from the clicked element: widgets can be reordered by
    // dragging, so the visual slot index no longer matches this.widgets
    var widget = this.__widgetFromElement(event.target);
    if (!widget || widget.disabled) {
        return;
    }

    //--
    switch (widget.button.id) {
    case 'toolbar-brushTool':
        this.paintTools[PaintTool.BRUSH].object.onClick(event);
        break;
    case 'toolbar-pencilTool':
        this.paintTools[PaintTool.PENCIL].object.onClick(event);
        break;
    case 'toolbar-eraserTool':
        this.paintTools[PaintTool.ERASER].object.onClick(event);
        break;
    case 'toolbar-paletteKnifeTool':
        this.paintTools[PaintTool.KNIFE].object.onClick(event);
        break;
    case 'toolbar-opacityTool':
        this.opacityTool.object.onClick(event);
        break;
    default:
        if (widget.opened) {
            this.__close(widget);
        } else {
            widget.opened = widget.object.open();
            widget.button.classList.toggle('is-open', widget.opened);
        }
        break;
    }
};

Toolbar.prototype.__widgetFromElement = function (element) {
    //--
    var widgets = this.widgets;
    for (var i = 0, n = widgets.length; i < n; ++i) {
        var button = widgets[i].button;
        if (button === element || button.contains(element)) {
            return widgets[i];
        }
    }
    return null;
};

// One column, scrolled when it does not fit; on a phone on its side, as many columns (up to
// MAX_COLUMNS) as it takes to show every tool. Reordering needs one column: larger screens keep it.
Toolbar.prototype.onResize = function () {
    //--
    var toolbar = this.toolbar;
    var slider  = this.pageSlider;
    var bottom  = toolbar.parentNode.getBoundingClientRect().bottom;
    var top     = parseFloat(getComputedStyle(toolbar).top) || 0;     // also while it is hidden
    var rows    = Math.max(1, Math.floor((bottom - top) / WIDGET_SIZE));
    var n       = slider.items.length;
    var phoneOnSide = window.innerWidth > window.innerHeight && window.innerHeight < PHONE_HEIGHT;
    var columns = (phoneOnSide && rows < n) ? Math.min(MAX_COLUMNS, Math.ceil(n / rows)) : 1;
    slider.setColumns(columns);
    toolbar.style.width = columns * WIDGET_SIZE + 'px';
    slider.page.style.width = columns * WIDGET_SIZE + 'px';
    toolbar.style.height = Math.min(rows * WIDGET_SIZE, slider.pageSize) + 'px';
    this.__showOverflow(slider.scrollOffset, Math.max(0, slider.pageSize - rows * WIDGET_SIZE));
};

// A fade at the edge that hides more tools.
Toolbar.prototype.__showOverflow = function (offset, max) {
    //--
    this.toolbar.classList.toggle('more-above', offset > 0);
    this.toolbar.classList.toggle('more-below', offset < max);
};

Toolbar.prototype.toggle = function () {
    //--
    if (this.__visible) {
        this.toolbar.style.display = 'none';
        this.__visible = false;
    } else {
        this.toolbar.style.display = 'block';
        this.__visible = true;
        this.onResize();                // the window may have changed while it was hidden
    }
};

Toolbar.prototype.addWidget = function (buttonId, object) {
    var index = this.widgets.length;
    var widget = {
        index: index,
        buttonId: buttonId,
        object: object,
        opened: false,
        button: null,
        toolbar: null,
        disabled: false,
    };
    this.widgets.push(widget);
    object.widget = widget;
    return widget;
};

Toolbar.prototype.close = function (object) {
    //--
    this.__close(object.widget);
};

Toolbar.prototype.__close = function (widget) {
    //--
    widget.object.close();
    widget.opened = false;
    widget.button.classList.remove('is-open');
};

Toolbar.prototype.disable = function (widget, disable) {
    //--
    if (widget.disabled != disable) {
        widget.button.style.opacity = disable ? 0.5 : 1.0;
        widget.disabled = disable;
    }
};

Toolbar.prototype.selectPaintTool = function (paintTool) {
    //--
    if (this.paintTool == paintTool) {
        return;
    }

    //--
    if (this.paintTool != -1) {
        //--
        this.paintTools[this.paintTool].button.classList.remove('is-selected');

        //--
        switch (this.paintTool) {
        case PaintTool.EYEDROPPER:
        case PaintTool.HANDTOOL:
            this.paintTools[this.paintTool].object.close();
            break;
        }
    }

    if (paintTool == PaintTool.HANDTOOL) {
        app.eyeDropper.close(); // need to this to handle auto-closing for the reference panel
    }

    this.paintTools[paintTool].button.classList.add('is-selected');

    //--
    app.device.setPaintTool(paintTool);

    //--
    this.paintTool = paintTool;
};

export { Toolbar };
