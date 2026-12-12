/* Copyright 2014, Blaise Tine. */

import { PaintDocument } from './document.js';
import * as utils from './utils.js';
import { ColorPicker } from './colorPicker.js';
import { DeviantArt } from './deviantArt-client.js';
import { Device } from './device.js';
import { DirtyRects } from './dirtyRects.js';
import { Dropbox } from './dropbox-client.js';
import { EyeDropper } from './eyeDropper.js';
import { Facebook } from './facebook-client.js';
import { Gallery } from './gallery.js';
import { HandTool } from './handTool.js';
import { History, HistoryNext, HistoryPrev } from './history.js';
import { ImageTool } from './imageTool.js';
import { Info } from './info.js';
import { LayerPanel } from './layers.js';
import { BrushTool, CleanBrushTool, EraserTool, EyeDropperTool, OpacityTool, PencilTool } from './paintTools.js';
import { Playback } from './playback.js';
import { Reference } from './reference.js';
import { Settings } from './settings.js';
import { Toolbar } from './toolbar.js';

// The application object is a property of the global object: modules look it up as `app` at run time.
//--
var POPUP_ZINDEX = 3;

//--
var Application = function () {
    //--
    this.settings     = new Settings();
    this.logger       = null;//new Worker('src/logger.js');
    this.playback     = new Playback(false);
    this.touch        = new utils.Touch();
    this.document     = new PaintDocument();
    this.device       = new Device();
    this.toolbar      = new Toolbar();
    this.layerPanel   = new LayerPanel();
    this.colorPicker  = new ColorPicker();
    this.handTool     = new HandTool();
    this.history      = new History();
    this.dirtyRects   = new DirtyRects();
    this.eyeDropper   = new EyeDropper();
    this.facebook     = new Facebook();
    this.deviantArt   = new DeviantArt();
    this.dropbox      = new Dropbox();
    this.reference    = new Reference();

    if (window.requestFileSystem || window.webkitRequestFileSystem) {
        this.fileData = new utils.FileData();
    } else {
        this.fileData = new utils.FileDataDB("Paletta", "Projects");
    }

    this.gallery      = new Gallery();
    this.brushTool    = new BrushTool();
    this.pencilTool   = new PencilTool();
    this.eraserTool   = new EraserTool();
    this.eyeDropperTool = new EyeDropperTool();
    this.opacityTool  = new OpacityTool();
    this.cleanBrushTool = new CleanBrushTool();
    this.imageTool    = new ImageTool();
    this.historyPrev  = new HistoryPrev();
    this.historyNext  = new HistoryNext();        
    this.info         = new Info();

    this.popUpWindows = [];
    this.popUpWindowMaxZIndex = 0;
};

Application.prototype.start = function () {
    //--
    var that = this;

    //--
    this.initTrace();
    this.playback.init();

    //--
    this.facebook.init();
    this.deviantArt.init();
    this.dropbox.init();
    this.fileData.init();

    //--
    this.device.init();
    this.toolbar.init();
    this.eyeDropper.init();
    this.history.init();

    //--
    var startButton = document.getElementById('startButton');
    startButton.addEventListener('click', function (e) { that.toolbar.toggle(); }, false);

    //--
    window.addEventListener('resize', function () { that.onResize(); }, false);

    //--
    if (this.playback.enabled) {
        this.playback.run();
    }
};

Application.prototype.onResize = function () {
    //--
    this.toolbar.onResize();
};

Application.prototype.moveToTopWindow = function (popUpWindow) {
    //--
    if (popUpWindow.__zIndex == null) {
        // register the popup window
        var index = this.popUpWindows.length;
        popUpWindow.style.left = (index * 16) + 'px';
        popUpWindow.style.top = (index * 16) + 'px';
        var zIndex = POPUP_ZINDEX + index;
        popUpWindow.__zIndex = zIndex;
        popUpWindow.style.zIndex = zIndex;
        this.popUpWindowMaxZIndex = zIndex;
        this.popUpWindows.push(popUpWindow);
        return;
    }

    //--
    if (popUpWindow.__zIndex == this.popUpWindowMaxZIndex) {
        return;
    }
    //--
    var popUpWindows = this.popUpWindows;
    for (var i = 0, n = popUpWindows.length; i < n; ++i) {
        var w = popUpWindows[i];
        if (w.__zIndex > popUpWindow.__zIndex) {
            w.__zIndex -= 1;
            w.style.zIndex = w.__zIndex;
        }
    }
    popUpWindow.__zIndex = this.popUpWindowMaxZIndex;
    popUpWindow.style.zIndex = this.popUpWindowMaxZIndex;
};

Application.prototype.moveToBottomWindow = function (popUpWindow) {
    //--
    if (popUpWindow.__zIndex == POPUP_ZINDEX) {
        return;
    }
    //--
    var popUpWindows = this.popUpWindows;
    for (var i = 0, n = popUpWindows.length; i < n; ++i) {
        var w = popUpWindows[i];
        if (w.__zIndex < popUpWindow.__zIndex) {
            w.__zIndex += 1;
            w.style.zIndex = w.__zIndex;
        }
    }
    popUpWindow.__zIndex = POPUP_ZINDEX;
    popUpWindow.style.zIndex = POPUP_ZINDEX;
};

Application.prototype.initTrace = function () {
    //--
    var that = this;

    if (this.logger == null) {
        return;
    }

    //--
    this.logger.addEventListener('message', function (e) {
        var json = '{"title":"Playback","description":"Paletta playback file","commands":[\r\n'
        for (var i = 0, items = e.data, n = items.length - 1; i <= n; ++i) {
            json += items[i];
            if (i != n) {
                json += ',';
            }
            json += '\r\n';
        }
        json += ']}';
        var blob = new Blob([json], {type: "application/json"});
        utils.saveAs(blob, "logger.json");
    }, false);

    //--
    var link = document.createElement("a");
    link.href = "#";
    link.innerHTML = "trace";
    link.setAttribute('style', 'position:absolute;bottom:0;right:0');
    link.onclick = function (e) {
        that.logger.postMessage({'cmd':'get'});
    };
    document.body.appendChild(link);
};

Application.prototype.trace = function (msg) {
    //--
    if (this.logger == null) {
        return;
    }
    this.logger.postMessage({'cmd':'put','msg':msg});
};

// Application entry point
function main() {
    //--
    window.app = new Application();

    //--
    if (window.PhoneGap) {
        document.addEventListener("deviceready", function () { app.start(); }, false);
    } else {
        app.start();
    }
}

window.addEventListener('load', main, false);

export { Application };
