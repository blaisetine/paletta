/* Copyright 2012, Blaise Tine. */

import { PaintDocument } from './document.js';
import * as utils from './utils.js';
import { ColorPicker } from './ui/colorPicker.js';
import { Device } from './device.js';
import { EyeDropper } from './tools/eyeDropper.js';
import { Gallery } from './gallery.js';
import { HandTool } from './tools/handTool.js';
import { History, HistoryNext, HistoryPrev } from './history.js';
import { ImageTool } from './tools/imageTool.js';
import { Info } from './ui/info.js';
import { PanelManager } from './ui/panels.js';
import { LayerPanel } from './ui/layers.js';
import { BrushTool, CleanBrushTool, EraserTool, EyeDropperTool, PaletteKnifeTool, PencilTool } from './tools/paintTools.js';
import { Reference } from './reference.js';
import { Settings } from './settings.js';
import { CollabUI, RecordButton } from './collab/collabUI.js';
import { Preferences } from './preferences.js';
import { Presets, hasPresets } from './tools/presets.js';
import { grainTile, grainRows } from './rendering/grain.js';
import { surfaceRelief } from './rendering/relief.js';
import { surfaceOf } from './rendering/surface.js';
import { ProjectStore } from './storage.js';
import { toast, describeError } from './ui/toast.js';
import { Toolbar } from './ui/toolbar.js';
import { ToolPopover } from './ui/toolPopover.js';
import { ValuePreview } from './ui/valuePreview.js';

// The application object is a property of the global object: modules look it up as `app` at run time.
//--
var Application = function () {
    //--
    this.settings     = new Settings();
    this.collabUI     = new CollabUI();
    this.recordButton = new RecordButton();
    this.touch        = new utils.Touch();
    this.panels       = new PanelManager();
    this.document     = new PaintDocument();
    this.device       = new Device();
    this.toolbar      = new Toolbar();
    this.layerPanel   = new LayerPanel();
    this.colorPicker  = new ColorPicker();
    this.handTool     = new HandTool();
    this.history      = new History();
    this.eyeDropper   = new EyeDropper();
    this.reference    = new Reference();

    this.storage      = new ProjectStore();
    this.preferences  = new Preferences(this.storage);
    this.started      = false;

    this.gallery      = new Gallery();
    this.brushTool    = new BrushTool();
    this.pencilTool   = new PencilTool();
    this.eraserTool   = new EraserTool();
    this.paletteKnifeTool = new PaletteKnifeTool();
    this.eyeDropperTool = new EyeDropperTool();
    this.cleanBrushTool = new CleanBrushTool();
    this.imageTool    = new ImageTool();
    this.historyPrev  = new HistoryPrev();
    this.historyNext  = new HistoryNext();        
    this.info         = new Info();
    this.valuePreview = new ValuePreview();
    this.toolPopover  = new ToolPopover();
    this.presets      = new Presets({
        device: this.device,
        save: (json) => this.preferences.save('tool.presets', json),
        onChange: () => this.toolPopover.render(),
    });
};

// Opens the painting store. The app still runs (without saving) when the browser offers no storage.
Application.prototype.openStorage = async function () {
    //--
    try {
        await this.storage.open();
    } catch (e) {
        toast(describeError(e), {kind: 'error', timeout: 0});
        return;
    }
    this.requestPersistence();
};

// Asks the browser to keep the paintings; once, says what a refusal means.
Application.prototype.requestPersistence = async function () {
    //--
    try {
        if (await this.storage.requestPersistence() || await this.storage.getSetting('persistNoticeShown')) {
            return;
        }
        await this.storage.setSetting('persistNoticeShown', true);
        toast('This browser may clear stored paintings after a while. Use Export \u2192 project to keep backups.',
              {timeout: 10000});
    } catch {
        // not worth bothering the user about
    }
};

// Offline support (sw.js). A new version waits until the user agrees to reload, after saving.
Application.prototype.registerServiceWorker = function () {
    //--
    var that = this;
    if (!('serviceWorker' in navigator) || window.location.protocol === 'file:') {
        return;
    }
    var offered = false;
    function offer(worker) {
        if (offered) {
            return;
        }
        if (that.collabUI.isSessionActive || that.collabUI.isRecording) {
            // reloading would end the session (or lose the recording): the offer waits until it is over
            that.collabUI.afterSession(function () { offer(worker); });
            return;
        }
        offered = true;
        toast('A new version of Paletta is ready.', {timeout: 0, action: {label: 'Reload', run: function () {
            that.gallery.open(function () { worker.postMessage('skipWaiting'); });
        }}});
    }
    var reloading = false;
    navigator.serviceWorker.addEventListener('controllerchange', function () {
        if (offered && !reloading) {         // only the version the user agreed to; never the first install
            reloading = true;
            window.location.reload();
        }
    });
    navigator.serviceWorker.register('sw.js').then(function (registration) {
        if (!registration) {
            return;                         // registration blocked (automation)
        }
        if (registration.waiting && navigator.serviceWorker.controller) {
            offer(registration.waiting);
        }
        registration.addEventListener('updatefound', function () {
            var worker = registration.installing;
            worker.addEventListener('statechange', function () {
                if (worker.state === 'installed' && navigator.serviceWorker.controller) {
                    offer(worker);
                }
            });
        });
        // an installed app rarely navigates, which is when browsers check for updates themselves
        document.addEventListener('visibilitychange', function () {
            if (document.visibilityState === 'visible') {
                registration.update().catch(function () {});
            }
        });
    }, function (e) {
        console.log('Service worker not registered', e);
    });
};

Application.prototype.start = async function () {
    //--
    var that = this;

    //--
    await this.openStorage();

    //--
    this.device.init();
    this.panels.init();
    this.toolbar.init();
    this.valuePreview.init();
    this.toolPopover.init();
    this.eyeDropper.init();
    this.history.init();
    await this.restorePreferences();

    //--
    var startButton = document.getElementById('startButton');
    startButton.addEventListener('click', function (e) { that.toolbar.toggle(); }, false);

    //--
    var resizeFrame = 0;
    function onResize() {
        if (!resizeFrame) {
            resizeFrame = window.requestAnimationFrame(function () { resizeFrame = 0; that.onResize(); });
        }
    }
    window.addEventListener('resize', onResize, false);
    window.addEventListener('orientationchange', onResize, false);
    if (window.screen && screen.orientation && screen.orientation.addEventListener) {
        screen.orientation.addEventListener('change', onResize, false);
    }

    //--
    this.registerServiceWorker();
    this.noteStandaloneStorage();
    this.warmGrain();
    this.started = true;
};

// The paper grain's tiles, their tables for the presets' amounts and the surface's relief take some tens of ms
// to make: made while the app is idle, not at a grainy tool's first dab, for Smooth and the surface a new painting
// is made on.
Application.prototype.warmGrain = function () {
    //--
    var that = this;
    var later = window.requestIdleCallback || function (fn) { return setTimeout(fn, 500); };
    later(function () {
        var surface = that.gallery.newSurface;
        grainTile();
        grainTile(surface);
        [25, 50, 75, 100].forEach(function (amount) { grainRows(amount, false); });     // the pencils'
        grainRows(100, true);                                                            // the dry brush's
        if (surfaceOf(surface).tooth) {
            grainRows(surfaceOf(surface).tooth, true);                                   // the other brushes'
        }
        surfaceRelief(surface);
    });
};

// Applies the remembered presets, tool sizes, opacity, colour, swatches and reference panel. The brush's
// and the pencil's values are their presets'.
Application.prototype.restorePreferences = async function () {
    //--
    var v = await this.preferences.restore();
    this.info.restore(v);
    var device = this.device;
    this.presets.load(v['tool.presets']);
    if (v['tool.sizes']) {
        v['tool.sizes'].forEach(function (size, tool) {
            if (size !== null && !hasPresets(tool)) {
                device.setBrushSize(tool, size);
            }
        });
    }
    if (v['tool.opacity']) {
        v['tool.opacity'].forEach(function (opacity, tool) {
            if (opacity !== null && !hasPresets(tool)) {
                device.setBrushOpacity(opacity, tool);
            }
        });
    }
    if (v['brush.color'] !== undefined) {
        this.colorPicker.setColor(v['brush.color']);      // the picker's display follows
    }
    if (v['swatches']) {
        this.colorPicker.setSwatches(v['swatches']);
    }
    this.settings.restore(v);
    if (v['toolbar.order']) {
        this.toolbar.restoreOrder(v['toolbar.order']);
    }
    if (v['newPainting.surface']) {
        this.gallery.setNewSurface(v['newPainting.surface'], false);
    }
    if (v['reference.image'] || v['reference.size']) {
        this.reference.restore(v['reference.image'], v['reference.size'], v['reference.view']);
    }
};

// iOS gives a home-screen app its own storage, apart from Safari's: say so once, while it is empty.
Application.prototype.noteStandaloneStorage = async function () {
    //--
    var standalone = (window.matchMedia && window.matchMedia('(display-mode: standalone)').matches) || navigator.standalone === true;
    if (!standalone || !this.storage.available) {
        return;
    }
    try {
        if ((await this.storage.list()).length || await this.storage.getSetting('note.standalone')) {
            return;
        }
        await this.storage.setSetting('note.standalone', true);
        toast('This app keeps its own paintings, apart from the browser\u2019s. To bring paintings over, ' +
              'use Export \u2192 Project in the browser, then Import here.', {timeout: 12000});
    } catch {
        // not worth bothering the user about
    }
};

Application.prototype.onResize = function () {
    //--
    this.toolbar.onResize();
    this.panels.onResize();
    this.device.refit();
    this.gallery.onResize();
};

// Application entry point
function main() {
    //--
    window.app = new Application();

    //--
    app.start().then(function () {
        app.collabUI.openLink();            // an invitation (#join=) link
    }).catch(function (e) {
        console.error(e);
        toast(describeError(e), {kind: 'error', timeout: 0});
    });
}

window.addEventListener('load', main, false);

export { Application };
