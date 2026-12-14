/* Copyright 2014, Blaise Tine. */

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
import { BrushTool, CleanBrushTool, EraserTool, EyeDropperTool, OpacityTool, PaintTool, PaletteKnifeTool, PencilTool } from './tools/paintTools.js';
import { Playback } from './playback.js';
import { Reference } from './reference.js';
import { Settings } from './settings.js';
import { CollabUI, RecordButton } from './collab/collabUI.js';
import { Preferences } from './preferences.js';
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
    this.logger       = null;//new Worker('src/logger.js');
    this.playback     = new Playback(new URLSearchParams(window.location.search).get('playback'));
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

    this.storage      = new ProjectStore({onBlocked: function (blocked) { blockedToast(blocked); }});
    this.preferences  = new Preferences(this.storage);
    this.started      = false;

    this.gallery      = new Gallery();
    this.brushTool    = new BrushTool();
    this.pencilTool   = new PencilTool();
    this.eraserTool   = new EraserTool();
    this.paletteKnifeTool = new PaletteKnifeTool();
    this.eyeDropperTool = new EyeDropperTool();
    this.opacityTool  = new OpacityTool();
    this.cleanBrushTool = new CleanBrushTool();
    this.imageTool    = new ImageTool();
    this.historyPrev  = new HistoryPrev();
    this.historyNext  = new HistoryNext();        
    this.info         = new Info();
    this.valuePreview = new ValuePreview();
    this.toolPopover  = new ToolPopover();
};

// A toast while an old Paletta tab keeps the database from upgrading.
var blockedNotice = null;
function blockedToast(blocked) {
    if (blocked && !blockedNotice) {
        blockedNotice = toast('Close other Paletta tabs or windows to finish updating.', {timeout: 0});
    } else if (!blocked && blockedNotice) {
        blockedNotice.close();
        blockedNotice = null;
    }
}

// Opens the painting store and brings over paintings saved by older versions. The app still
// runs (without saving) when the browser offers no storage.
Application.prototype.openStorage = async function () {
    //--
    try {
        await this.storage.open();
    } catch (e) {
        toast(describeError(e), {kind: 'error', timeout: 0});
        return;
    }
    try {
        var report = await this.storage.migrate();
        if (report.unreadable) {
            toast(report.unreadable + ' paintings from an older version could not be read.', {kind: 'error'});
        }
    } catch (e) {
        toast('Paintings from an older version could not be brought over yet (' + describeError(e) +
              '). Paletta will try again next time.', {kind: 'error', timeout: 0});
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
    this.initTrace();
    this.playback.init();

    //--
    // the removed DeviantArt exporter kept OAuth tokens here
    ['deviantart.expire_time', 'deviantart.access_token', 'deviantart.refresh_token'].forEach(function (key) {
        try { localStorage.removeItem(key); } catch (e) { /* storage disabled */ }
    });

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
    if (this.playback.enabled) {
        this.playback.run();
    }
    this.registerServiceWorker();
    this.noteStandaloneStorage();
    this.started = true;
};

// Applies the remembered tool sizes, opacity, colour, swatches and reference panel.
Application.prototype.restorePreferences = async function () {
    //--
    var v = await this.preferences.restore();
    this.info.restore(v);
    var device = this.device;
    if (v['tool.sizes']) {
        v['tool.sizes'].forEach(function (size, tool) {
            if (size !== null) {
                device.setBrushSize(tool, size);
            }
        });
    }
    // a single number (older versions) is the opacity of the brush, pencil and eraser; a knife strength
    // saved before the soft knife (knife.soft) was the old hard knife's, so the knife starts at its default
    var opacity = v['tool.opacity'];
    if (typeof opacity === 'number') {
        [PaintTool.BRUSH, PaintTool.PENCIL, PaintTool.ERASER].forEach(function (tool) {
            device.setBrushOpacity(opacity, tool);
        });
    } else if (opacity) {
        opacity.forEach(function (o, tool) {
            if (o !== null && (tool !== PaintTool.KNIFE || v['knife.soft'])) {
                device.setBrushOpacity(o, tool);
            }
        });
    }
    this.preferences.save('knife.soft', true);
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
    app.start().then(function () {
        app.collabUI.openLink();            // an invitation (#join=) or a reply (#reply=) link
    }).catch(function (e) {
        console.error(e);
        toast(describeError(e), {kind: 'error', timeout: 0});
    });
}

window.addEventListener('load', main, false);

export { Application };
