/* Copyright 2012, Blaise Tine. */

import * as utils from './utils.js';
import { Globals } from './settings.js';
import { decodeProject } from './projectFile.js';
import { readRecordingInfo, joinRecording, splitRecording, writeBundle, readBundle } from './recording/recordingFile.js';
import { MAGIC, readMagic } from './fileFormat.js';
import { RecordingPlayer, formatTime } from './recording/player.js';
import { finalSaving } from './collab/canvas.js';
import { toast, describeError } from './ui/toast.js';
import { track } from './analytics.js';
import { DEFAULT_PAPER, findSurface } from './rendering/surface.js';
import { makeSwatchButtons, renderSwatchButtons, hexToBg } from './ui/paper.js';

//--
var TouchEvent = utils.TouchEvent;

//--
var SELECT_TIMEOUT = 500;  // 0.5 sec

//--
var Gallery = function () {
    //--
    this.gallery = null;
    this.title = null;
    this.save = null;
    this.overlay = null;
    this.mainframe = null;
    this.files = null;
    this.menuNew = null;
    this.menuEdit = null;
    this.menuExport = null;
    this.menuExportRec = null;      // the export menu of a recording
    this.playButton = null;         // the edit menu's Play: a painting's recording
    this.recButtons = [];           // the export menu's buttons for a painting's recording
    this.player = null;             // the RecordingPlayer, made on first use
    this.shareButton = null;
    this.shareFile = null;          // the PNG of the painting the export menu is open for
    this.active_menu = null;
    this.newProjBgColor = null;
    this.newProjWidth = null;
    this.newProjHeight = null;
    this.newProjSurfaces = null;    // the surface swatches
    this.newSurface = DEFAULT_PAPER.surface;        // the surface picked for a new painting (remembered)
    this.selected_project = null;
    this.active_project = null;
    this.current = null;            // the stored project on the canvas, or null for an unsaved one
    this.afterSave = null;          // what to do once the save dialog is answered
    this.busy = false;
    this.touchHoldTimeoutID = null;
    this.menuVisible = false;
    this.closeOnRelease = false;    // the touch on "+" started with its bar open
    this.userOpen = false;          // the user asked for the painting being opened (Help may open once)
};

Gallery.prototype.init = function () {
    //--
    var that = this;

    //--
    this.gallery = document.getElementById('gallery');
    this.title = document.getElementById('gallery-title');
    this.save = document.getElementById('save');
    this.mainframe = document.getElementById('mainframe');
    this.overlay = document.getElementById('dialog-overlay');

    //--
    var saveYesButton = document.getElementById('save-yes-btn');
    saveYesButton.addEventListener('click', function (event) { that.__saveYes(); }, false);

    //--
    var saveNoButton = document.getElementById('save-no-btn');
    saveNoButton.addEventListener('click', function (event) { that.__saveNo(); }, false);

    //--
    var saveCloseButton = document.getElementById('save-close');
    saveCloseButton.addEventListener('click', function (event) { that.__saveClose(); }, false);

    //--
    var importFile = document.getElementById('gallery-import-file');
    importFile.addEventListener('change', function (event) {
        var file = importFile.files[0];
        importFile.value = '';
        if (file) {
            that.__importProject(file);
        }
    }, false);

    //--
    var projectButton = document.getElementById('gallery-export-project-btn');
    projectButton.addEventListener('click', function () { that.__downloadProject(); }, false);

    //--
    var createButton = document.getElementById('gallery-create-btn');
    createButton.addEventListener('click', function (event) { that.userOpen = true; that.__newProject(); }, false);
    ['screen', 'portrait', 'landscape'].forEach(function (preset) {
        document.getElementById('gallery-size-' + preset).addEventListener('click', function () { that.__presetSize(preset); }, false);
    });

    //--
    var openButton = document.getElementById('gallery-open-btn');
    openButton.addEventListener('click', function (event) { that.userOpen = true; that.__openProject(); }, false);

    //--
    var deleteButton = document.getElementById('gallery-delete-btn');
    deleteButton.addEventListener('click', function (event) { that.__delete(); }, false);

    //--
    var openButton = document.getElementById('gallery-export-btn');
    openButton.addEventListener('click', function (event) { that.__export(); }, false);

    //--
    this.shareButton = document.getElementById('gallery-export-share-btn');
    this.shareButton.addEventListener('click', function () { that.__share(); }, false);

    //--
    var imageButton = document.getElementById('gallery-export-gallery-btn');
    imageButton.addEventListener('click', function () { that.__downloadImage(); }, false);

    //--
    this.menuNew  = document.getElementById('gallery-new');
    this.menuEdit = document.getElementById('gallery-edit');
    this.menuExport = document.getElementById('gallery-export');
    this.menuExportRec = this.__makeRecordingExportMenu();
    this.__makeRecordingButtons();
    this.newProjBgColor = document.getElementById('gallery-color');
    this.newProjWidth   = document.getElementById('gallery-width');
    this.newProjHeight  = document.getElementById('gallery-height');
    this.newProjSurfaces = document.getElementById('gallery-surface');
    makeSwatchButtons(this.newProjSurfaces, 'gallery-surface', function (id) { that.setNewSurface(id, true); });
    this.newProjBgColor.addEventListener('input', function () { that.__renderSurfaces(); }, false);

    //--
    this.newProjBgColor.value = utils.rgb2hex(Globals.DEFAULT_CANVAS_COLOR);
    this.sizeTyped = false;
    this.onResize();
    // a typed size stays until both fields are cleared; the default then follows the window again
    var typed = function () {
        that.sizeTyped = !!(that.newProjWidth.value || that.newProjHeight.value);
        that.__markPreset(that.sizeTyped ? null : 'screen');
    };
    this.newProjWidth.addEventListener('input', typed, false);
    this.newProjHeight.addEventListener('input', typed, false);

    //--
    this.files = document.getElementById('gallery-files');
    app.touch.attach(this.files, TouchEvent.ALL, function (event) { that.__onThumbNailTouch(event); });

    //--
    this.__makeProjectFile(null, null);

    //--
    if (app.storage.available) {
        app.storage.list().then(function (records) {
            // a recording of a stored painting is played from the painting's tile; the newest, when several
            var paintings = new Set(), linked = {};
            records.forEach(function (r) { if (r.kind !== 'recording') paintings.add(r.id); });
            records.forEach(function (r) {
                if (r.kind === 'recording' && r.painting && paintings.has(r.painting) && !linked[r.painting]) linked[r.painting] = r;
            });
            records.forEach(function (record) {
                if (record.kind === 'recording' && linked[record.painting] === record) {
                    return;
                }
                that.files.appendChild(that.__makeProjectFile(null, record, linked[record.id] || null).thumb);
            });
        }, function (e) {
            toast(describeError(e), {kind: 'error'});
        });
    }
};

// While painting together (or recording) the canvas is the session's: nothing in the gallery may replace it.
function blockedBySession() {
    //--
    if (app.collabUI && app.collabUI.isSessionActive) {
        toast('End the session to open the gallery.');
        return true;
    }
    if (app.collabUI && app.collabUI.isRecording) {
        toast('Stop recording to open the gallery.');
        return true;
    }
    return false;
}

// Shows the gallery, asking to save unsaved work first; `after` runs once that is settled.
Gallery.prototype.open = function (after) {
    //--
    if (blockedBySession()) {
        return false;
    }
    if (this.player && this.player.isOpen) {
        toast('Close the recording to open the gallery.');
        return false;
    }
    this.userOpen = false;
    this.mainframe.style.display = 'none';
    this.gallery.style.display = 'block';
    //--
    this.__unlessUnsaved(typeof after === 'function' ? after : function () {}, typeof after === 'function' ? after : null);
    return false;
};

// The new-painting size follows the window (after a rotation too), unless the user typed one.
Gallery.prototype.onResize = function () {
    //--
    if (!this.newProjWidth || this.sizeTyped) {
        return;
    }
    var size = defaultCanvasSize();
    this.newProjWidth.value  = size.width;
    this.newProjHeight.value = size.height;
};

// A typed width or height: a whole number of pixels within the limits; the default if it is not a number.
function canvasDimension(value, fallback, min, max) {
    //--
    var n = Math.round(Number(value));
    return (value === '' || !Number.isFinite(n)) ? fallback : Math.min(Math.max(n, min), max);
}

// The window in device pixels, scaled down uniformly to the largest canvas: a new painting is then
// drawn 1:1 with the screen's pixels (the fit shows it at 1/devicePixelRatio).
function defaultCanvasSize() {
    //--
    var dpr = window.devicePixelRatio || 1;
    var w = window.innerWidth * dpr, h = window.innerHeight * dpr;
    var k = Math.min(1, Globals.MAX_CANVAS_WIDTH / w, Globals.MAX_CANVAS_HEIGHT / h);
    return { width:  Math.max(Globals.MIN_CANVAS_WIDTH, Math.round(w * k)),
             height: Math.max(Globals.MIN_CANVAS_HEIGHT, Math.round(h * k)) };
}

Gallery.prototype.close = function () {
    //--
    this.__onSelectProject(null);

    //--
    this.gallery.style.display = 'none';
    this.mainframe.style.display = 'block';

    //--
    app.toolbar.firstUse();
    if (this.userOpen) {
        this.userOpen = false;
        app.info.openFirstTime();
    }
};

// A gallery tile for a stored project record, or the "new project" tile when record is null.
// Reuses `project` (and its tile's place) when given. `linked`: the painting's recording record (by
// default the one `project` had), played from a mark on the tile.
Gallery.prototype.__makeProjectFile = function (project, record, linked) {
    //--
    var thumb;
    var img;
    var url = '';
    var process = null;
    if (linked === undefined) {
        linked = (project && project.recording) || null;
    }

    //--
    if (record) {
        url = record.thumb ? URL.createObjectURL(record.thumb) : '';
        var recording = (record.kind === 'recording');
        if (recording) {
            linked = null;
        }
        thumb = document.createElement('div');
        thumb.className = recording ? 'fileItem is-recording' : linked ? 'fileItem has-recording' : 'fileItem';

        img = document.createElement('div');
        if (url) {
            img.style.backgroundImage = 'url(' + url + ')';
        }
        img.className = 'img';
        thumb.appendChild(img);
        if (recording) {
            var mark = document.createElement('span');
            mark.className = 'fileItem-play';
            mark.setAttribute('aria-hidden', 'true');
            img.appendChild(mark);
        } else if (linked) {
            process = document.createElement('span');
            process.className = 'fileItem-process';
            process.setAttribute('role', 'button');
            process.setAttribute('aria-label', 'Play how it was painted');
            process.title = 'Play how it was painted (' + formatTime(linked.duration || 0) + ')';
            img.appendChild(process);
        }

        var desc = document.createElement('p');
        var third = recording ? 'Recording ' + formatTime(record.duration || 0) : record.width + 'x' + record.height;
        [record.name, new Date(record.modified).toLocaleDateString(), third].forEach(function (line, i) {
            if (i) desc.appendChild(document.createElement('br'));
            desc.appendChild(document.createTextNode(line));
        });
        thumb.appendChild(desc);
    } else {
        thumb = document.getElementById('gallery-files-newProject');
        img = thumb.getElementsByClassName('img')[0];
    }

    //--
    if (project && project.url) {
        URL.revokeObjectURL(project.url);
    }
    var fields = record ? {id: record.id, name: record.name, width: record.width, height: record.height}
                        : {id: null, name: null, width: 0, height: 0};
    project = project || {};
    project.id     = fields.id;
    project.name   = fields.name;
    project.width  = fields.width;
    project.height = fields.height;
    project.url    = url;
    project.thumb  = thumb;
    project.img    = img;
    project.kind   = (record && record.kind) || 'project';
    project.record = record;
    project.recording = linked || null;

    img.__project = project;
    if (mark) {
        mark.__project = project;
    }
    if (process) {
        process.__project = project;
        process.__play = true;
    }

    return project;
};

// The new-painting sizes: the screen's own (it then follows a rotation again), or it turned upright
// or on its side.
Gallery.prototype.__presetSize = function (preset) {
    //--
    var size = defaultCanvasSize();
    var long = Math.max(size.width, size.height), short = Math.min(size.width, size.height);
    var w = (preset == 'portrait') ? short : (preset == 'landscape') ? long : size.width;
    var h = (preset == 'portrait') ? long : (preset == 'landscape') ? short : size.height;
    this.newProjWidth.value = w;
    this.newProjHeight.value = h;
    this.sizeTyped = (preset != 'screen');
    this.__markPreset(preset);
};

// The size button shown pressed: the preset in use, or none for a typed size.
Gallery.prototype.__markPreset = function (preset) {
    //--
    ['screen', 'portrait', 'landscape'].forEach(function (p) {
        document.getElementById('gallery-size-' + p).setAttribute('aria-pressed', String(p === preset));
    });
};

// The action bar shows above the paintings, which slide down by its height.
// The surface a new painting is made on: `id` when it is one (remembered when the user picked it).
Gallery.prototype.setNewSurface = function (id, picked) {
    //--
    if (!findSurface(id)) {
        return;
    }
    this.newSurface = id;
    if (picked) {
        app.preferences.save('newPainting.surface', id);
    }
    this.__renderSurfaces();
};

// The swatches, in the background colour, the one picked pressed; drawn while the bar shows.
Gallery.prototype.__renderSurfaces = function () {
    //--
    if (this.newProjSurfaces && this.menuNew.style.display !== 'none') {
        renderSwatchButtons(this.newProjSurfaces, this.newSurface, hexToBg(this.newProjBgColor.value));
    }
};

Gallery.prototype.__onTouchHold = function (event) {
    //--
    var that = this;

    //--
    this.touchHoldTimeoutID = null;
    if (this.active_menu) {
        this.files.style.setProperty('--menu-height', this.active_menu.offsetHeight + 'px');
    }

    //--
    function __webkitTransitionEndHandler(event) {
        event.target.removeEventListener("webkitTransitionEnd", __webkitTransitionEndHandler, false);
    }
    this.files.addEventListener("webkitTransitionEnd", __webkitTransitionEndHandler, false);
    window.setTimeout(function () {that.files.classList.add('files-slidedown');}, 0);
    this.menuVisible = true;
};

Gallery.prototype.__onSelectProject = function (project) {
    //--
    if (this.selected_project) {
        this.selected_project.img.style.border = null;
    }
    if (this.active_menu) {
        this.active_menu.style.display = 'none';
    }
    if (project) {
        project.img.style.border = '1px solid yellow';
        if (project.id) {
            this.active_project = project;
            this.active_menu = this.menuEdit;
            this.playButton.style.display = project.recording ? '' : 'none';
        } else {
            this.active_project = null;
            this.active_menu = this.menuNew;
        }
        this.active_menu.style.display = '';
        this.__renderSurfaces();
        if (this.menuVisible) {
            this.files.style.setProperty('--menu-height', this.active_menu.offsetHeight + 'px');
        }
    } else {
        //--
        this.files.classList.remove('files-slidedown');
        this.menuVisible = false;
        //--
        this.menuNew.style.display = 'none';
        this.menuEdit.style.display = 'none';
        if (this.menuExportRec) {
            this.menuExportRec.style.display = 'none';
        }
    }
    this.selected_project = project;
};

Gallery.prototype.__onThumbNailTouch = function (event) {
    //--
    var that = this;

    //--
    var project = event.target.__project;
    if (project == null) {
        return;
    }
    
    //--
    if (this.touchHoldTimeoutID) {
        window.clearTimeout(this.touchHoldTimeoutID);
        this.touchHoldTimeoutID = null;
    }

    //--
    switch (event.etype) {
    case TouchEvent.START:
        //--
        // a second tap on "+" closes the new-painting bar, when the finger lifts
        this.closeOnRelease = !project.id && this.menuVisible && this.active_menu === this.menuNew;
        if (this.closeOnRelease) {
            break;
        }
        this.__onSelectProject(project);
        
        //--
        if (!this.menuVisible) {
            this.touchHoldTimeoutID = window.setTimeout(function () { that.__onTouchHold(); }, SELECT_TIMEOUT);
        }
        break;
    case TouchEvent.END:
        //--
        if (event.endTarget && event.endTarget.__project !== project) {
            break;                      // released over something else: no click
        }
        if (this.closeOnRelease) {
            this.closeOnRelease = false;
            this.__onSelectProject(null);
        } else if (!this.menuVisible) {
            if (event.target.__play && project.recording) {
                this.__openRecording(this.__recordingOf(project));
            } else if (project.id) {
                this.userOpen = true;
                this.__openProject();
            } else {
                this.__onTouchHold();       // the new-painting form: size, background, Create
            }
        }
        break;
    }
};

Gallery.prototype.__openProject = function () {
    //--
    var that = this;

    //--
    if (this.active_project && this.active_project.kind === 'recording') {
        this.userOpen = false;
        this.__openRecording(this.active_project);
        return;
    }
    this.__loadProject(function () { track('painting-open', 'Open a painting'); that.close(); });
};

// Runs `action` now, or after the save dialog when the canvas has unsaved work it would replace
// (joining someone else's painting). Closing the dialog drops the action.
Gallery.prototype.unlessUnsaved = function (action) {
    //--
    this.__unlessUnsaved(action);
};

// The painting screen, for an invitation link opened while the gallery shows (the app starts
// there). A blank painting stands in when none is open, until the host's arrives.
Gallery.prototype.showCanvas = function () {
    //--
    if (!app.device.canvasWidth || !app.device.canvasHeight) {
        var size = defaultCanvasSize();
        app.device.newProject(size.width, size.height, 0xff000000 | utils.rgba2bgra(Globals.DEFAULT_CANVAS_COLOR), DEFAULT_PAPER);
        this.current = null;
    }
    if (this.gallery.style.display !== 'none') {
        this.close();
    }
};

// Runs `action` now, or after the save dialog when the canvas has unsaved work it would replace.
// `action` now, or after offering to save an unsaved painting (`afterSave` follows that save; `action` by
// default). A session or a recording that just ended is still saving its painting, and a recording that
// stopped is still being stored (linked to the painting shown, its picture from the canvas): both are waited
// for, the last action asked meanwhile running then.
Gallery.prototype.__unlessUnsaved = function (action, afterSave) {
    //--
    var that = this;
    var saving = finalSaving();
    var storing = app.collabUI ? app.collabUI.recordingStoring : null;
    if (saving || storing) {
        var waiting = !!this.__afterSaving;
        this.__afterSaving = [action, afterSave];
        if (!waiting) {
            var note = toast('Saving…', {timeout: 0});
            Promise.all([saving, storing]).then(function () {
                var next = that.__afterSaving;
                note.close();
                that.__afterSaving = null;
                that.__unlessUnsaved(next[0], next[1]);
            });
        }
        return;
    }
    if (app.device.isCanvasDirty) {
        this.__save(afterSave === undefined ? action : afterSave);
    } else {
        action();
    }
};

Gallery.prototype.__newProject = function () {
    //--
    var that = this;
    if (blockedBySession()) {
        return;
    }

    //--
    this.__unlessUnsaved(function () {
        var size   = defaultCanvasSize();
        var width  = canvasDimension(that.newProjWidth.value, size.width, Globals.MIN_CANVAS_WIDTH, Globals.MAX_CANVAS_WIDTH);
        var height = canvasDimension(that.newProjHeight.value, size.height, Globals.MIN_CANVAS_HEIGHT, Globals.MAX_CANVAS_HEIGHT);
        var color  = 0xff000000 | utils.rgba2bgra(utils.hex2rgb(that.newProjBgColor.value));
        try {
            app.device.newProject(width, height, color, { surface: that.newSurface, texture: DEFAULT_PAPER.texture });
        } catch (e) {
            app.device.isCanvasDirty = false;   // a half-made painting is not worth a save prompt
            toast('Could not create the painting: ' + describeError(e), {kind: 'error'});
            return;
        }
        that.current = null;
        track('painting-new', 'New painting');

        //--
        that.close();
    });
};

Gallery.prototype.__setBusy = function (busy) {
    //--
    this.busy = busy;
    ['save-yes-btn', 'save-no-btn'].forEach(function (id) { document.getElementById(id).disabled = busy; });
};

// Shows the save dialog; `after` runs once the painting is saved or the user declines.
Gallery.prototype.__save = function (after) {
    //--
    var saveName = document.getElementById('save-name');
    saveName.value = this.current ? this.current.name : 'untitled';
    this.afterSave = after;
    this.overlay.style.display = 'block';
    this.save.style.display = 'block';
};

Gallery.prototype.__saveYes = function () {
    //--
    var that = this;

    //--
    if (this.busy) {
        return;
    }

    //--
    var saveName = document.getElementById('save-name');
    var projectName = saveName.value;
    if (projectName == "") {
        projectName = 'untitled';
    }

    //--
    this.__setBusy(true);
    var progress = toast('Saving\u2026', {timeout: 0});
    var target = this.current;
    app.device.createStorageData(projectName).then(function (blob) {
        return app.storage.save(target ? target.id : null, blob);
    }).then(function (record) {
        //--
        var oldThumb = target ? target.thumb : null;
        var project = that.__makeProjectFile(target, record);
        if (oldThumb && oldThumb.parentNode === that.files) {
            that.files.replaceChild(project.thumb, oldThumb);
        } else {
            that.files.insertBefore(project.thumb, that.files.firstChild.nextSibling);
        }
        that.current = project;
        app.device.isCanvasDirty = false;
        progress.close();
        toast('Saved \u201c' + record.name + '\u201d.');
        that.__setBusy(false);
        that.__saveDone();
    }, function (e) {
        // the dialog stays open and the work stays marked unsaved
        progress.close();
        toast(describeError(e), {kind: 'error'});
        that.__setBusy(false);
    });
};

Gallery.prototype.__saveNo = function () {
    //--
    if (this.busy) {
        return;
    }
    app.device.isCanvasDirty = false;
    this.__saveDone();
};

// The dialog's close box: nothing is saved, the work stays marked unsaved, the pending action is dropped.
Gallery.prototype.__saveClose = function () {
    //--
    if (this.busy) {
        return;
    }
    this.afterSave = null;
    this.save.style.display = 'none';
    this.overlay.style.display = 'none';
};

Gallery.prototype.__saveDone = function () {
    //--
    var after = this.afterSave;
    this.afterSave = null;
    this.save.style.display = 'none';
    this.overlay.style.display = 'none';
    if (after) {
        after();
    }
};

Gallery.prototype.__delete = function () {
    //--
    var that = this;
    var project = this.selected_project;

    //--
    var linked = project.recording;
    app.storage.remove(project.id).then(function () {
        if (that.current && that.current.id === project.id) {
            // the open painting's record is gone: the next save creates a new one
            that.current = null;
        }
        if (project.url) {
            URL.revokeObjectURL(project.url);
        }
        var place = project.thumb.nextSibling;
        that.files.removeChild(project.thumb);
        that.__onSelectProject(null);
        if (linked) {
            // its recording stays, on a tile of its own
            return app.storage.updateRecording(linked.id, {painting: null}).then(function (record) {
                if (record) {
                    that.files.insertBefore(that.__makeProjectFile(null, record).thumb, place);
                }
            });
        }
    }).catch(function (e) {
        toast(describeError(e), {kind: 'error'});
    });
};

// Makes the selected project the one on the canvas, then calls back.
Gallery.prototype.__loadProject = function (callback) {
    //--
    var that = this;
    var project = this.active_project;

    //--
    if (this.current && this.current.id === project.id) {
        callback();                 // already on the canvas, with whatever unsaved work it has
        return;
    }
    if (this.busy || blockedBySession()) {
        return;
    }
    this.__unlessUnsaved(function () {
        that.__setBusy(true);
        var progress = toast('Opening\u2026', {timeout: 0});
        app.device.openProject(project.id).then(function () {
            that.current = project;
            progress.close();
            that.__setBusy(false);
            callback();
        }, function (e) {
            progress.close();
            that.__setBusy(false);
            toast(describeError(e), {kind: 'error'});
        });
    });
};

// Stores a painting or a recording file picked by the user (told apart by its start, else its name), after
// checking it reads.
Gallery.prototype.__importProject = function (file) {
    //--
    var that = this;

    //--
    if (!app.storage.available) {
        toast("Paintings can't be saved in this browser mode.", {kind: 'error'});
        return;
    }
    readMagic(file).then(function (magic) {
        if (magic === MAGIC.recording || magic === MAGIC.bundle || /\.paletta-rec$/i.test(file.name)) {
            that.__importRecording(file, magic === MAGIC.bundle);
        } else {
            that.__importPainting(file);
        }
    }, function (e) {
        toast(describeError(e), {kind: 'error'});
    });
};

Gallery.prototype.__importPainting = function (file) {
    //--
    var that = this;

    //--
    decodeProject(file).then(function () {
        return app.storage.save(null, file, {modified: Date.now()});
    }).then(function (record) {
        var project = that.__makeProjectFile(null, record);
        that.files.insertBefore(project.thumb, that.files.firstChild.nextSibling);
        track('import-painting', 'Import a painting');
        toast('Imported \u201c' + record.name + '\u201d.');
    }, function (e) {
        toast(describeError(e), {kind: 'error'});
    });
};

// Downloads the selected project's file, as stored, for backup or another device.
Gallery.prototype.__downloadProject = function () {
    //--
    var that = this;
    var project = this.active_project;

    //--
    app.storage.load(project.id).then(function (blob) {
        if (!blob) {
            throw new Error('This painting is no longer stored.');
        }
        utils.saveAs(blob, that.__fileName(project) + '.paletta');
        track('export-painting', 'Export a painting');
    }).catch(function (e) {
        toast(describeError(e), {kind: 'error'});
    });
};

// The export menu works on the selected painting, loaded into the canvas first. The PNG is made
// while the menu opens: Safari only lets share() run inside the tap that asks for it.
Gallery.prototype.__export = function () {
    //--
    var that = this;
    var project = this.active_project;

    //--
    this.shareFile = null;
    if (project && project.kind === 'recording') {
        this.__showMenu(this.menuExportRec);
        return;
    }
    this.__loadProject(function () {
        app.device.getPicture().toBlob(function (blob) {
            if (!blob) {
                toast('The image could not be made.', {kind: 'error'});
                return;
            }
            var file = new File([blob], that.__fileName(project) + '.png', {type: 'image/png'});
            var canShare = !!(navigator.canShare && navigator.canShare({files: [file]}));
            that.shareFile = file;
            that.shareButton.style.display = canShare ? '' : 'none';
            that.recButtons.forEach(function (b) { b.style.display = project.recording ? '' : 'none'; });
            if (that.active_menu) {
                that.active_menu.style.display = 'none';
            }
            that.active_menu = that.menuExport;
            that.active_menu.style.display = 'block';
        }, 'image/png');
    });
};

/** A file name from a painting's name. */
Gallery.prototype.__fileName = function (project) {
    //--
    return ((project && project.name) || 'untitled').replace(/[\\/:*?"<>|]+/g, '_');
};

Gallery.prototype.__share = function () {
    //--
    var file = this.shareFile;
    if (!file) {
        return;
    }
    // no await before share(): it must run inside the tap
    track('export-share', 'Share an image');
    navigator.share({files: [file], title: file.name.replace(/\.png$/, '')}).catch(function (e) {
        if (e && e.name !== 'AbortError') {
            toast(describeError(e), {kind: 'error'});
        }
    });
};

Gallery.prototype.__downloadImage = function () {
    //--
    if (this.shareFile) {
        utils.saveAs(this.shareFile, this.shareFile.name);
        track('export-image', 'Export an image');
    }
};

Gallery.prototype.saveSession = async function(device, name) {
    if (!app.storage.available) {
        throw new Error('Storage unavailable');
    }
    var target = this.current;
    var projectName = (target && target.name) ? target.name : (name || 'collab-autosave');
    var blob = await device.createStorageData(projectName);
    var record = await app.storage.save(target ? target.id : null, blob);
    var oldThumb = target ? target.thumb : null;
    var project = this.__makeProjectFile(target, record);
    if (oldThumb && oldThumb.parentNode === this.files) {
        this.files.replaceChild(project.thumb, oldThumb);
    } else if (!target) {
        this.files.insertBefore(project.thumb, this.files.firstChild.nextSibling);
    }
    this.current = project;
    device.isCanvasDirty = false;
    return record;
};

Gallery.prototype.saveCopy = async function(device, name) {
    if (!app.storage.available) {
        throw new Error('Storage unavailable');
    }
    var projectName = name || (this.current ? this.current.name + ' (copy)' : 'collab copy');
    var blob = await device.createStorageData(projectName);
    var record = await app.storage.save(null, blob);
    var project = this.__makeProjectFile(null, record);
    this.files.insertBefore(project.thumb, this.files.firstChild.nextSibling);
    return record;
};

// ── recordings ──────────────────────────────────────────────────────────────
//
// A recording of a stored painting (its `painting` field) is played from the painting's tile and exported
// from the painting's menu; a recording without one (imported alone, or its painting erased) has a tile of
// its own. A recording made on a painting that has one goes on with it: a segment per sitting.

// The export menu of a recording: the recording file, or a video made from it.
Gallery.prototype.__makeRecordingExportMenu = function () {
    //--
    var that = this;
    var menu = document.createElement('div');
    menu.id = 'gallery-export-recording';
    menu.className = 'gallery-menu';
    menu.style.display = 'none';
    [['gallery-export-rec-btn', 'Recording file', function () { that.__downloadRecording(that.active_project); }],
     ['gallery-export-video-btn', 'Video', function () { that.__exportVideo(that.active_project); }]].forEach(function (b) {
        menu.appendChild(that.__menuButton(b[0], b[1], b[2]));
    });
    if (this.menuExport && this.menuExport.parentNode) {
        this.menuExport.parentNode.insertBefore(menu, this.menuExport.nextSibling);
    }
    return menu;
};

Gallery.prototype.__menuButton = function (id, text, run) {
    //--
    var button = document.createElement('button');
    button.id = id;
    button.className = 'button';
    button.type = 'button';
    button.textContent = text;
    button.addEventListener('click', run, false);
    return button;
};

// A painting's recording: Play in its menu; the painting with it, the recording alone and a video in its
// export menu (shown for a painting that has one).
Gallery.prototype.__makeRecordingButtons = function () {
    //--
    var that = this;
    var open = document.getElementById('gallery-open-btn');
    this.playButton = this.__menuButton('gallery-play-btn', 'Play', function () {
        var project = that.active_project;
        if (project && project.recording) {
            that.__openRecording(that.__recordingOf(project));
        }
    });
    this.playButton.style.display = 'none';
    if (open && open.parentNode) {
        open.parentNode.insertBefore(this.playButton, open.nextSibling);
    }
    var forPainting = function (run) {
        return function () {
            var project = that.active_project;
            if (project && project.recording) {
                run(project);
            }
        };
    };
    this.recButtons = [
        this.__menuButton('gallery-export-bundle-btn', 'Project with recording', forPainting(function (p) { that.__downloadBundle(p); })),
        this.__menuButton('gallery-export-painting-rec-btn', 'Recording', forPainting(function (p) { that.__downloadRecording(that.__recordingOf(p)); })),
        this.__menuButton('gallery-export-painting-video-btn', 'Video', forPainting(function (p) { that.__exportVideo(that.__recordingOf(p)); }))
    ];
    if (this.menuExport) {
        this.recButtons.forEach(function (b) {
            b.style.display = 'none';
            that.menuExport.appendChild(b);
        });
    }
};

Gallery.prototype.__showMenu = function (menu) {
    //--
    if (this.active_menu) {
        this.active_menu.style.display = 'none';
    }
    this.active_menu = menu;
    menu.style.display = '';
};

// The tile of a stored painting or recording, by id.
Gallery.prototype.__projectById = function (id) {
    //--
    var items = this.files ? this.files.children : [];
    for (var i = 0; i < items.length; ++i) {
        var img = items[i].getElementsByClassName('img')[0];
        if (img && img.__project && img.__project.id === id) {
            return img.__project;
        }
    }
    return null;
};

// What the player and the exports take for a painting's recording (a recording's tile is its own).
Gallery.prototype.__recordingOf = function (project) {
    //--
    if (!project || project.kind === 'recording') {
        return project;
    }
    var record = project.recording;
    return record ? {id: record.id, name: record.name, kind: 'recording', record: record, painting: project} : null;
};

// The stored recording `id`: its tile, or the painting's whose recording it is.
Gallery.prototype.__recordingById = function (id) {
    //--
    var items = this.files ? this.files.children : [];
    for (var i = 0; i < items.length; ++i) {
        var img = items[i].getElementsByClassName('img')[0];
        var project = img && img.__project;
        if (project && project.kind === 'recording' && project.id === id) {
            return project;
        }
        if (project && project.recording && project.recording.id === id) {
            return this.__recordingOf(project);
        }
    }
    return null;
};

/** The recording record of the stored painting `id`, or null: recording on it goes on with that one. */
Gallery.prototype.recordingFor = function (id) {
    //--
    var project = (id === null || id === undefined) ? null : this.__projectById(id);
    return (project && project.kind !== 'recording' && project.recording) || null;
};

Gallery.prototype.__addTile = function (record, linked) {
    //--
    var project = this.__makeProjectFile(null, record, linked);
    this.files.insertBefore(project.thumb, this.files.firstChild.nextSibling);
    return project;
};

// Shows a recording record: on its painting's tile when it has one there, else on a tile of its own.
Gallery.prototype.__showRecording = function (record) {
    //--
    var own = this.__projectById(record.id);
    var painting = record.painting ? this.__projectById(record.painting) : null;
    if (painting && painting.kind !== 'recording') {
        if (own && own.thumb.parentNode === this.files) {
            this.files.removeChild(own.thumb);
        }
        this.__replaceTile(painting, painting.record, record);
        return;
    }
    if (own) {
        this.__replaceTile(own, record);
    } else {
        this.__addTile(record);
    }
};

Gallery.prototype.__replaceTile = function (project, record, linked) {
    //--
    var oldThumb = project.thumb;
    this.__makeProjectFile(project, record, linked);
    if (oldThumb.parentNode === this.files) {
        this.files.replaceChild(project.thumb, oldThumb);
    }
};

// A recording file: its sittings become a recording's segments (and a bundle's painting a painting, with it).
Gallery.prototype.__importRecording = async function (file, bundle) {
    //--
    try {
        var parts = bundle ? await readBundle(file) : {painting: null, recording: file};
        if (parts.painting) {
            await decodeProject(parts.painting);
        }
        var split = await splitRecording(parts.recording);
        await Promise.all(split.sittings.map(function (s) { return readRecordingInfo(s.blob); }));
        var painting = parts.painting ? await app.storage.save(null, parts.painting, {modified: Date.now()}) : null;
        var record = null;
        for (var i = 0; i < split.sittings.length; ++i) {
            var s = split.sittings[i];
            record = await app.storage.addSegment(record ? record.id : null, s.blob, {
                continues: s.continues, name: split.name, modified: Date.now(), painting: painting ? painting.id : null});
        }
        track('import-recording', 'Import a recording');
        if (painting) {
            this.__addTile(painting, record);
            toast('Imported “' + painting.name + '” with its recording.');
        } else {
            this.__addTile(record);
            toast('Imported the recording “' + record.name + '”.');
        }
    } catch (e) {
        toast(describeError(e), {kind: 'error'});
    }
};

// The recording's segment files and their continuity, from its record as stored now.
Gallery.prototype.__loadRecording = async function (project) {
    //--
    var record = await app.storage.record(project.id);
    if (!record || record.kind !== 'recording') {
        throw new Error('This recording is no longer stored.');
    }
    var blobs = await app.storage.loadRecording(record);
    return {record: record, blobs: blobs, continues: record.segments.map(function (s) { return s.continues; })};
};

// The recording as one file: its segments, each a sitting.
function recordingFile(r) {
    return joinRecording({name: r.record.name}, r.blobs.map(function (blob, i) { return {blob: blob, continues: r.continues[i]}; }));
}

// Downloads a recording, its segments in one file.
Gallery.prototype.__downloadRecording = function (project) {
    //--
    var that = this;
    this.__loadRecording(project).then(recordingFile).then(function (blob) {
        utils.saveAs(blob, that.__fileName(project) + '.paletta-rec');
        track('export-recording', 'Export a recording');
    }).catch(function (e) {
        toast(describeError(e), {kind: 'error'});
    });
};

// Downloads a painting with its recording, in one file: importing it brings back both.
Gallery.prototype.__downloadBundle = function (painting) {
    //--
    var that = this;
    Promise.all([app.storage.load(painting.id), this.__loadRecording(this.__recordingOf(painting))]).then(function (got) {
        if (!got[0]) {
            throw new Error('This painting is no longer stored.');
        }
        return recordingFile(got[1]).then(function (recording) { return writeBundle(got[0], recording); });
    }).then(function (blob) {
        utils.saveAs(blob, that.__fileName(painting) + '.paletta');
        track('export-bundle', 'Export a painting with its recording');
    }).catch(function (e) {
        toast(describeError(e), {kind: 'error'});
    });
};

// A video plays the recording in real time (its options asked first): the player shows it, with its progress and Cancel.
Gallery.prototype.__exportVideo = function (project) {
    //--
    var that = this;
    track('export-video', 'Export a video');
    this.__openRecording(project, function () { that.player.exportAndSave(); });
};

// The player shows the recording on the painting screen; `then` runs once it is open.
Gallery.prototype.__openRecording = function (project, then) {
    //--
    var that = this;

    //--
    if (!project || this.busy || blockedBySession()) {
        return;
    }
    this.__unlessUnsaved(function () {
        if (project.painting) {
            project = that.__recordingOf(project.painting) || project;     // a recording stored meanwhile
        }
        that.__setBusy(true);
        var progress = toast('Opening…', {timeout: 0});
        that.__loadRecording(project).then(function (r) {
            var player = that.__player();
            that.__onSelectProject(null);
            that.gallery.style.display = 'none';
            that.mainframe.style.display = 'block';
            that.current = null;
            player.onEnd = function () { that.__recordingEnded(project, r.record); };
            return player.open(r.blobs, {id: project.id, continues: r.continues});
        }).then(function () {
            progress.close();
            that.__setBusy(false);
            if (then) {
                then();
            }
        }, function (e) {
            progress.close();
            that.__setBusy(false);
            that.mainframe.style.display = 'none';
            that.gallery.style.display = 'block';
            toast(describeError(e), {kind: 'error'});
        });
    });
};

Gallery.prototype.__player = function () {
    //--
    var that = this;
    if (!this.player) {
        this.player = new RecordingPlayer(app);
        this.player.onClose = function (how) {
            if (how.forked) {
                toast('This moment is now a new painting. Save it to keep it.');
                app.toolbar.firstUse();
            } else {
                that.mainframe.style.display = 'none';
                that.gallery.style.display = 'block';
            }
        };
    }
    return this.player;
};

// An imported recording has no picture until it was played to its end once: the final frame. A painting's
// recording shows on the painting's tile and needs none.
Gallery.prototype.__recordingEnded = function (project, record) {
    //--
    var that = this;
    if (!record || record.thumb || project.painting || !app.storage.available) {
        return;
    }
    var thumb = utils.dataURItoBlob(utils.generateThumbNail(app.device.getPicture(Globals.GALLERY_THUMBNAIL_SIZE), Globals.GALLERY_THUMBNAIL_SIZE, 'image/png'));
    app.storage.updateRecording(record.id, {thumb: thumb}).then(function (saved) {
        var tile = that.__projectById(record.id);
        if (saved && tile) {
            that.__replaceTile(tile, saved);
        }
    }, function () {
        // the tile keeps its play mark without a picture
    });
};

/** Opens the stored recording `id` in the player (the toast after a recording stops offers this). */
Gallery.prototype.openRecording = function (id) {
    //--
    var project = this.__recordingById(id);
    if (!project) {
        toast('This recording is no longer stored.', {kind: 'error'});
        return;
    }
    this.__openRecording(project);
};

/**
 * Stores a recording file made on this device (a sitting) and shows it. Call it while the canvas shows
 * the recording's final frame: that frame is the recording's picture. Resolves to the stored record.
 * @param {Blob} blob @param {string} name
 * @param {{painting?: number | null, resume?: number | null, continues?: boolean}} [options]
 *        painting: the stored painting recorded; resume: the recording this one goes on with (a new one when
 *        null or no longer stored); continues: it starts on the picture that one ended on
 */
Gallery.prototype.saveRecording = async function (blob, name, options) {
    //--
    options = options || {};
    if (!app.storage.available) {
        throw new Error("Recordings can't be saved in this browser mode.");
    }
    var thumb = null;
    try {
        thumb = utils.dataURItoBlob(utils.generateThumbNail(app.device.getPicture(Globals.GALLERY_THUMBNAIL_SIZE), Globals.GALLERY_THUMBNAIL_SIZE, 'image/png'));
    } catch {
        thumb = null;               // a tile without a picture still opens
    }
    var painting = options.painting || null;
    var resume = options.resume || null;
    var before = painting ? this.recordingFor(painting) : null;
    var record = await app.storage.addSegment(resume, blob, {
        thumb: thumb, name: resume ? undefined : name, painting: painting, continues: !!options.continues});
    if (before && before.id !== record.id) {
        // a new recording of the painting: the one it had keeps a tile of its own
        var unlinked = await app.storage.updateRecording(before.id, {painting: null});
        if (unlinked) {
            this.__showRecording(unlinked);
        }
    }
    this.__showRecording(record);
    return record;
};

export { Gallery };

