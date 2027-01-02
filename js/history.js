/* Copyright 2012, Blaise Tine. */
import { swapTiles, recordBytes } from './tileUndo.js';

//--
var MAX_BUFFER_SIZE = 40000000; // 40 MB

var RecordType = {
    LAYER_NEW:      0x0,
    LAYER_DELETE:   0x1,
    LAYER_DRAW:     0x2,
    LAYER_MOVE:     0x3,
    LAYER_VISIBLE:  0x4,
    LAYER_OPACITY:  0x5,
    LAYER_BLENDMODE:0x6,
    LAYER_MERGE:    0x7,
    LAYER_UNMERGE:  0x8,
    PAPER:          0x9,
};

var History = function () {
    //--
    this.layerPanel = null;
    /** @type {import('./document.js').PaintDocument | null} */
    this.doc = null;

    //--
    this.canvasWidth = 0;
    this.canvasHeight = 0;
    this.changes = null;
    this.index = 0;
    this.replaceIndex = -1;
    this.storageSize = 0;
};

History.prototype.init = function () {
    //--
    this.layerPanel = app.layerPanel;
    this.attachDocument(app.document);
};

History.prototype.attachDocument = function (doc) {
    //--
    var that = this;
    this.doc = doc;
    doc.on('reset', function () { that.reset(doc.width, doc.height); });
};

History.prototype.reset = function (canvasWidth, canvasHeight) {
    //--
    this.canvasWidth  = canvasWidth;
    this.canvasHeight = canvasHeight;

    //--
    this.changes = [];
    this.index = 0;
    this.storageSize = 0;
    this.replaceIndex = -1;

    //--
    app.historyPrev.enable(false);
    app.historyNext.enable(false);
};


History.prototype.addLayerNew = function (index) {
    //--
    this.__add(RecordType.LAYER_NEW, index, 8);
};

History.prototype.__revertLayerNew = function (index, change) {
    //--
    this.replaceIndex = index;
    this.layerPanel.deleteLayer(change.data);
    this.replaceIndex = -1;
};

History.prototype.addLayerDelete = function (index, layer) {
    //--
    this.__add(RecordType.LAYER_DELETE, {index:index, layer:layer}, 2 * 8 + layer.colorBuffer.byteLength);
};

History.prototype.__revertLayerDelete = function (index, change) {
    //--
    this.replaceIndex = index;
    this.layerPanel.insertLayer(change.data.index, change.data.layer);
    this.replaceIndex = -1;
};

History.prototype.addLayerMerge = function (indexFrom, layerFrom, layerTo) {
    //--
    this.__add(RecordType.LAYER_MERGE, {indexFrom:indexFrom, layerFrom:layerFrom, layerTo:layerTo},
               3 * 8 + layerFrom.colorBuffer.byteLength + layerTo.colorBuffer.byteLength);
};

History.prototype.__revertLayerMerge = function (index, change) {
    //--
    this.replaceIndex = index;
    this.layerPanel.unmergeLayer(change.data.indexFrom, change.data.layerFrom, change.data.layerTo);
    this.replaceIndex = -1;
};

History.prototype.addLayerUnmerge = function (index) {
    //--
    this.__add(RecordType.LAYER_UNMERGE, index, 1 * 8);
};

History.prototype.__revertLayerUnmerge = function (index, change) {
    //--
    this.replaceIndex = index;
    this.layerPanel.mergeLayer(change.data);
    this.replaceIndex = -1;
};

History.prototype.addLayerOpacity = function (index, opacity) {
    //--
    this.__add(RecordType.LAYER_OPACITY, {index:index, opacity:opacity}, 2 * 8);
};

History.prototype.__revertLayerOpacity = function (index, change) {
    //--
    this.replaceIndex = index;
    this.layerPanel.setLayerOpacity(change.data.index, change.data.opacity);
    this.replaceIndex = -1;
};

History.prototype.addLayerBlendMode = function (index, blendMode) {
    //--
    this.__add(RecordType.LAYER_BLENDMODE, {index:index, blendMode:blendMode}, 2 * 8);
};

History.prototype.__revertLayerBlendMode = function (index, change) {
    //--
    this.replaceIndex = index;
    this.layerPanel.setLayerBlendMode(change.data.index, change.data.blendMode);
    this.replaceIndex = -1;
};

History.prototype.addLayerVisible = function (index, visible) {
    //--
    this.__add(RecordType.LAYER_VISIBLE, index, 8);
};

History.prototype.__revertLayerVisible = function (index, change) {
    //--
    this.replaceIndex = index;
    this.layerPanel.toggleLayerVisible(change.data);
    this.replaceIndex = -1;
};

History.prototype.addLayerMove = function (fromIndex, toIndex) {
    //--
    this.__add(RecordType.LAYER_MOVE, {fromIndex:fromIndex, toIndex:toIndex}, 2 * 8);
};

History.prototype.__revertLayerMove = function (index, change) {
    //--
    this.replaceIndex = index;
    this.layerPanel.moveLayer(change.data.toIndex, change.data.fromIndex, true);
    this.replaceIndex = -1;
};

// A committed change of the paper, from one {surface, texture, bgColor} to another (ui/paper.js): its surface,
// texture or colour, whichever changed. No layer's pixels change, so the strokes around it undo as they are.
History.prototype.addPaper = function (from, to) {
    //--
    this.__add(RecordType.PAPER, {from:from, to:to}, 2 * 3 * 8);
};

History.prototype.__revertPaper = function (index, change) {
    //--
    this.replaceIndex = index;
    this.layerPanel.paper.set(change.data.from);        // records the change back to `to` in its place: the redo
    this.replaceIndex = -1;
};

// record: a TileRecord from the stroke recorder; it owns its layer, so undo/redo do not depend on
// which layer is active
History.prototype.addLayerDraw = function (record) {
    //--
    this.__add(RecordType.LAYER_DRAW, record, recordBytes(record));
};

History.prototype.__revertLayerDraw = function (index, change) {
    //--
    var record = change.data;
    var layer  = record.layer;
    console.assert(this.doc.layers.indexOf(layer) >= 0, 'undo record for a layer that is not in the document');

    //--
    swapTiles(record, this.canvasWidth);
    this.doc.layerChanged(layer, 'pixels');

    //--
    var x0 = this.canvasWidth, y0 = this.canvasHeight, x1 = 0, y1 = 0;
    for (var i = 0; i < record.tiles.length; ++i) {
        var t = record.tiles[i];
        x0 = Math.min(x0, t.x); y0 = Math.min(y0, t.y);
        x1 = Math.max(x1, t.x + t.w); y1 = Math.max(y1, t.y + t.h);
    }
    app.device.present(x0, y0, x1, y1);
};

History.prototype.prev = function () {
    //--
    if (this.index > 0) {
        if (this.index == this.changes.length) {
            app.historyNext.enable(true);
        }
        this.__move(--this.index);
        if (this.index == 0) {
            app.historyPrev.enable(false);
        }
    }
};

History.prototype.next = function () {
    //--
    if (this.index < this.changes.length) {
        if (this.index == 0) {
            app.historyPrev.enable(true);
        }
        this.__move(this.index++);
        if (this.index == this.changes.length) {
            app.historyNext.enable(false);
        }
    }
};

History.prototype.__add = function (type, data, size) {
    //console.log('history:type='+type+', size='+size);
    //--
    // change.size holds the full cost of a record, used identically everywhere
    var cost = 3 * 8 + size;
    var replaceIndex = this.replaceIndex;
    if (replaceIndex == -1) {
        //--
        if (this.index != this.changes.length) {
            //--
            var index       = this.index;
            var changes     = this.changes;
            var storageSize = this.storageSize;

            //--
            for (var i = index, n = changes.length; i < n; ++i) {
                var change = changes[i];
                storageSize -= change.size;
            }

            //--
            this.storageSize = storageSize;
            changes.splice(index, changes.length - index);
        }

        //--
        var change = { type:type, data:data, size:cost };
        this.index = this.changes.push(change);

        //--
        this.storageSize += cost;
        if (this.storageSize >= MAX_BUFFER_SIZE) {
            this.__trim(this.changes.length - 1);   // never the record just added
        }

        //--
        app.historyPrev.enable(true);
   } else {
        //--
        this.storageSize += cost - this.changes[replaceIndex].size;
        this.changes[replaceIndex] = { type:type, data:data, size:cost };
        if (this.storageSize >= MAX_BUFFER_SIZE) {
            this.__trim(Math.min(this.index, replaceIndex));  // only records before the current position
        }
   }
};

// Drops the oldest records (at most maxRemovable of them) until storage fits.
History.prototype.__trim = function (maxRemovable) {
    //--
    var changes = this.changes;
    var storageSize = this.storageSize;
    var removed = 0;
    while (storageSize >= MAX_BUFFER_SIZE && removed < maxRemovable) {
        var change = changes.shift();
        storageSize -= change.size;
        ++removed;
    }
    console.log('*** history storage trimmed from ' + (this.storageSize/1000000) + ' MB to ' + (storageSize/1000000) + ' MB.');
    this.storageSize = storageSize;
    this.index = Math.max(0, this.index - removed);
    if (this.index == 0) {
        app.historyPrev.enable(false);
    }
};

History.prototype.__move = function (index) {
    //--
    app.device.isCanvasDirty = true;
    var change = this.changes[index];
    switch (change.type) {
    case RecordType.LAYER_NEW:
        this.__revertLayerNew(index, change);
        break;
    case RecordType.LAYER_DELETE:
        this.__revertLayerDelete(index, change);
        break;
    case RecordType.LAYER_DRAW:
        this.__revertLayerDraw(index, change);
        break;
    case RecordType.LAYER_VISIBLE:
        this.__revertLayerVisible(index, change);
        break;
    case RecordType.LAYER_OPACITY:
        this.__revertLayerOpacity(index, change);
        break;
    case RecordType.LAYER_BLENDMODE:
        this.__revertLayerBlendMode(index, change);
        break;
    case RecordType.LAYER_MERGE:
        this.__revertLayerMerge(index, change);
        break;
    case RecordType.LAYER_UNMERGE:
        this.__revertLayerUnmerge(index, change);
        break;
    case RecordType.LAYER_MOVE:
       this.__revertLayerMove(index, change);
        break;
    case RecordType.PAPER:
        this.__revertPaper(index, change);
        break;
    }
};

///////////////////////////////////////////////////////////////////////////////

//--
var HistoryPrev = function () {
    //--
};

HistoryPrev.prototype.init = function () {
    //--
    this.enable(false);
};

HistoryPrev.prototype.open = function () {
    //--
    app.history.prev();
    return false;
};

HistoryPrev.prototype.enable = function (enable) {
    //--
    app.toolbar.disable(this.widget, !enable);
};

///////////////////////////////////////////////////////////////////////////////

//--
var HistoryNext = function () {
    //--
};

HistoryNext.prototype.init = function () {
    //--
    this.enable(false);
};

HistoryNext.prototype.open = function () {
    //--
    app.history.next();
    return false;
};

HistoryNext.prototype.enable = function (enable) {
    //--
    app.toolbar.disable(this.widget, !enable);
};

export { History, HistoryPrev, HistoryNext };
