/* Copyright 2012, Blaise Tine. */

import { composite } from './rendering/composite.js';
import { StrokeRecorder, markOccupancy } from './tileUndo.js';
import * as utils from './utils.js';
import { BlendMode } from './rendering/blendOps.js';
import { PaintTool } from './tools/paintTools.js';
import { Globals } from './settings.js';
import { encodeProject, decodeProject } from './projectFile.js';
import { mixPaintF, mixLightF } from './rendering/pigment.js';
import { discMask, tipMask, tipAngle, tipHalves, TIP_DOWN, TIP_COS, TIP_SIN, TIP_SHAPES } from './rendering/brushMask.js';
import { grainTile, grainStagger, grainFill, grainRows } from './rendering/grain.js';
import { reliefTable, lightRect } from './rendering/relief.js';
import { surfaceOf } from './rendering/surface.js';
import { blendWeights } from './rendering/blending.js';
import { defaultValues, findPreset, DEFAULT_PRESET } from './tools/presets.js';

//--
var TouchEvent = utils.TouchEvent;

function coverageMask(pixels, x, y, width) {
    //--
    var width1 = width + 1;
    var index = x + y * width1;
    return (pixels[index+1+width1] << 24) | (pixels[index+width1] << 16) | (pixels[index+1] << 8) | pixels[index];
}

function coverageBlend(mask, xfrac, yfrac) {
    //--
    var r0 = ((mask & 0xff) * xfrac + ((mask >>> 8) & 0xff) * (0x10000 - xfrac) + 0x8000) >> 16;
    var r1 = (((mask >>> 16) & 0xff) * xfrac + ((mask >>> 24) & 0xff) * (0x10000 - xfrac) + 0x8000) >> 16;
    return (r0 * yfrac + r1 * (0x10000 - yfrac) + 0x8000) >> 16;
}

// Moves the brush colour c[i..i+2] (continuous R, G, B codes) towards the 24-bit colour `to` by the
// pickup weight t. The mix runs from the rounded colour, so the pigment memo still hits; the part
// below a code shrinks by (1 - t), which makes a small move exact.
var MIXED = new Float64Array(3);
function pickUp(c, i, to, t, mixF) {
    var r = c[i], g = c[i + 1], b = c[i + 2];
    var r8 = (r + 0.5) | 0, g8 = (g + 0.5) | 0, b8 = (b + 0.5) | 0;
    mixF((b8 << 16) | (g8 << 8) | r8, to, t, MIXED);
    var keep = 1 - t;
    c[i]     = Math.min(255, Math.max(0, MIXED[0] + (r - r8) * keep));
    c[i + 1] = Math.min(255, Math.max(0, MIXED[1] + (g - g8) * keep));
    c[i + 2] = Math.min(255, Math.max(0, MIXED[2] + (b - b8) * keep));
}

// Whether the brush colour c[i..i+2] deposits another colour than the clean brush's (24-bit `clean`).
function soiled(c, i, clean) {
    return ((c[i] + 0.5) | 0) != (clean & 0xff) || ((c[i + 1] + 0.5) | 0) != ((clean >> 8) & 0xff) ||
           ((c[i + 2] + 0.5) | 0) != ((clean >> 16) & 0xff);
}

// The brush footprint grown from sw² to dw² cells (nearest), N values per cell, rows `stride` cells
// apart.
function resizeNearestN(dst, dw, src, sw, stride, N) {
    var a = Math.round((sw << 16) / dw), b = a >> 1;
    for (var y = 0; y < dw; ++y) {
        var row = ((a * y + b) >> 16) * stride;
        for (var x = 0; x < dw; ++x) {
            var d = (x + y * stride) * N, s = (((a * x + b) >> 16) + row) * N;
            for (var i = 0; i < N; ++i) {
                dst[d + i] = src[s + i];
            }
        }
    }
}

// The brush footprint shrunk from sw² to dw² cells, each cell blended with its 8 neighbours weighted
// by the new brush mask `aBuffer` (row length awidth), unrounded.
// N values per cell; the first three are 8-bit codes, a fourth (the knife's amount) is in [0, 1].
function resizeAbufferN(dst, dw, src, sw, stride, aBuffer, awidth, N) {
    var ONE = 0x10000;
    var k = Math.round((sw << 16) / dw), o = k >> 1;
    var s1 = sw - 1, d1 = dw - 1;
    for (var y = 0; y < dw; ++y) {
        var yi = (k * y + o) >> 16;
        var srow0 = Math.max(0, Math.min(yi - 1, s1)) * stride;
        var srow1 = Math.max(0, Math.min(yi, s1)) * stride;
        var srow2 = Math.max(0, Math.min(yi + 1, s1)) * stride;
        var arow0 = Math.max(0, Math.min(y - 1, d1)) * awidth;
        var arow1 = Math.max(0, Math.min(y, d1)) * awidth;
        var arow2 = Math.max(0, Math.min(y + 1, d1)) * awidth;
        for (var x = 0; x < dw; ++x) {
            var ax0 = Math.max(0, Math.min(x - 1, d1)), ax1 = Math.max(0, Math.min(x, d1)), ax2 = Math.max(0, Math.min(x + 1, d1));
            var a00 = aBuffer[ax0 + arow0], a10 = aBuffer[ax1 + arow0], a20 = aBuffer[ax2 + arow0];
            var a01 = aBuffer[ax0 + arow1], a11 = aBuffer[ax1 + arow1], a21 = aBuffer[ax2 + arow1];
            var a02 = aBuffer[ax0 + arow2], a12 = aBuffer[ax1 + arow2], a22 = aBuffer[ax2 + arow2];
            var f = (a11 * 0x1010000 + 257) >>> 16;
            var a = a00 + a10 + a20 + a01 + a21 + a02 + a12 + a22;
            var g = a ? Math.round((ONE - f) / a) : 0;
            var xi = (k * x + o) >> 16;
            var sx0 = Math.max(0, Math.min(xi - 1, s1)), sx1 = Math.max(0, Math.min(xi, s1)), sx2 = Math.max(0, Math.min(xi + 1, s1));
            var d = (x + y * stride) * N;
            for (var i = 0; i < N; ++i) {
                var ct = src[(sx0 + srow0) * N + i] * a00 + src[(sx1 + srow0) * N + i] * a10 + src[(sx2 + srow0) * N + i] * a20 +
                         src[(sx0 + srow1) * N + i] * a01                                     + src[(sx2 + srow1) * N + i] * a21 +
                         src[(sx0 + srow2) * N + i] * a02 + src[(sx1 + srow2) * N + i] * a12 + src[(sx2 + srow2) * N + i] * a22;
                dst[d + i] = Math.min(i < 3 ? 255 : 1, (src[(sx1 + srow1) * N + i] * f + ct * g) / ONE);
            }
        }
    }
}

// The palette knife's pickup per newly covered pixel (see __dab).
var KNIFE_PICKUP = 0.05;

// The palette knife's soft edge: full strength within this fraction of its radius (squared: 0.5 of the
// radius), fading smoothly to nothing at the rim, so it blends in like a soft smudge brush.
var KNIFE_CORE2 = 0.25;

// Straight colour (24-bit) of a premultiplied pixel with alpha a > 0.
function unpremultiply(color, a) {
    //--
    var r = Math.min(255, Math.round((color & 0xff) * 255 / a));
    var g = Math.min(255, Math.round(((color >> 8) & 0xff) * 255 / a));
    var b = Math.min(255, Math.round(((color >> 16) & 0xff) * 255 / a));
    return (b << 16) | (g << 8) | r;
}

// A full 2×2 mask blends to 255 at any fraction; this is that coverage in Q16, as the brush computes it.
var AA_FULL = (255 * 0x1010000 + 257) >>> 16;

// Per row of a dab of the given size: [n0, n1) where the 2×2 coverage mask is non-zero, then [f0, f1)
// where it is full. The dab loops visit only [n0, n1): a zero mask paints nothing.
function coverageSpans(brushBuffer, brushWidth) {
    //--
    var spans = new Int32Array(brushWidth * 4);
    for (var y = 0; y < brushWidth; ++y) {
        var n0 = -1, n1 = -1, f0 = -1, f1 = -1;
        for (var x = 0; x < brushWidth; ++x) {
            var mask = coverageMask(brushBuffer, x, y, brushWidth);
            if (mask != 0) {
                if (n0 < 0) n0 = x;
                else if (n1 >= 0) n1 = -2;                  // a gap: not a single span
                if (mask == -1) {
                    if (f0 < 0) f0 = x;
                    else if (f1 >= 0) f1 = -2;
                } else if (f0 >= 0 && f1 == -1) {
                    f1 = x;
                }
            } else {
                if (n0 >= 0 && n1 == -1) n1 = x;
                if (f0 >= 0 && f1 == -1) f1 = x;
            }
        }
        if (n0 >= 0 && n1 == -1) n1 = brushWidth;
        if (f0 >= 0 && f1 == -1) f1 = brushWidth;
        if (n1 == -2) { n0 = 0; n1 = brushWidth; }        // not convex: visit the whole row
        if (f0 < 0 || f1 == -2) { f0 = 0; f1 = 0; }       // no single full run: no fast path
        if (n0 < 0) { n0 = 0; n1 = 0; }
        spans[y * 4] = n0; spans[y * 4 + 1] = n1; spans[y * 4 + 2] = f0; spans[y * 4 + 3] = f1;
    }
    return spans;
}

// Pencil and eraser keep the highest alpha per pixel within a stroke, so their dabs can be spaced:
// discs of diameter D placed s apart depart from the swept stroke by at most s²/(4D) px, which this
// keeps within 1/8 px.
function dabSpacing(brushSize) {
    //--
    return Math.max(1, Math.floor(Math.sqrt(brushSize / 2)));
}

// Shaped tips' masks (rendering/brushMask.js) with their coverage spans, made when a dab first needs them
// and shared by every painter (they depend on the tip, size and angle only). Per entry, the outline in
// the dab's frame for the soft edge: cosine and sine of the stroke direction, 1 / the squared half
// width and half thickness. Past TIP_CACHE_BYTES the cache starts again.
var TIP_CACHE = new Map();
var TIP_CACHE_BYTES = 24 << 20;
var tipCacheBytes = 0;

function tipEntry(tip, size, k) {
    //--
    var key = (tip * 64 + k) * 65536 + size;
    var entry = TIP_CACHE.get(key);
    if (entry === undefined) {
        var mask = tipMask(tip, size, k), h = tipHalves(tip, size);
        entry = { tip: tip, size: size, angle: k, mask: mask, spans: coverageSpans(mask, size + 1), co: TIP_COS[k], si: TIP_SIN[k],
                  invA2: 1 / (h.a * h.a), invB2: 1 / (h.b * h.b), rect: TIP_SHAPES[tip].rect };
        tipCacheBytes += mask.length + entry.spans.length * 4;
        if (tipCacheBytes > TIP_CACHE_BYTES) {
            TIP_CACHE.clear();
            tipCacheBytes = mask.length + entry.spans.length * 4;
        }
        TIP_CACHE.set(key, entry);
    }
    return entry;
}

// A shaped tip's footprint as the tip turns or changes size: its paint turns and scales with it. Each of
// the w1² cells of dst (N values per cell, rows `stride` cells apart) that the new mask (mask1) uses takes
// the nearest of the w0² cells of src that the old mask (mask0) used, `dk` tip angles back (−32…31, π/64
// each) and scaled about the centre; when the rounding falls outside the old mask it steps towards the
// centre. Cells outside a mask hold paint the tip never laid down (the reload's): read, it would leak in
// as streaks. Cells the new mask does not use are left as they are. src may be dst. Between strokes a
// tip's footprint lies at TIP_DOWN (see __settleTip).
var RESAMPLE_SCRATCH = new Float32Array(0);

function resampleTip(dst, w1, mask1, src, w0, mask0, stride, N, dk) {
    //--
    var rowLength = w0 * N;
    if (RESAMPLE_SCRATCH.length < w0 * rowLength) {
        RESAMPLE_SCRATCH = new Float32Array(w0 * rowLength);
    }
    var old = RESAMPLE_SCRATCH;
    for (var r = 0; r < w0; ++r) {
        old.set(src.subarray(r * stride * N, r * stride * N + rowLength), r * rowLength);
    }
    var k = (w0 - 1) / (w1 - 1 || 1);
    var c = TIP_COS[dk < 0 ? -dk : dk] * k, s = ((dk < 0) ? -TIP_SIN[-dk] : TIP_SIN[dk]) * k;
    var mid1 = (w1 - 1) / 2, mid0 = (w0 - 1) / 2, last = w0 - 1;
    for (var y = 0; y < w1; ++y) {
        var Y = y - mid1;
        for (var x = 0; x < w1; ++x) {
            if (coverageMask(mask1, x, y, w1) == 0) {
                continue;
            }
            var X = x - mid1;
            var fx = X * c + Y * s, fy = Y * c - X * s;
            var sx = Math.max(0, Math.min(last, Math.round(fx + mid0)));
            var sy = Math.max(0, Math.min(last, Math.round(fy + mid0)));
            for (var j = 0; j < 8 && coverageMask(mask0, sx, sy, w0) == 0; ++j) {
                var r1 = Math.max(Math.abs(fx), Math.abs(fy));
                if (r1 <= 1) {
                    sx = Math.round(mid0);
                    sy = sx;
                    break;
                }
                fx -= fx / r1;
                fy -= fy / r1;
                sx = Math.max(0, Math.min(last, Math.round(fx + mid0)));
                sy = Math.max(0, Math.min(last, Math.round(fy + mid0)));
            }
            var d = (x + y * stride) * N, o = sx * N + sy * rowLength;
            for (var i = 0; i < N; ++i) {
                dst[d + i] = old[o + i];
            }
        }
    }
}

// A shaped tip turns with the stroke. Its axis starts as the direction from the stroke's first sample to
// the first one at least TIP_START px (or an eighth of its size) away: nothing is drawn before, so the
// first dab already lies along the stroke. Then each segment pulls the axis towards its own by its length
// over TIP_SMOOTH px (or a quarter of the size), so the tip follows curves without the pointer's jitter.
var TIP_START = 2;
var TIP_SMOOTH = 6;

// One painter's brush and stroke state. The device draws with one painter's state at a time: these
// fields are swapped in as a block (see withContext), so the rasterizers read them as plain fields.
// The local painter's state lives in the device; another painter's (collaborative painting) in a
// context made by createStrokeContext.
var CONTEXT_FIELDS = ['paintTool', '__draw', 'brushColor', 'pencilColor', 'texture', 'mixing', '__mix', 'blending', 'blendWeights', 'knifePickup', 'dabSpacing',
                      'maxBrushSize', 'brushBuffers', 'brushSpans', 'cbrushBuffer', 'cbrushBufferP', 'knifeBuffer',
                      'knifeBufferP', 'cbrushSize', 'knifeSize', 'last_x', 'last_y', 'last_frac', 'last_brushSize',
                      'resetBrushColor', 'strokePicked', 'pickup', 'prevCoords', 'prevBrushSize', 'prevOpacity', 'dabCarry',
                      'dabDirection', 'isStrokeStart', 'recorder', 'stencilBuffer', 'stagingBuffer', 'aaBuffer',
                      'strokePen', 'penPressure'];

// Stroke events, as a stroke sink receives them and replayStroke takes them (flat numbers):
//   SAMPLE x y size opacity depth   a pointer sample in canvas Q16, dab size in px, opacity and depth (how far
//                             into the paper's tooth the brush reaches, see calcDepth) in Q15; the first of a
//                             stroke places the brush, later ones draw a segment to it
//   CLEAN size                the brush was cleaned (to the brush colour) for a dab of this size
//   STATE tool color mixing blending pencilColor grain edge tip   the painter changed tool, colour, mixing,
//                             blending, pencil, grain, edge or tip during the stroke (mixing: 0 paint, 1 light;
//                             colours in the device's internal byte order; grain and edge in percent, the
//                             tool's; tip a rendering/brushMask.js Tip)
var StrokeEvent = Object.freeze({ SAMPLE: 0, CLEAN: 1, STATE: 2 });

var Device = function () {
    //--
    this.colorPicker = null;
    this.handTool = null;
    this.eyeDropper = null;
    this.history = null;
    this.recorder = new StrokeRecorder();
    this.layerPanel = null;
    /** @type {import('./document.js').PaintDocument | null} */
    this.doc = null;

    //--
    this.context = null;
    this.canvas = null;
    this.displayBuffer = null;
    this.displayImage = null;
    this.backBuffer = null;
    this.backBufferValid = false;   // composite of the visible layers below the active one
    this.stencilBuffer = null;
    this.stagingBuffer = null;
    this.aaBuffer = null;
    this.brushBuffers = null;
    this.cbrushBuffer = null;
    this.cbrushBufferP = null;
    this.cbrushSize = 0;        // the size the brush footprint state was last laid out for
    this.knifeBuffer = null;    // the palette knife's footprint: R, G, B codes and an amount of paint in [0, 1]
    this.knifeBufferP = null;
    this.knifeSize = 0;
    this.knifePickup = KNIFE_PICKUP;
    this.pickup = null;     // brush pickup state at beginStroke, restored by cancelStroke
    this.strokePicked = false;  // the brush stroke has picked up paint that changes the brush's colour
    this.sampleQueue = [];  // pointer samples waiting for the next animation frame
    this.frameRequest = 0;
    this.frameTiles = [];   // 32×32 tiles drawn since the last flush, as tile indices
    this.frameMarks = null;
    this.gestureTouch = false;
    this.gestureTime = 0;
    this.gestureEnded = false;

    //--
    this.paintTool = 0;
    this.brushWidth = 0;
    this.pencilWidth = 0;
    this.eraserWidth = 0;
    this.knifeWidth = 0;
    this.toolSizes = [];    // CSS px per paint tool, as given to setBrushSize
    this.toolOpacity = [];  // percent per paint tool (`opacity` is the current tool's)
    this.toolPressureSize = []; // percent of the stated size full pen pressure adds, per paint tool (100 if unset)
    this.toolTexture = [];      // the brush's and the pencil's grain, soft edge (percent) and tip: {grain, edge, tip}, per paint tool
    this.brushColor = 0x0;
    this.pencilColor = 0x0; // the pencil's graphite, apart from the brush colour (internal byte order)
    this.texture = null;    // the current tool's {grain, edge, tip} when any is not 0, else null
    this.autoClean = false; // the brush is cleaned as each of its strokes ends (its preset's)
    this.maxBrushSize = utils.ceilE(Globals.MAX_BRUSH_SIZE * window.devicePixelRatio);
    this.blending = Globals.DEFAULT_BLENDING;   // percent (rendering/blending.js)
    this.blendWeights = blendWeights(this.blending, this.maxBrushSize);     // its pickup weight per dab size
    //--
    this.isStrokeStart = false;
    this.eyeDropperTimeoutID = null;
    // the last sample (Q16) and its depth (Q15, see calcDepth); a shaped tip's steering from the samples (see
    // __steerTip): its axis (a doubled angle), its angle (-1: not known yet) and the last dab's mask entry; the
    // last textured brush dab's grain (see __dabTextured). Not device fields of their own: a few more of those make
    // V8 compile the dab loops measurably slower (bench/stroke.mjs).
    this.prevCoords = {x: 0, y: 0, depth: 0x8000, tip: { ax: 0, ay: 0, angle: -1, last: null }, grain: newDabGrain()};
    this.prevOpacity = 0;
    this.prevBrushSize = 0;
    this.last_x = 0;            // top-left of the last brush dab, in canvas px (may be negative)
    this.last_y = 0;
    this.last_frac = 0;
    this.last_brushSize = 0;
    this.isCanvasDirty = false;
    this.projectCreated = 0;            // ms since epoch, kept across saves of an opened painting
    this.viewIsFit = false;             // the view is the automatic fit (it follows window resizes)
    this.__fitting = false;
    this.fitRotation = 0;               // the automatic fit's rotation: quarter turns, see refit
    this.rotateWithDevice = true;       // a device rotation turns the painting with it (Settings)
    this.screenAngle = screenAngle();   // the screen orientation at the last refit
    this.windowSize = {w: 0, h: 0};     // the window at the last fit or refit
    this.stage = null;                  // the frame behind the canvas, see init
    this.viewInfo = null;               // the zoom readout and fit button
    this.gestureStart = {x: 0, y: 0};
    this.pinchProbe = null;             // a late second finger, watched for a pinch, see __onRebaseline
    this.isCanvasRotated = false;
    this.resetBrushColor = false;

    //--
    this.__draw = null;
    this.__onTouch = null;


    //--
    this.screenToCanvas = null;
    this.cvTransform = null;
    this.positionChanged = true;

    //--
    this.pressureOpacity = true;
    this.pressureSize = true;
    this.mixing = 'paint';      // how the brush picks up colour: 'paint' (pigment) or 'light'
    this.__mix = mixPaintF;
    this.penCurve = 1;          // pen pressure p adds p^penCurve of the headroom above the stated size and opacity
    this.strokePen = false;     // the current stroke comes from a pen
    this.penPressure = 0;       // the pen's last non-zero pressure
    this.dabSpacing = true;     // space pencil and eraser dabs (tests turn it off to compare with 1 px steps)
    this.dabCarry = 0;          // px travelled since the last spaced dab
    this.dabDirection = null;   // unit direction of the last spaced segment
    this.brushSpans = null;

    //--
    // Collaborative painting. Two fields only: a few more own properties on the device make V8 compile
    // the knife's dab loop measurably slower (bench/stroke.mjs, 128 px knife after the other tools).
    this.writeHook = null;      // (layer, x0, y0, x1, y1): called before a stroke segment may write that rect
    var local = {};             // the local painter's fields while another painter's are swapped in
    this.painters = { local: local, current: local, sink: null, sinking: false };
};

Device.prototype.init = function () {
    //--
    var that = this;

    //--
    this.colorPicker = app.colorPicker;
    this.handTool    = app.handTool;
    this.eyeDropper  = app.eyeDropper;
    this.history     = app.history;
    this.layerPanel  = app.layerPanel;
    this.attachDocument(app.document);

    //--
    this.canvas  = document.getElementById('canvas');
    this.context = this.canvas.getContext('2d');
    this.context.globalCompositeOperation = 'copy';

    //--
    // the stage fills the frame behind the canvas: pinches, pans and strokes may start beside it
    this.stage = document.getElementById('stage');
    var onTouch = function (event) {that.__onTouch(event);};
    app.touch.attach(this.canvas, TouchEvent.ALL | TouchEvent.MULTI | TouchEvent.CAPTURE, onTouch);
    app.touch.attach(this.stage, TouchEvent.ALL | TouchEvent.MULTI | TouchEvent.CAPTURE, onTouch);
    this.viewInfo = document.getElementById('view-info');
    this.viewInfo.addEventListener('click', function () {that.fitView();}, false);

    //--
    var viewport = document.getElementById('viewport');
    viewport.addEventListener('wheel', function (event) {that.__onWheel(event);}, {passive: false});
    viewport.addEventListener('gesturestart', function (event) {that.__onGesture(event);}, false);
    viewport.addEventListener('gesturechange', function (event) {that.__onGesture(event);}, false);

    //--
    this.setInputCallback(null);

    //--
    this.initPaintTools();
};

// Canvas size, background, layers and the active layer are read from the document; `opacity` is the
// current paint tool's (percent).
Object.defineProperties(Device.prototype, {
    opacity: {
        get: function () { return this.getBrushOpacity(); },
        set: function (v) { this.toolOpacity[this.paintTool] = v; },
    },
    canvasWidth:      { get: function () { return this.doc.width; } },
    canvasHeight:     { get: function () { return this.doc.height; } },
    bgColor:          { get: function () { return this.doc.bgColor; } },
    layers:           { get: function () { return this.doc.layers; } },
    activeLayerIndex: { get: function () { return this.doc.activeIndex; } },
    // a stroke paints the layer it began on (another painter's stroke paints theirs)
    colorBuffer:      { get: function () { var l = this.recorder.layer || this.doc.activeLayer; return l ? l.colorBuffer : null; } },
    isLayerWriteEnabled: { get: function () { var l = this.doc.activeLayer; return !!l && l.visible && !l.locked; } },
    // receives the local painter's strokes as events (collaborative painting)
    strokeSink:       { get: function () { return this.painters.sink; }, set: function (v) { this.painters.sink = v; } },
    localContext:     { get: function () { return this.painters.local; } },
});

Device.prototype.attachDocument = function (doc) {
    //--
    var that = this;
    this.doc = doc;
    function invalidate() { that.backBufferValid = false; }
    doc.on('layers', invalidate);
    doc.on('active', invalidate);
    doc.on('layer', function (e) {
        if (e.what !== 'locked' && doc.layers.indexOf(e.layer) < doc.activeIndex) {
            invalidate();
        }
    });
    // any change to the layer stack or the paper is unsaved work (strokes and undo/redo mark it themselves)
    function dirty() { that.isCanvasDirty = true; }
    doc.on('layers', dirty);
    doc.on('layer', dirty);
    doc.on('paper', dirty);
    // the paper's colour is under the back buffer, and its surface's tooth is in the paint brushes' grain
    function retool() {
        if (that.painters.current === that.painters.local) {
            that.__useTool(that.paintTool, that.toolTexture[that.paintTool]);
        }
    }
    doc.on('reset', retool);
    doc.on('paper', function (e) {
        if (e.what === 'color') {
            invalidate();
        } else if (e.what === 'surface') {
            retool();
        }
    });
};

Device.prototype.initPaintTools = function () {         
    //--
    this.brushBuffers = new Array(this.maxBrushSize);
    this.brushSpans = new Array(this.maxBrushSize + 1);     // by size; [0] stays undefined
    for (var i = 0, n = this.maxBrushSize; i < n; ++i) {
        this.brushBuffers[i] = this.createBrushBuffer(i+1);
        this.brushSpans[i+1] = coverageSpans(this.brushBuffers[i], i+2);
    }

    //--
    // the brush footprint's colours: R, G, B per cell as continuous 8-bit codes, so that small
    // pickups add up instead of rounding away (only the deposit is rounded)
    var cells = (this.maxBrushSize+1) * (this.maxBrushSize+1);
    this.cbrushBuffer = new Float32Array(cells * 3);
    this.cbrushBufferP= new Float32Array(cells * 3);
    this.knifeBuffer  = new Float32Array(cells * 4);
    this.knifeBufferP = new Float32Array(cells * 4);
    this.pickup = {
        cbrushBuffer:  new Float32Array(cells * 3),
        cbrushBufferP: new Float32Array(cells * 3),
        knifeBuffer:   new Float32Array(cells * 4),
        knifeBufferP:  new Float32Array(cells * 4),
        cbrushSize: 0, knifeSize: 0,
        last_x: 0, last_y: 0, last_frac: 0, last_brushSize: 0, resetBrushColor: false
    };

    //--
    this.setBrushColor(Globals.DEFAULT_BRUSH_COLOR);
    this.resetTools();
};

// The tools' sizes and opacity as Paletta starts: the brush and the pencil as their default presets
// (tools/presets.js, which the app's Presets keeps up to date from then on).
Device.prototype.resetTools = function () {
    //--
    [PaintTool.BRUSH, PaintTool.PENCIL].forEach(function (tool) {
        var v = defaultValues(tool);
        this.setBrushSize(tool, v.size);
        this.setBrushOpacity(v.opacity, tool);
        this.setPressureSize(tool, v.pressureSize);
        this.setGrain(tool, v.grain);
        this.setEdge(tool, v.edge);
        this.setTip(tool, findPreset(tool, DEFAULT_PRESET[tool]).tip || 0);
    }, this);
    this.setBlending(defaultValues(PaintTool.BRUSH).blending);
    this.setPencilColor(findPreset(PaintTool.PENCIL, DEFAULT_PRESET[PaintTool.PENCIL]).grey);
    this.setBrushSize(PaintTool.ERASER, Globals.DEFAULT_ERASER_SIZE);
    this.setBrushSize(PaintTool.KNIFE, Globals.DEFAULT_KNIFE_SIZE);
    this.setBrushOpacity(100, PaintTool.ERASER);
    this.setBrushOpacity(Globals.DEFAULT_KNIFE_OPACITY, PaintTool.KNIFE);    // a soft blend; pen pressure pulls harder
};

// The brush disc's coverage, (paintSize + 2)² bytes: computed, not drawn, so that every browser
// gets the same bytes.
Device.prototype.createBrushBuffer = function (paintSize) {
    //--
    return discMask(paintSize);
};

Device.prototype.newProject = function (canvasWidth, canvasHeight, bgColor, paper) {
    //--
    this.reset(canvasWidth, canvasHeight, bgColor, paper);
    this.projectCreated = 0;
    this.layerPanel.addLayer(false);
    this.present(0, 0, canvasWidth, canvasHeight);
    this.isCanvasDirty = false;
};

// Loads a stored painting into the canvas. Rejects with a user-readable error.
Device.prototype.openProject = async function (projectID) {
    //--
    var blob = await app.storage.load(projectID);
    if (!blob) {
        throw new Error('This painting is no longer stored.');
    }
    await this.loadStorageData(blob);
};

// A blank document of that size, on `paper` ({surface, texture}, rendering/surface.js) of colour bgColor.
Device.prototype.reset = function (canvasWidth, canvasHeight, bgColor, paper) {
    //--
    // the blend kernels composite onto an opaque back buffer (destination alpha = 255)
    console.assert((bgColor >>> 24) === 0xff, 'Device.reset: the background must be opaque');
    this.canvas.width  = canvasWidth;
    this.canvas.height = canvasHeight;

    //--
    var bufferSize     = canvasWidth * canvasHeight;
    this.backBuffer    = new Uint32Array(bufferSize);
    this.stencilBuffer = new Uint32Array(((canvasWidth + 31) >> 5) * canvasHeight);
    this.stagingBuffer = new Uint32Array(bufferSize);
    this.aaBuffer      = new Uint16Array(bufferSize);
    this.recorder.bind(canvasWidth, canvasHeight, this.stencilBuffer, this.stagingBuffer);
    this.frameMarks = new Uint8Array(((canvasWidth + 31) >> 5) * ((canvasHeight + 31) >> 5));
    this.frameTiles = [];
    this.displayImage  = this.context.createImageData(canvasWidth, canvasHeight);
    this.displayBuffer = new Uint32Array(this.displayImage.data.buffer);
    this.backBufferValid = false;

    //--
    this.doc.reset(canvasWidth, canvasHeight, bgColor, paper);
    this.__lighting(true);                      // sized by the document's new canvas

    //--
    this.fitRotation = 0;                       // a painting opens upright, whichever way the screen is
    this.screenAngle = screenAngle();
    this.__applyFit();
};

// The whole canvas, centred in the window. A canvas within two device pixels of the window's size in
// device pixels (the default for a new painting) is shown 1:1 with them, and the canvas corner always
// lands on a device pixel, so strokes stay sharp at any devicePixelRatio.
Device.prototype.__applyFit = function () {
    //--
    var w = this.canvasWidth, h = this.canvasHeight;
    var W = window.innerWidth, H = window.innerHeight, dpr = window.devicePixelRatio || 1;
    var s = this.__fitScale();
    var turned = this.__quarterTurned();
    var bw = (turned ? h : w) * s, bh = (turned ? w : h) * s;         // the box it covers on screen
    // the transform scales and rotates about the canvas centre; the box corner is on a device pixel
    var left = Math.round((W - bw) / 2 * dpr) / dpr;
    var top  = Math.round((H - bh) / 2 * dpr) / dpr;
    this.__fitting = true;
    this.updateTransform({ tx: left + (bw - w) / 2, ty: top + (bh - h) / 2, s: s, r: this.fitRotation });
    this.__fitting = false;
    this.windowSize = {w: W, h: H};
};

// The fit is turned a quarter (or three quarters): the canvas's width runs up the screen.
Device.prototype.__quarterTurned = function () {
    //--
    return Math.round(this.fitRotation / (Math.PI / 2)) % 2 != 0;
};

Device.prototype.__fitScale = function () {
    //--
    var turned = this.__quarterTurned(), dpr = window.devicePixelRatio || 1;
    var w = turned ? this.canvasHeight : this.canvasWidth, h = turned ? this.canvasWidth : this.canvasHeight;
    var s = Math.min(window.innerWidth / w, window.innerHeight / h);
    return (Math.abs(s * dpr - 1) * Math.max(w, h) <= 2) ? 1 / dpr : s;
};

// Back to the automatic fit (the fit button, Ctrl/Cmd+0, a double tap of the hand tool or of two fingers).
Device.prototype.fitView = function () {
    //--
    if (this.canvasWidth) {
        this.__applyFit();
    }
};

// Zoom limits: from half the fit (or 1/8 when the fit is larger) to 4x or 8 device pixels a canvas
// pixel, so the fit is always reachable and zooming out from it never jumps.
Device.prototype.scaleLimits = function () {
    //--
    var dpr = window.devicePixelRatio || 1;
    return { min: Math.min(this.__fitScale(), 0.25) * 0.5, max: Math.max(4, 8 / dpr) };
};

// A view the user moved: at least VIEW_MARGIN px of the canvas's bounding box stays in the window, so
// a painting can never be lost off-screen.
var VIEW_MARGIN = 64;

Device.prototype.setView = function (cvTransform) {
    //--
    var w = this.canvasWidth, h = this.canvasHeight, s = cvTransform.s;
    var cos = Math.abs(Math.cos(cvTransform.r)), sin = Math.abs(Math.sin(cvTransform.r));
    var hx = s * (cos * w + sin * h) / 2, hy = s * (sin * w + cos * h) / 2;
    var mx = Math.min(VIEW_MARGIN, 2 * hx), my = Math.min(VIEW_MARGIN, 2 * hy);
    var c0x = this.canvas.offsetLeft + w / 2, c0y = this.canvas.offsetTop + h / 2;
    var cx = Math.min(Math.max(c0x + cvTransform.tx, mx - hx), window.innerWidth - mx + hx);
    var cy = Math.min(Math.max(c0y + cvTransform.ty, my - hy), window.innerHeight - my + hy);
    cvTransform.tx = cx - c0x;
    cvTransform.ty = cy - c0y;
    this.updateTransform(cvTransform);
};

// After a window resize or rotation: the automatic fit follows the window; a view the user zoomed
// or moved keeps its scale and rotation, with the canvas centre pulled back into the window.
//
// When the screen turns (a phone rotated to landscape) and rotateWithDevice is on, the painting turns
// the other way, so it stays put on the device, as large as before: the fit gains a quarter turn, and
// a user's view is turned about the window centre.
Device.prototype.refit = function () {
    //--
    var angle = screenAngle();
    var turn = ((angle - this.screenAngle) % 360 + 540) % 360 - 180;       // -90, 90 or 180 degrees
    this.screenAngle = angle;                   // a turn without a painting open changes nothing
    if (!this.cvTransform || !this.canvasWidth) {
        return;
    }
    var a = (this.rotateWithDevice && turn) ? -turn * Math.PI / 180 : 0;
    var t = this.cvTransform;
    var W = window.innerWidth, H = window.innerHeight;
    if (this.viewIsFit) {
        this.fitRotation = normalizeQuarter(this.fitRotation + a);
        this.__applyFit();
        return;
    }
    var c0x = this.canvas.offsetLeft + this.canvasWidth / 2, c0y = this.canvas.offsetTop + this.canvasHeight / 2;
    var cx = c0x + t.tx, cy = c0y + t.ty;
    if (a) {
        var dx = cx - this.windowSize.w / 2, dy = cy - this.windowSize.h / 2, cos = Math.cos(a), sin = Math.sin(a);
        cx = W / 2 + dx * cos - dy * sin;
        cy = H / 2 + dx * sin + dy * cos;
    }
    cx = Math.min(Math.max(cx, 0), W);
    cy = Math.min(Math.max(cy, 0), H);
    this.windowSize = {w: W, h: H};
    this.updateTransform({tx: cx - c0x, ty: cy - c0y, s: t.s, r: t.r + a});
};

// The screen's orientation in degrees (0, 90, 180, 270), from the Screen Orientation API or iOS's
// window.orientation; 0 where neither exists.
function screenAngle() {
    //--
    var o = (typeof screen !== 'undefined') && screen.orientation;
    var angle = (o && typeof o.angle === 'number') ? o.angle
              : (typeof window !== 'undefined' && typeof window.orientation === 'number') ? window.orientation : 0;
    return ((angle % 360) + 360) % 360;
}

function normalizeQuarter(r) {
    //--
    var q = ((Math.round(r / (Math.PI / 2)) % 4) + 4) % 4;
    return (q > 2 ? q - 4 : q) * (Math.PI / 2);        // 0, ±90° or 180°
}

// Decodes a painting file and makes it the open document.
Device.prototype.loadStorageData = async function (data) {
    //--
    this.loadProjectData(await decodeProject(data));
};

// The document from a decoded project ({meta, layers}, projectFile.js decodeProject), its pixel buffers taken.
Device.prototype.loadProjectData = function (project) {
    //--
    var meta = project.meta;
    this.reset(meta.width, meta.height, meta.bgColor, meta.paper);
    this.projectCreated = meta.created;
    for (var i = 0; i < project.layers.length; ++i) {
        var layer = project.layers[i];
        this.layerPanel.newLayer(layer.opacity, layer.blendMode, layer.visible, layer.locked, layer.pixels, false, layer.id);
    }
    this.present(0, 0, meta.width, meta.height);
    this.isCanvasDirty = false;
};

// Encodes the open document as a painting file. Returns a Promise<Blob>. The layers are copied now:
// the encoding takes a while, and painting may go on meanwhile; the file is this moment's document.
Device.prototype.createStorageData = function (name) {
    //--
    var url = utils.generateThumbNail(this.getPicture(Globals.GALLERY_THUMBNAIL_SIZE), Globals.GALLERY_THUMBNAIL_SIZE, 'image/png');
    var layers = this.layers.map(function (l) {
        return { ID: l.ID, opacity: l.opacity, blendMode: l.blendMode, visible: l.visible, locked: l.locked,
                 colorBuffer: l.colorBuffer.slice() };
    });
    return encodeProject({
        name:    name,
        width:   this.canvasWidth,
        height:  this.canvasHeight,
        bgColor: this.bgColor,
        paper:   this.doc.paper,
        created: this.projectCreated,
        layers:  layers
    }, utils.dataURItoBlob(url), { owned: true });
};

Device.prototype.setInputCallback = function (callback) {
    //--
    var that = this;
    //--
    if  (callback) {
        this.__onTouch = callback;
    } else {
        this.__onTouch = function (event) { that.onTouch(event); }
    }
};

// The canvas, to read what it shows (export, thumbnail, video): its lighting finished first.
// The canvas as the screen shows it, its lighting finished: what a video of the player records.
Device.prototype.getCanvas = function () {
    this.settleDisplay();
    return this.canvas;
};

// The painting as a picture of at most `size` px a side (the whole canvas when left out), for an image or a
// thumbnail: the paper's relief as strong as the display shows it at that scale (see __reliefTexture), whatever
// the screen's zoom. The display's canvas when it shows that; else a canvas of its own.
Device.prototype.getPicture = function (size) {
    //--
    var W = this.canvasWidth, H = this.canvasHeight, s = LIGHTING.get(this);
    var texture = this.__reliefTexture(size ? Math.min(1, size / Math.max(W, H)) : 1);
    if (!s || !s.on || texture === s.applied) {
        return this.getCanvas();
    }
    if (!this.backBufferValid) {
        this.updateBackBuffer();
        this.__recompositePending();
    }
    var canvas = document.createElement('canvas');
    canvas.width = W;
    canvas.height = H;
    var context = canvas.getContext('2d'), image = context.createImageData(W, H), px = new Uint32Array(image.data.buffer);
    composite(this.layers, this.activeLayerIndex, this.layers.length, px, this.backBuffer, W, 0, 0, W, H);
    var table = texture ? reliefTable(this.doc.paper.surface, texture, this.doc.bgColor) : null;
    if (table !== null) {
        lightRect(px, W, 0, 0, W, H, table, surfaceOf(this.doc.paper.surface).stagger);
    }
    context.putImageData(image, 0, 0);
    return canvas;
};

Device.prototype.getContext = function () {
    return this.context;
};

// The colour (0xRRGGBB) of the paint at canvas pixel (x, y): the composite without the paper's relief, which
// lights the display only. Outside the canvas, black.
Device.prototype.getPixelColor = function (x, y) {
    //--
    x = Math.floor(x); y = Math.floor(y);
    if (!(x >= 0 && y >= 0 && x < this.canvasWidth && y < this.canvasHeight)) {
        return 0;
    }
    if (!this.backBufferValid) {
        this.updateBackBuffer();
    }
    this.__lightPending(x, y, x + 1, y + 1);
    composite(this.layers, this.activeLayerIndex, this.layers.length, this.displayBuffer, this.backBuffer,
              this.canvasWidth, x, y, x + 1, y + 1);
    var p = this.displayBuffer[x + y * this.canvasWidth];
    this.__light(x, y, x + 1, y + 1);                  // the display pixel as it was
    return ((p & 0xff) << 16) | (p & 0xff00) | ((p >>> 16) & 0xff);
};

Device.prototype.getPaintTool = function () {
    return this.paintTool;
};

Device.prototype.setPaintTool = function (paintTool) {
    //--
    switch (paintTool) {
    case PaintTool.BRUSH:
    case PaintTool.PENCIL:
    case PaintTool.ERASER:
    case PaintTool.KNIFE:
        this.__useTool(paintTool, this.toolTexture[paintTool]);
        break;
    }
    this.paintTool = paintTool;
    this.__sinkState();
};

// The rasterizer for `tool` with `texture` ({grain, edge, tip}): a brush or pencil with grain, a soft edge
// or a shaped tip has its own (__drawBrushTextured, __drawGraphite), so that the plain ones stay exactly
// as they were. The eraser and the knife have none of them.
//
// The grain is the painting's surface's (rendering/surface.js), and the brush catches at least its tooth:
// this.texture is {grain, edge, tip} as the tool has them (what StrokeEvent.STATE carries), with the
// surface and its tooth, document state that every painter's strokes take from the same document.
Device.prototype.__useTool = function (tool, texture) {
    //--
    var surface = this.doc.paper.surface;
    var tooth = (tool == PaintTool.BRUSH) ? surfaceOf(surface).tooth : 0;
    var grain = texture ? texture.grain : 0, edge = texture ? texture.edge : 0, tip = texture ? texture.tip : 0;
    var t = ((tool == PaintTool.BRUSH || tool == PaintTool.PENCIL) && (grain || edge || tip || tooth)) ?
            { grain: grain, edge: edge, tip: tip, tooth: tooth, surface: surface } : null;
    this.texture = t;
    this.prevCoords.grain = newDabGrain();              // the next dab's interior cannot lean on one of another tool
    this.__draw = (tool == PaintTool.PENCIL) ? (t ? this.__drawGraphite : this.__drawPencil) :
                  (tool == PaintTool.ERASER) ? this.__erase :
                  (tool == PaintTool.KNIFE) ? this.__drawKnife :
                  (t ? this.__drawBrushTextured : this.__drawBrush);
};

// How much of the paper's tooth `paintTool` catches (rendering/grain.js) and how soft its edge is,
// in percent (0: none, the plain dab).
Device.prototype.getGrain = function (paintTool) {
    //--
    var t = this.toolTexture[paintTool];
    return t ? t.grain : 0;
};

Device.prototype.getEdge = function (paintTool) {
    //--
    var t = this.toolTexture[paintTool];
    return t ? t.edge : 0;
};

// `paintTool`'s tip (rendering/brushMask.js Tip): its preset's shape, round (0) by default.
Device.prototype.getTip = function (paintTool) {
    //--
    var t = this.toolTexture[paintTool];
    return t ? t.tip : 0;
};

Device.prototype.setTip = function (paintTool, tip) {
    //--
    this.__setTexture(paintTool, this.getGrain(paintTool), this.getEdge(paintTool), tip);
};

Device.prototype.setGrain = function (paintTool, percent) {
    //--
    this.__setTexture(paintTool, percent, this.getEdge(paintTool), this.getTip(paintTool));
    if (app.presets) {
        app.presets.edited(paintTool, 'grain', percent);
    }
};

Device.prototype.setEdge = function (paintTool, percent) {
    //--
    this.__setTexture(paintTool, this.getGrain(paintTool), percent, this.getTip(paintTool));
    if (app.presets) {
        app.presets.edited(paintTool, 'edge', percent);
    }
};

Device.prototype.__setTexture = function (paintTool, grain, edge, tip) {
    //--
    this.toolTexture[paintTool] = { grain: grain, edge: edge, tip: tip };
    if (paintTool == this.paintTool) {
        this.__useTool(paintTool, this.toolTexture[paintTool]);
        this.__sinkState();
    }
};

Device.prototype.getBrushColor = function (color) {
    // convert from RGBA to BGRA
    return utils.rgba2bgra(this.brushColor);
};

Device.prototype.setBrushColor = function (color) {
    //--

    // Convert from BRGA to RGBA
    this.brushColor = utils.rgba2bgra(color);
    this.resetBrushColor = true;
    this.__sinkState();
    if (app.preferences) {
        app.preferences.save('brush.color', color);
    }
};

Device.prototype.getPencilColor = function () {
    //--
    return utils.rgba2bgra(this.pencilColor);
};

// The pencil's graphite grey (its preset's), 0xRRGGBB: the pencil draws in it whatever the brush colour.
Device.prototype.setPencilColor = function (color) {
    //--
    this.pencilColor = utils.rgba2bgra(color);
    this.__sinkState();
};

Device.prototype.setMixing = function (mode) {
    //--
    this.mixing = (mode == 'light') ? 'light' : 'paint';
    this.__mix = (this.mixing == 'light') ? mixLightF : mixPaintF;
    this.__sinkState();
};

// How quickly the brush takes on the colours it crosses, for its size: 0 to 100 (rendering/blending.js).
Device.prototype.setBlending = function (percent) {
    //--
    percent = Math.max(0, Math.min(percent, 100));
    this.__useBlending(percent);
    this.__sinkState();
    if (app.presets) {
        app.presets.edited(PaintTool.BRUSH, 'blending', percent);
    }
};

Device.prototype.__useBlending = function (percent) {
    //--
    if (percent !== this.blending) {
        this.blending = percent;
        this.blendWeights = blendWeights(percent, this.maxBrushSize);
    }
};

// Whether the brush is cleaned as each of its strokes ends: it picks up paint along a stroke, and the next
// one starts from the brush colour.
Device.prototype.setAutoClean = function (on) {
    //--
    this.autoClean = !!on;
    if (app.presets) {
        app.presets.edited(PaintTool.BRUSH, 'autoClean', this.autoClean);
    }
};

// How much full pen pressure widens `paintTool`'s line: percent of its stated size (100: twice as wide).
Device.prototype.getPressureSize = function (paintTool) {
    //--
    var v = this.toolPressureSize[paintTool];
    return (v === undefined) ? 100 : v;
};

Device.prototype.setPressureSize = function (paintTool, percent) {
    //--
    this.toolPressureSize[paintTool] = percent;
    if (app.presets) {
        app.presets.edited(paintTool, 'pressureSize', percent);
    }
};

// Each painting tool keeps its own opacity, like its size; a tool defaults to the current one.
Device.prototype.getBrushOpacity = function (paintTool) {
    //--
    var v = this.toolOpacity[(paintTool === undefined) ? this.paintTool : paintTool];
    return (v === undefined) ? 100 : v;
};

Device.prototype.setBrushOpacity = function (opacity, paintTool) {
    //--
    var tool = (paintTool === undefined) ? this.paintTool : paintTool;
    //--
    this.toolOpacity[tool] = opacity;
    if (app.preferences) {
        app.preferences.save('tool.opacity', Array.from(this.toolOpacity, function (v) { return v === undefined ? null : v; }));
    }
    if (app.presets) {
        app.presets.edited(tool, 'opacity', opacity);
    }
};

// The on-screen diameter (CSS px) of a dab of `size`: the canvas px it covers, at the view's scale.
Device.prototype.dabScreenDiameter = function (size) {
    //--
    var dpr = window.devicePixelRatio || 1;
    var s = this.cvTransform ? this.cvTransform.s : 1 / dpr;
    return Math.min(Math.ceil(size * dpr), this.maxBrushSize) * s;
};

Device.prototype.getBrushSize = function (paintTool) {
    //--
    return this.toolSizes[paintTool];
};

Device.prototype.setBrushSize = function (paintTool, size) {
    //--
    // the brush buffers were made for the DPR at start; a later zoom must not index past them
    var scaled_size = Math.min(Math.ceil(size * window.devicePixelRatio), this.maxBrushSize);
    this.toolSizes[paintTool] = size;
    if (app.preferences) {
        app.preferences.save('tool.sizes', Array.from(this.toolSizes, function (s) { return s === undefined ? null : s; }));
    }
    if (app.presets) {
        app.presets.edited(paintTool, 'size', size);
    }
    switch (paintTool) {
    case PaintTool.BRUSH:
        this.brushWidth = scaled_size;
        break;
    case PaintTool.PENCIL:
        this.pencilWidth = scaled_size;
        break;
    case PaintTool.ERASER:
        this.eraserWidth = scaled_size;
        break;
    case PaintTool.KNIFE:
        this.knifeWidth = scaled_size;
        break;
    }
};

Device.prototype.drawLine = function (cx, cy, brushSize, opacity, depth) {
    //--
    var tip = (this.texture !== null) ? this.texture.tip : 0;
    if (tip && !this.__steerTip(cx, cy, brushSize)) {
        return;                                         // the tip's direction is not known yet
    }
    var px = this.prevCoords.x;
    var py = this.prevCoords.y;
    this.prevCoords.x = cx;
    this.prevCoords.y = cy;

    //--
    var pBrushSize = this.prevBrushSize;
    var pOpacity   = this.prevOpacity;
    var pDepth     = this.prevCoords.depth;
    this.prevBrushSize = brushSize;
    this.prevOpacity   = opacity;
    this.prevCoords.depth = depth;

    //--
    // same footprint as the dab rasterizers: [floor(c - w/2), floor(c - w/2) + w)
    var brushWidth  = Math.max(brushSize, pBrushSize)+1;
    var brushWidthH = brushWidth << (16 - 1);
    var x0 = Math.max((Math.min(px, cx) - brushWidthH) >> 16, 0);
    var y0 = Math.max((Math.min(py, cy) - brushWidthH) >> 16, 0);
    var x1 = Math.min(((Math.max(px, cx) - brushWidthH) >> 16) + brushWidth, this.canvasWidth);
    var y1 = Math.min(((Math.max(py, cy) - brushWidthH) >> 16) + brushWidth, this.canvasHeight);
    var inside = x1 > x0 && y1 > y0;
    if (inside && this.writeHook) {
        this.writeHook(this.recorder.layer, x0, y0, x1, y1);
    }

    //--
    var deltaX = cx - px;
    var deltaY = cy - py;
    var __deltaX = Math.abs(deltaX);
    var __deltaY = Math.abs(deltaY);

    //--
    var __deltaXY = __deltaX | __deltaY;
    var spaced = this.paintTool != PaintTool.BRUSH && this.paintTool != PaintTool.KNIFE;     // the brush and knife carry paint pixel by pixel
    var spacing = (this.dabSpacing && spaced) ? dabSpacing(tip ? 2 * tipHalves(tip, Math.min(brushSize, pBrushSize)).b : Math.min(brushSize, pBrushSize)) : 1;
    if (spacing > 1) {
        this.__drawSpaced(px, py, cx, cy, pBrushSize, pOpacity, pDepth, brushSize, opacity, depth, spacing);
    } else if (__deltaXY == 0x10000 || __deltaXY == 0) {
        this.__draw(px, py, pBrushSize, pOpacity, pDepth);
    } else {
        if (__deltaX > __deltaY) {
            //--
            var s  = pBrushSize * 0x10000;
            var o  = pOpacity << 15;
            var d  = pDepth << 15;
            var G  = 0x10000 / __deltaX;
            var dS = Math.round((brushSize - pBrushSize) * 0x10000 * G);
            var dO = Math.round(((opacity - pOpacity) << 15) * G);
            var dD = Math.round(((depth - pDepth) << 15) * G);
            var dy = Math.round((deltaY * 0x10000) / deltaX);
            //--
            if (deltaX > 0) {
                for (var x = px, y = py; x < cx; x += 0x10000, y += dy, s += dS, o += dO, d += dD) {
                    this.__draw(x, y, (s + 0x8000) >> 16, (o + 0x4000) >> 15, (d + 0x4000) >> 15);
                }
            } else {
                for (var x = px, y = py; x > cx; x -= 0x10000, y -= dy, s += dS, o += dO, d += dD) {
                    this.__draw(x, y, (s + 0x8000) >> 16, (o + 0x4000) >> 15, (d + 0x4000) >> 15);
                }
            }
        } else {
            //--
            var s  = pBrushSize * 0x10000;
            var o  = pOpacity << 15;
            var d  = pDepth << 15;
            var G  = 0x10000 / __deltaY;
            var dS = Math.round((brushSize - pBrushSize) * 0x10000 * G);
            var dO = Math.round(((opacity - pOpacity) << 15) * G);
            var dD = Math.round(((depth - pDepth) << 15) * G);
            var dx = Math.round((deltaX * 0x10000) / deltaY);
            //--
            if (deltaY > 0) {
                for (var y = py, x = px; y < cy; y += 0x10000, x += dx, s += dS, o += dO, d += dD) {
                    this.__draw(x, y, (s + 0x8000) >> 16, (o + 0x4000) >> 15, (d + 0x4000) >> 15);
                }
            } else {
                for (var y = py, x = px; y > cy; y -= 0x10000, x -= dx, s += dS, o += dO, d += dD) {
                    this.__draw(x, y, (s + 0x8000) >> 16, (o + 0x4000) >> 15, (d + 0x4000) >> 15);
                }
            }
        }
    }

    if (spacing == 1) {
        this.dabCarry = Infinity;                       // a spaced segment after this one starts with a dab
        this.dabDirection = null;
    }

    //--
    if (!inside) {
        return; // entirely outside the canvas
    }
    this.__markStroke(x0, y0, x1, y1);
    this.__dirtyFrame(x0, y0, x1, y1);
};

// Turns a shaped tip towards the segment from the last sample to (cx, cy) (Q16), see TIP_START. The axis
// is kept as a doubled angle (cos 2θ, sin 2θ), which needs no trigonometry: opposite directions are one
// axis. Returns whether the tip's direction is known, so that the segment can be drawn.
Device.prototype.__steerTip = function (cx, cy, brushSize) {
    //--
    var ts = this.prevCoords.tip;
    var dx = (cx - this.prevCoords.x) / 0x10000, dy = (cy - this.prevCoords.y) / 0x10000;
    var d2 = dx * dx + dy * dy;
    if (d2 == 0) {
        return ts.angle >= 0;
    }
    var ux = (dx * dx - dy * dy) / d2, uy = 2 * dx * dy / d2;
    if (ts.angle < 0) {
        var start = Math.max(TIP_START, brushSize / 8);
        if (d2 < start * start) {
            return false;
        }
        ts.ax = ux;
        ts.ay = uy;
    } else {
        var k = Math.min(1, Math.sqrt(d2) / Math.max(TIP_SMOOTH, brushSize / 4));
        ts.ax += (ux - ts.ax) * k;
        ts.ay += (uy - ts.ay) * k;
    }
    ts.angle = tipAngle(ts.ax, ts.ay);
    return true;
};

// Pencil and eraser dabs every `spacing` px along the segment (Q16 ends), continuing the spacing of
// the previous segment; size, opacity and depth are interpolated per dab.
Device.prototype.__drawSpaced = function (px, py, cx, cy, pBrushSize, pOpacity, pDepth, brushSize, opacity, depth, spacing) {
    //--
    var dx = cx - px, dy = cy - py;
    var length = Math.sqrt(dx * dx + dy * dy) / 0x10000;
    var d = Math.max(0, spacing - this.dabCarry);       // where the next dab falls, from the segment start
    if (length > 0) {
        // A turn at the segment start: without a dab on the vertex, its outer side would be cut
        // by up to the distance to the nearest dab times sin(turn / 2); keep that within 1/8 px.
        var ux = dx / (length * 0x10000), uy = dy / (length * 0x10000);
        var dir = this.dabDirection;
        if (dir && 1 - (ux * dir.x + uy * dir.y) > 1 / (32 * spacing * spacing)) {
            d = 0;
        }
        this.dabDirection = {x: ux, y: uy};
    }
    if (length == 0) {
        if (d == 0) {
            this.__draw(px, py, pBrushSize, pOpacity, pDepth);
            this.dabCarry = 0;
        }
        return;
    }
    var last = -1;
    for (; d < length; d += spacing) {
        var t = d / length;
        this.__draw(Math.round(px + dx * t), Math.round(py + dy * t),
                    Math.round(pBrushSize + (brushSize - pBrushSize) * t), Math.round(pOpacity + (opacity - pOpacity) * t),
                    Math.round(pDepth + (depth - pDepth) * t));
        last = d;
    }
    this.dabCarry = (last >= 0) ? length - last : this.dabCarry + length;
};

Device.prototype.drawPoint = function (x, y, brushSize, opacity, depth) {
    //--
    var brushWidth  = brushSize+1;
    var brushWidthH = brushWidth << (16 - 1);
    var x0 = (x - brushWidthH) >> 16;
    var y0 = (y - brushWidthH) >> 16;
    var x1 = Math.min(x0 + brushWidth, this.canvasWidth);
    var y1 = Math.min(y0 + brushWidth, this.canvasHeight);
    x0 = Math.max(x0, 0);
    y0 = Math.max(y0, 0);
    var inside = x1 > x0 && y1 > y0;
    if (inside && this.writeHook) {
        this.writeHook(this.recorder.layer, x0, y0, x1, y1);
    }

    //--
    this.__draw(x, y, brushSize, opacity, depth);

    //--
    if (!inside) {
        return; // entirely outside the canvas
    }
    this.__markStroke(x0, y0, x1, y1);
    this.__dirtyFrame(x0, y0, x1, y1);
};

// A pen pressure this high counts as full. Browsers report force / the pen's largest force: Apple
// Pencil gives about 0.24 for an average touch (force 1 of 4.17), so painting pressure lies near the
// bottom of the range. With full at twice an average touch, an average stroke is half-way.
var PEN_FULL_PRESSURE = 0.5;

// The part of the tooth the lightest touch of a pen reaches (see calcDepth): its peaks.
var DEPTH_FLOOR = 0.25;

function penPressure(force) {
    //--
    return Math.min(force / PEN_FULL_PRESSURE, 1);
}

// The pressure curve's output for a sample, in [0, 1]: a pen follows its pressure (a sample at 0, such
// as at lift-off, keeps the previous one); mouse and touch give 0, the stated size and opacity.
Device.prototype.__pressure = function (force) {
    //--
    if (!this.strokePen) {
        return 0;
    }
    if (force > 0) {
        this.penPressure = penPressure(force);
    }
    return Math.pow(this.penPressure, this.penCurve);
};

// Opacity in Q15 for a curve output f in [0, 1]. The stated opacity is the least: pressure adds
// toward 100%, so at 100% every stroke is solid however light the touch.
Device.prototype.calcOpacity = function (f) {
    //--
    var opacity = this.opacity;
    if (this.pressureOpacity) {
        opacity += (100 - opacity) * f;
    }
    return Math.round(opacity * 0x8000 / 100);
};

// How far into the paper's tooth a paint brush reaches, in Q15 for a curve output f in [0, 1]: a light touch
// the tooth's peaks only (DEPTH_FLOOR of it), full pressure all of it. Input without pressure (mouse, touch) is full.
Device.prototype.calcDepth = function (f) {
    //--
    return this.strokePen ? Math.round((DEPTH_FLOOR + (1 - DEPTH_FLOOR) * f) * 0x8000) : 0x8000;
};

// Dab size in canvas px for a curve output f in [0, 1]. The stated size is the least: pressure grows
// it by up to the tool's pressure size (twice the stated size at 100 %), within the brush buffers.
Device.prototype.calcBrushSize = function (f) {
    //--
    var brushSize;
    switch (this.paintTool) {
    case PaintTool.BRUSH:
        brushSize = this.brushWidth;
        break;
    case PaintTool.PENCIL:
        brushSize = this.pencilWidth;
        break;
    case PaintTool.ERASER:
        brushSize = this.eraserWidth;
        break;
    case PaintTool.KNIFE:
        brushSize = this.knifeWidth;
        break;
    }
    if (this.pressureSize) {
        var grow = this.toolPressureSize[this.paintTool];
        var full = brushSize + brushSize * ((grow === undefined) ? 100 : grow) / 100;     // 2 × brushSize exactly at 100
        brushSize = Math.round(brushSize + (Math.min(full, this.maxBrushSize) - brushSize) * f);
    }
    brushSize = Math.max(1, Math.min(brushSize, this.maxBrushSize));
    if (this.paintTool == PaintTool.BRUSH && this.resetBrushColor) {
        this.__cleanBrush(brushSize);
    }
    return brushSize;
};

Device.prototype.cleanBrush = function () {
    //--
    this.resetBrushColor = true;
};

Device.prototype.__cleanBrush = function (brushSize) {
    //--
    var brushColor   = this.brushColor;
    var r = brushColor & 0xff, g = (brushColor >> 8) & 0xff, b = (brushColor >> 16) & 0xff;
    var cbrushBuffer = this.cbrushBufferP;
    for (var i = 0, n = cbrushBuffer.length; i < n; i += 3) {
        cbrushBuffer[i] = r;
        cbrushBuffer[i + 1] = g;
        cbrushBuffer[i + 2] = b;
    }
    this.last_brushSize = brushSize;
    this.cbrushSize = brushSize;
    this.resetBrushColor = false;
    if (this.painters.current === this.painters.local) {
        app.cleanBrushTool.isDirty(false);
        if (this.painters.sinking) {
            this.painters.sink.events([StrokeEvent.CLEAN, brushSize]);
        }
    }
};

// Reloads the brush at stroke start: its colours move half-way back to the brush colour. Only the
// brushWidth² corner in use is reloaded; the rest is never read before it is written again.
Device.prototype.__onBrushStrokeStart = function (cbrushBuffer, brushWidth, stride) {
    //--
    var brushColor = this.brushColor & 0xffffff;
    var mix = this.__mix;
    //--
    for (var r = 0, rowEnd = brushWidth; r < brushWidth; ++r, rowEnd += stride) {
        for (var i = (rowEnd - brushWidth) * 3, e = rowEnd * 3; i < e; i += 3) {
            pickUp(cbrushBuffer, i, brushColor, 0.5, mix);
        }
    }
    //--
    this.isStrokeStart = false;
};

Device.prototype.__drawBrush = function (cx, cy, brushSize, opacity) {
    this.__dab(cx, cy, brushSize, opacity, false);
};

Device.prototype.__drawKnife = function (cx, cy, brushSize, opacity) {
    this.__dab(cx, cy, brushSize, opacity, true);
};

Device.prototype.__drawBrushTextured = function (cx, cy, brushSize, opacity, depth) {
    this.__dabTextured(cx, cy, brushSize, opacity, depth);
};

// A dab's grain and soft edge (this.texture), as __dabTextured (paint) and __drawGraphite use them: per
// pixel, the opacity is `base + rows[row + tile[…]]` where the dab catches the surface's tooth
// (rendering/grain.js: its tile, each band of 256 rows shifted by stagger; rows null: no grain), then faded
// by the soft edge (soft: from core2, the squared fraction of the radius kept at full strength, smoothly to
// nothing at the rim). The grain amount is the tool's, or the surface's tooth when that is more. On a surface
// with a tooth, a paint brush fills it to its opacity times its depth (Q15, the pen's pressure, see calcDepth):
// a light touch catches the peaks only. A dab that fills the whole tooth (full opacity and depth), whatever the
// amount (base + rows[…] is then the opacity, exactly), and one of no opacity skip the tile, as the paint
// brushes' dabs at their stated 100 % do on a textured surface with a mouse.
var DAB_TEXTURE = { rows: null, tile: null, stagger: 0, row: 0, base: 0, soft: false, core2: 1, invFade: 1 };

// A painter's last textured brush dab (see __dabTextured's interior): its grain's rows, tile, fill row and base,
// its soft edge (soft, core2), its size (0: none yet) and, a soft disc's, its centre in its footprint.
function newDabGrain() {
    //--
    return { rows: null, tile: null, row: 0, base: 0, soft: false, core2: 1, size: 0, disc: false, cx: 0, cy: 0 };
}

// How much farther (q, squared radii) from a soft dab's centre than from the previous one's an interior pixel must
// be for the dab to leave it as it is without its edge worked out: far more than the rounding of q, so that the edge
// is surely no stronger there (see __dabTextured).
var TRAIL_MARGIN = 1e-6;

function dabTexture(texture, opacity, depth, paint) {
    //--
    var t = DAB_TEXTURE;
    var amount = texture.grain, fill = opacity;
    if (texture.tooth > 0) {
        fill = (opacity * depth + 0x4000) >> 15;
        if (texture.tooth > amount) {
            amount = texture.tooth;
        }
    }
    if (amount && opacity > 0 && fill < 0x8000) {
        t.tile = grainTile(texture.surface);
        t.stagger = grainStagger(texture.surface);
        t.rows = grainRows(amount, paint);
        t.row = grainFill(fill, paint) * 256;
        t.base = opacity - Math.round(opacity * amount / 100);
    } else {
        t.rows = null;
        t.base = opacity;
    }
    t.soft = texture.edge > 0;
    var core = 1 - texture.edge / 100;
    t.core2 = core * core;
    t.invFade = 1 / (1 - t.core2);
    return t;
}

// Below this diameter the soft edge changes much across one pixel, so a pixel takes its mean over
// SOFT_SAMPLES² points inside the outline, not its value at the pixel's centre: a 1 px dab between pixel
// centres would otherwise leave nothing.
var SOFT_MEAN_MAX = 8;
var SOFT_SAMPLES = 4;

// The soft edge's mean strength (0–1) over the pixel whose centre is (fdx, fdy) from the dab's centre:
// q(u, v) is the outline's squared distance in radii (1 at the rim), see __dabTextured.
function softMean(fdx, fdy, invR2, tco, tsi, invA2, invB2, rect, tipped, core2, invFade) {
    //--
    var sum = 0, n = 0;
    for (var j = 0; j < SOFT_SAMPLES; ++j) {
        var dy = fdy + (j + 0.5) / SOFT_SAMPLES - 0.5;
        for (var i = 0; i < SOFT_SAMPLES; ++i) {
            var dx = fdx + (i + 0.5) / SOFT_SAMPLES - 0.5, q;
            if (!tipped) {
                q = (dx * dx + dy * dy) * invR2;
            } else {
                var tu = dx * tco + dy * tsi, tv = dy * tco - dx * tsi;
                var qu = tu * tu * invB2, qv = tv * tv * invA2;
                q = rect ? Math.max(qu, qv) : qu + qv;
            }
            if (q < 1) {
                var u = (q - core2) * invFade;
                sum += (u <= 0) ? 1 : 1 - u * u * (3 - 2 * u);
                ++n;
            }
        }
    }
    return n ? sum / n : 0;
}

// The brush's dab with grain or a soft edge (see dabTexture): __dab's brush, with the opacity varying per
// pixel as the knife's does. The highest opacity per pixel within a stroke still wins, so a stroke never
// builds up on itself, grain and soft edge included.
Device.prototype.__dabTextured = function (cx, cy, brushSize, opacity, depth) {
    //--
    var colorBuffer   = this.colorBuffer;
    var stencilBuffer = this.stencilBuffer;
    var stagingBuffer = this.stagingBuffer;
    var aaBuffer      = this.aaBuffer;
    var pickW         = this.blendWeights[brushSize] / 255;     // the pickup weight per unit of alpha
    var mix           = this.__mix;
    var picked        = this.strokePicked;
    var clean         = this.brushColor & 0xffffff;     // the clean brush's colour (see __cleanBrush)
    var S             = 3;   // values per footprint cell

    //--
    // the dab's mask: the disc of its size, or its shaped tip at the stroke's angle (see __steerTip)
    var tip = this.texture.tip, ts = this.prevCoords.tip, entry = null;
    var brushBuffer, spans;
    if (tip) {
        entry = tipEntry(tip, brushSize, (ts.angle < 0) ? TIP_DOWN : ts.angle);
        brushBuffer = entry.mask;
        spans = entry.spans;
    } else {
        brushBuffer = this.brushBuffers[brushSize-1];
        spans = this.brushSpans[brushSize];
    }

    //--
    var cbrushBuffer  = this.cbrushBuffer;
    var cbrushBufferP = this.cbrushBufferP;
    this.cbrushBufferP= cbrushBuffer;
    this.cbrushBuffer = cbrushBufferP;
    var psw = this.cbrushSize + 1;
    this.cbrushSize = brushSize;

    //--
    var canvasWidth = this.canvasWidth;
    var canvasHeight= this.canvasHeight;
    var brushWidth  = brushSize+1;
    var maxBrushSize= this.maxBrushSize+1;
    var srcWidth    = brushWidth;
    var srcHeight   = brushWidth;

    //--
    var brushWidthH = brushWidth << (16-1);
    var dstX  = cx - brushWidthH;
    var dstY  = cy - brushWidthH;
    var xfrac = dstX & 0xffff;
    var yfrac = dstY & 0xffff;
    dstX >>= 16;
    dstY >>= 16;

    //--
    var deltaX = dstX - this.last_x;
    var deltaY = dstY - this.last_y;
    this.last_x = dstX;
    this.last_y = dstY;
    var last_frac = this.last_frac;
    this.last_frac = (yfrac << 16) | xfrac;
    var pbrushWidth = this.last_brushSize+1;
    this.last_brushSize = brushSize;
    // the previous dab's mask: its tip's when it had one of this size, else the disc
    var pentry = ts.last, pbrushBuffer, pspans;
    ts.last = entry;
    if (pentry !== null && pentry.size == pbrushWidth - 1) {
        pbrushBuffer = pentry.mask;
        pspans = pentry.spans;
    } else {
        pbrushBuffer = this.brushBuffers[pbrushWidth-2];
        pspans = this.brushSpans[pbrushWidth - 1];      // undefined before the first dab ever
    }

    //--
    // A shaped tip's paint turns and scales with it: from the previous dab's angle (TIP_DOWN at a stroke's
    // start) and size, see resampleTip.
    var from = (pentry !== null) ? pentry.angle : TIP_DOWN;
    if (entry !== null && psw > 1 && (from != entry.angle || brushWidth != psw)) {
        resampleTip(cbrushBuffer, brushWidth, entry.mask, cbrushBufferP, psw, tipEntry(tip, psw - 1, from).mask,
                    maxBrushSize, S, ((entry.angle - from + 96) & 63) - 32);
    } else if (brushWidth != psw) {
        if (brushWidth > psw) {
            resizeNearestN(cbrushBuffer, brushWidth, cbrushBufferP, psw, maxBrushSize, S);
        } else {
            resizeAbufferN(cbrushBuffer, brushWidth, cbrushBufferP, psw, maxBrushSize, brushBuffer, brushWidth+1, S);
        }
    } else if (brushWidth * 2 > maxBrushSize) {
        cbrushBuffer.set(cbrushBufferP);
    } else {
        // only the brushWidth² corner is read before it is written again
        for (var r = 0, rowStart = 0; r < brushWidth; ++r, rowStart += maxBrushSize * S) {
            cbrushBuffer.set(cbrushBufferP.subarray(rowStart, rowStart + brushWidth * S), rowStart);
        }
    }

    //--
    if (this.isStrokeStart) {
        this.__onBrushStrokeStart(cbrushBuffer, brushWidth, maxBrushSize);
        deltaX = -2147483647;  //-MAX_INT32
    }

    // clamp x coordinate
    var srcX = 0;
    if (dstX < 0) {
        srcX = -dstX;
        srcWidth += dstX;
        dstX = 0;
    }
    var overflowX = (dstX + srcWidth) - canvasWidth;
    if (overflowX > 0) {
        srcWidth -= overflowX;
    }

    // clamp y coordinate
    var srcY = 0;
    if (dstY < 0) {
        srcY = -dstY;
        srcHeight += dstY;
        dstY = 0;
    }
    var overflowY = (dstY + srcHeight) - canvasHeight;
    if (overflowY > 0) {
        srcHeight -= overflowY;
    }

    //--
    var offsetX = dstX - srcX;
    var offsetY = dstY - srcY;

    //--
    var xmax = srcX + srcWidth;
    var ymax = srcY + srcHeight;

    //--
    var tex = dabTexture(this.texture, opacity, depth, true);
    var rows = tex.rows, tile = tex.tile, stagger = tex.stagger, row = tex.row, base = tex.base;
    var soft = tex.soft, core2 = tex.core2, invFade = tex.invFade;
    // the disc's centre in footprint pixels (where its coverage mask is centred), and 1 / its radius squared
    var cxF = brushSize / 2 + xfrac / 65536, cyF = brushSize / 2 + yfrac / 65536;
    var invR2 = 4 / (brushSize * brushSize);
    // a tip's soft edge, in its own frame: u along the stroke, v across it
    var tco = 0, tsi = 0, invA2 = 0, invB2 = 0, rect = false;
    if (entry !== null) {
        tco = entry.co; tsi = entry.si; invA2 = entry.invA2; invB2 = entry.invB2; rect = entry.rect;
    }
    var meanSoft = soft && brushSize <= SOFT_MEAN_MAX;
    // The interior (below) is where the previous dab covered each pixel fully too, so it left at least its own
    // opacity there. Where this dab lays no more, the interior keeps what is there: its brush colours are the
    // previous dab's, a run at a time. With hard edges, all of it when the grain is no stronger: the same tooth
    // and table, a fill level and base no higher (the rows rise with the fill level). A soft disc's (the same disc
    // and edge as the previous dab, the grain no stronger), where the previous dab was at full strength, in its
    // core, or was as near to the pixel as this one or nearer, so its edge as strong (the edge falls with q, the
    // squared distance in radii): per row, a run of each, a pixel inside.
    var pg = this.prevCoords.grain;
    var same = rows === pg.rows && tile === pg.tile && row <= pg.row && base <= pg.base && soft === pg.soft && pg.size > 0;
    var weaker = same && !soft;
    var trail = same && soft && !meanSoft && entry === null && pg.disc && brushSize === pg.size && core2 === pg.core2;
    var R2 = brushSize * brushSize / 4, bx = pg.cx - deltaX, by = pg.cy - deltaY, D = bx - cxF;
    pg.rows = rows; pg.tile = tile; pg.row = row; pg.base = base; pg.soft = soft; pg.core2 = core2; pg.size = brushSize;
    pg.disc = entry === null && !meanSoft; pg.cx = cxF; pg.cy = cyF;

    //--
    for (var y = srcY; y < ymax; ++y) {
        //--
        var srcRow = y * maxBrushSize;
        var dstRow = offsetX + (y + offsetY) * canvasWidth;
        var stcRow = offsetX + (y + offsetY) * ((canvasWidth + 31) & ~31);
        // the grain tile's row under this one, and the shift of its band (see rendering/grain.js)
        var gy = y + offsetY, gRow = (gy & 255) << 8, gShift = offsetX + (gy >> 8) * stagger;
        var fdy = y + 0.5 - cyF, fdy2 = fdy * fdy;
        //--
        var xs = Math.max(srcX, spans[y * 4]);
        var xe = Math.min(xmax, spans[y * 4 + 1]);
        // Interior: this dab's mask is full here and so was the previous dab's at the same canvas
        // pixel, so both blended coverages are 255 whatever the fractions.
        var is = xe, ie = xe, pRow = 0;
        var py = (y + deltaY) >>> 0; // Unsigned conversion!
        if (pspans && py < pbrushWidth) {
            is = Math.max(xs, spans[y * 4 + 2], pspans[py * 4 + 2] - deltaX);
            ie = Math.min(xe, spans[y * 4 + 3], pspans[py * 4 + 3] - deltaX);
            pRow = py * maxBrushSize + deltaX;
        }
        // the interior's runs it keeps, [r0, r1) then [r2, r3) (none: at xe)
        var r0 = xe, r1 = xe, r2 = xe, r3 = xe;
        if (weaker && is < ie) {
            r0 = is;
            r1 = ie;
        } else if (trail && is < ie) {
            // the previous dab's core, q ≤ core2 − margin: [k0, k1)
            var Yc = y + 0.5, ey = Yc - by, rc = (core2 - TRAIL_MARGIN) * R2 - ey * ey, k0 = ie, k1 = ie;
            if (rc > 0) {
                var hw = Math.sqrt(rc);
                k0 = Math.max(is, Math.ceil(bx - hw - 0.5) + 1);
                k1 = Math.min(ie, Math.floor(bx + hw - 0.5));
            }
            // at least as near to its centre, q − its q ≥ margin, a half-plane D (2X − cxF − bx) ≥ T: [h0, h1)
            var T = TRAIL_MARGIN * R2 - (by - cyF) * (2 * Yc - cyF - by), h0 = ie, h1 = ie;
            if (D > 0) {
                h0 = Math.max(is, Math.ceil((T / D + cxF + bx) / 2 - 0.5) + 1);
            } else if (D < 0) {
                h0 = is;
                h1 = Math.min(ie, Math.floor((T / D + cxF + bx) / 2 - 0.5));
            } else if (T <= -TRAIL_MARGIN * R2) {
                h0 = is;
            }
            if (k0 >= k1) {
                k0 = k1 = ie;
            }
            if (h0 >= h1) {
                h0 = h1 = ie;
            }
            // in order, as one run when they touch
            if (h0 < k0) {
                var t0 = h0, t1 = h1;
                h0 = k0; h1 = k1; k0 = t0; k1 = t1;
            }
            if (k0 < ie) {
                r0 = k0;
                r1 = k1;
                if (h0 <= k1) {
                    r1 = Math.max(k1, h1);
                } else if (h0 < ie) {
                    r2 = h0;
                    r3 = h1;
                }
            }
        }
        //--
        for (var x = xs; x < xe; ++x) {
            //--
            if (x === r0) {
                cbrushBuffer.set(cbrushBufferP.subarray((r0 + pRow) * S, (r1 + pRow) * S), (r0 + srcRow) * S);
                x = r1 - 1;
                r0 = r2;
                r1 = r3;
                continue;
            }
            var srcIndex = x + srcRow;
            var dstIndex = x + dstRow;
            var stcIndex = x + stcRow;
            var oo = aaBuffer[dstIndex];
            var aa, bb;
            // the grain's term: the opacity where the dab touches the tooth (the pickup's contact, below),
            // before the soft edge
            var grain = (rows !== null) ? base + rows[row + tile[gRow | ((x + gShift) & 255)]] : base;
            var eff = grain;
            if (soft && meanSoft) {
                eff = Math.round(eff * softMean(x + 0.5 - cxF, fdy, invR2, tco, tsi, invA2, invB2, rect, entry !== null, core2, invFade));
            } else if (soft) {
                var fdx = x + 0.5 - cxF, q;
                if (entry === null) {
                    q = (fdx * fdx + fdy2) * invR2;
                } else {
                    var tu = fdx * tco + fdy * tsi, tv = fdy * tco - fdx * tsi;
                    var qu = tu * tu * invB2, qv = tv * tv * invA2;
                    q = rect ? Math.max(qu, qv) : qu + qv;
                }
                if (q > core2) {
                    var u = (q - core2) * invFade;
                    eff = (u < 1) ? Math.round(eff * (1 - u * u * (3 - 2 * u))) : 0;
                }
            }

            var ci = srcIndex * S;
            if (x >= is && x < ie) {
                var pi = (x + pRow) * S;
                cbrushBuffer[ci] = cbrushBufferP[pi];
                cbrushBuffer[ci + 1] = cbrushBufferP[pi + 1];
                cbrushBuffer[ci + 2] = cbrushBufferP[pi + 2];
                if (eff <= oo) {
                    continue;
                }
                aa = AA_FULL;
                bb = 255;
            } else {
                // Brush shape test
                aa = coverageMask(brushBuffer, x, y, brushWidth);
                if (aa == 0) {
                    continue;
                }
                aa = coverageBlend(aa, xfrac, yfrac);
                bb = 0;

                // Brush overdraw test
                var px = (x + deltaX) >>> 0; // Unsigned conversion!
                if ((px < pbrushWidth) && (py < pbrushWidth)) {
                    bb = coverageMask(pbrushBuffer, px, py, pbrushWidth);
                    if (bb != 0) {
                        var pIndex = (px + py * maxBrushSize) * S;
                        cbrushBuffer[ci] = cbrushBufferP[pIndex];
                        cbrushBuffer[ci + 1] = cbrushBufferP[pIndex + 1];
                        cbrushBuffer[ci + 2] = cbrushBufferP[pIndex + 2];
                        bb = coverageBlend(bb, (last_frac & 0xffff), (last_frac >>> 16));
                        if (aa <= bb) {
                            if (aa == 0 || eff <= oo) {
                                continue;
                            }
                            aa = (bb * 0x1010000 + 257) >>> 16;
                        } else {
                            if (bb != 0) {
                                aa = Math.round(((aa - bb) << 16) / (255 - bb));
                            }
                        }
                    }
                }
            }

            oo = Math.max(oo, eff);

            if (bb == 0) {
                // Stencil test
                var stencilIndex = stcIndex >> 5;
                var stencilBit  = 1 << (stcIndex & 0x1f);
                var stencilMask = stencilBuffer[stencilIndex];
                if ((stencilMask & stencilBit) == 0) {
                    stencilBuffer[stencilIndex] = stencilMask | stencilBit;
                    var dstColor = colorBuffer[dstIndex];
                    stagingBuffer[dstIndex] = dstColor; // stroke starting destination color
                    oo = eff;

                    // Pick up the colour under the brush, weighted by its alpha (the canvas is
                    // premultiplied) and by how much the brush touches the pixel's tooth (the grain's term
                    // over the opacity: 1 without grain, 1 on average over the paper, 0 where the dab lays
                    // nothing); a pixel already painted by this stroke is not picked up again
                    var dstColorA = dstColor >>> 24; // Unsigned shift!
                    if (dstColorA != 0 && (rows === null || grain != 0)) {
                        var under = (dstColorA == 255) ? (dstColor & 0xffffff) : unpremultiply(dstColor, dstColorA);
                        pickUp(cbrushBuffer, ci, under, (rows === null) ? dstColorA * pickW : Math.min(1, dstColorA * pickW * grain / opacity), mix);
                        if (!picked && soiled(cbrushBuffer, ci, clean)) {
                            picked = this.strokePicked = true;
                        }
                    }
                }

                // To fixed16
                aa = (aa * 0x1010000 + 257) >>> 16;
            }

            aaBuffer[dstIndex] = oo;

            // The brush color, rounded for the deposit
            var brushColorR = (cbrushBuffer[ci] + 0.5) | 0;
            var brushColorG = (cbrushBuffer[ci + 1] + 0.5) | 0;
            var brushColorB = (cbrushBuffer[ci + 2] + 0.5) | 0;

            // Get stroke starting destination color
            var _dstColor  = stagingBuffer[dstIndex];
            var _dstColorA = _dstColor >>> 24; // Unsigned shift!
            var _dstColorB = (_dstColor >> 16) & 0xff;
            var _dstColorG = (_dstColor >> 8) & 0xff;
            var _dstColorR = _dstColor & 0xff;

            // Apply brush opacity
            var _invAlpha  = 0x8000 - oo;
            var _outColorA = (        255 * oo + _dstColorA * _invAlpha + 0x4000) >> 15;
            var _outColorB = (brushColorB * oo + _dstColorB * _invAlpha + 0x4000) >> 15;
            var _outColorG = (brushColorG * oo + _dstColorG * _invAlpha + 0x4000) >> 15;
            var _outColorR = (brushColorR * oo + _dstColorR * _invAlpha + 0x4000) >> 15;

            // Get destination color
            var dstColor  = colorBuffer[dstIndex];
            var dstColorA = dstColor >>> 24; // Unsigned shift!
            var dstColorB = (dstColor >> 16) & 0xff;
            var dstColorG = (dstColor >> 8) & 0xff;
            var dstColorR = dstColor & 0xff;

            // Apply coverage alpha
            var invAlpha  = 0x10000 - aa;
            var outColorA = (_outColorA * aa + dstColorA * invAlpha + 0x8000) >> 16;
            var outColorB = (_outColorB * aa + dstColorB * invAlpha + 0x8000) >> 16;
            var outColorG = (_outColorG * aa + dstColorG * invAlpha + 0x8000) >> 16;
            var outColorR = (_outColorR * aa + dstColorR * invAlpha + 0x8000) >> 16;

            // Write output
            var outColor = (outColorA << 24) | (outColorB << 16) | (outColorG << 8) | outColorR;
            colorBuffer[dstIndex] = outColor;
        }
    }
};

// One dab of the brush or of the palette knife. Both carry colour in the footprint, take up the paint
// under newly covered pixels and lay down what they carry. The brush starts loaded with its colour and
// lays it opaque; the knife starts empty, also carries an amount of paint (its alpha), and lays down
// only that: it moves paint without adding any.
Device.prototype.__dab = function (cx, cy, brushSize, opacity, knife) {
    //--
    var colorBuffer   = this.colorBuffer;
    var stencilBuffer = this.stencilBuffer;
    var stagingBuffer = this.stagingBuffer;
    var brushBuffer   = this.brushBuffers[brushSize-1];
    var aaBuffer      = this.aaBuffer;
    var pickW         = this.blendWeights[brushSize] / 255;     // the pickup weight per unit of alpha
    var mix           = this.__mix;
    var picked        = this.strokePicked;
    var clean         = this.brushColor & 0xffffff;     // the clean brush's colour (see __cleanBrush)
    var pk            = this.knifePickup;
    var S             = knife ? 4 : 3;   // values per footprint cell

    //--
    var cbrushBuffer, cbrushBufferP, psw;
    if (knife) {
        cbrushBuffer  = this.knifeBuffer;
        cbrushBufferP = this.knifeBufferP;
        this.knifeBufferP = cbrushBuffer;
        this.knifeBuffer  = cbrushBufferP;
        psw = this.knifeSize + 1;
        this.knifeSize = brushSize;
    } else {
        cbrushBuffer  = this.cbrushBuffer;
        cbrushBufferP = this.cbrushBufferP;
        this.cbrushBufferP= cbrushBuffer;
        this.cbrushBuffer = cbrushBufferP;
        psw = this.cbrushSize + 1;
        this.cbrushSize = brushSize;
    }

    //--
    var canvasWidth = this.canvasWidth;
    var canvasHeight= this.canvasHeight;
    var brushWidth  = brushSize+1;
    var maxBrushSize= this.maxBrushSize+1;
    var srcWidth    = brushWidth;
    var srcHeight   = brushWidth;

    //--
    var brushWidthH = brushWidth << (16-1);
    var dstX  = cx - brushWidthH;
    var dstY  = cy - brushWidthH;
    var xfrac = dstX & 0xffff;
    var yfrac = dstY & 0xffff;
    dstX >>= 16;
    dstY >>= 16;

    //--
    var deltaX = dstX - this.last_x;
    var deltaY = dstY - this.last_y;
    this.last_x = dstX;
    this.last_y = dstY;
    var last_frac = this.last_frac;
    this.last_frac = (yfrac << 16) | xfrac;
    var pbrushWidth = this.last_brushSize+1;
    this.last_brushSize = brushSize;
    var pbrushBuffer = this.brushBuffers[pbrushWidth-2];

    //--
    if (knife && this.isStrokeStart) {
        cbrushBuffer.fill(0);                       // the knife starts empty
    } else if (brushWidth != psw) {
        if (brushWidth > psw) {
            resizeNearestN(cbrushBuffer, brushWidth, cbrushBufferP, psw, maxBrushSize, S);
        } else {
            resizeAbufferN(cbrushBuffer, brushWidth, cbrushBufferP, psw, maxBrushSize, brushBuffer, brushWidth+1, S);
        }
    } else if (brushWidth * 2 > maxBrushSize) {
        cbrushBuffer.set(cbrushBufferP);
    } else {
        // only the brushWidth² corner is read before it is written again
        for (var r = 0, rowStart = 0; r < brushWidth; ++r, rowStart += maxBrushSize * S) {
            cbrushBuffer.set(cbrushBufferP.subarray(rowStart, rowStart + brushWidth * S), rowStart);
        }
    }

    //--
    if (this.isStrokeStart) {
        if (knife) {
            this.isStrokeStart = false;
        } else {
            this.__onBrushStrokeStart(cbrushBuffer, brushWidth, maxBrushSize);
        }
        deltaX = -2147483647;  //-MAX_INT32
    }

    // clamp x coordinate
    var srcX = 0;
    if (dstX < 0) {
        srcX = -dstX;
        srcWidth += dstX;
        dstX = 0;
    }
    var overflowX = (dstX + srcWidth) - canvasWidth;
    if (overflowX > 0) {
        srcWidth -= overflowX;
    }

    // clamp y coordinate
    var srcY = 0;
    if (dstY < 0) {
        srcY = -dstY;
        srcHeight += dstY;
        dstY = 0;
    }
    var overflowY = (dstY + srcHeight) - canvasHeight;
    if (overflowY > 0) {
        srcHeight -= overflowY;
    }

    //--
    var offsetX = dstX - srcX;
    var offsetY = dstY - srcY;

    //--
    var xmax = srcX + srcWidth;
    var ymax = srcY + srcHeight;

    //--
    var spans  = this.brushSpans[brushSize];
    var pspans = this.brushSpans[pbrushWidth - 1];      // undefined before the first dab ever
    // the knife's centre in footprint pixels, and 1 / its radius squared (its soft edge)
    var cxF = brushWidth / 2 + xfrac / 65536, cyF = brushWidth / 2 + yfrac / 65536;
    var invR2 = 4 / (brushSize * brushSize);

    //--
    for (var y = srcY; y < ymax; ++y) {
        //--
        var srcRow = y * maxBrushSize;
        var dstRow = offsetX + (y + offsetY) * canvasWidth;
        var stcRow = offsetX + (y + offsetY) * ((canvasWidth + 31) & ~31);
        //--
        var xs = Math.max(srcX, spans[y * 4]);
        var xe = Math.min(xmax, spans[y * 4 + 1]);
        // Interior: this dab's mask is full here and so was the previous dab's at the same canvas
        // pixel, so both blended coverages are 255 whatever the fractions.
        var is = xe, ie = xe, pRow = 0;
        var py = (y + deltaY) >>> 0; // Unsigned conversion!
        if (pspans && py < pbrushWidth) {
            is = Math.max(xs, spans[y * 4 + 2], pspans[py * 4 + 2] - deltaX);
            ie = Math.min(xe, spans[y * 4 + 3], pspans[py * 4 + 3] - deltaX);
            pRow = py * maxBrushSize + deltaX;
        }
        //--
        for (var x = xs; x < xe; ++x) {
            //--
            var srcIndex = x + srcRow;
            var dstIndex = x + dstRow;
            var stcIndex = x + stcRow;
            var oo = aaBuffer[dstIndex];
            var aa, bb;
            var eff = opacity;
            if (knife) {
                // full strength over the inner half of the radius, then a smooth fade to the rim
                var fdx = x + 0.5 - cxF, fdy = y + 0.5 - cyF, q = (fdx * fdx + fdy * fdy) * invR2;
                if (q > KNIFE_CORE2) {
                    var u = (q - KNIFE_CORE2) / (1 - KNIFE_CORE2);
                    eff = (u < 1) ? Math.round(opacity * (1 - u * u * (3 - 2 * u))) : 0;
                }
            }

            var ci = srcIndex * S;
            if (x >= is && x < ie) {
                var pi = (x + pRow) * S;
                cbrushBuffer[ci] = cbrushBufferP[pi];
                cbrushBuffer[ci + 1] = cbrushBufferP[pi + 1];
                cbrushBuffer[ci + 2] = cbrushBufferP[pi + 2];
                if (knife) {
                    cbrushBuffer[ci + 3] = cbrushBufferP[pi + 3];
                }
                if (eff <= oo) {
                    continue;
                }
                aa = AA_FULL;
                bb = 255;
            } else {
                // Brush shape test
                aa = coverageMask(brushBuffer, x, y, brushWidth);
                if (aa == 0) {
                    continue;
                }
                aa = coverageBlend(aa, xfrac, yfrac);
                bb = 0;

                // Brush overdraw test
                var px = (x + deltaX) >>> 0; // Unsigned conversion!
                if ((px < pbrushWidth) && (py < pbrushWidth)) {
                    bb = coverageMask(pbrushBuffer, px, py, pbrushWidth);
                    if (bb != 0) {
                        var pIndex = (px + py * maxBrushSize) * S;
                        cbrushBuffer[ci] = cbrushBufferP[pIndex];
                        cbrushBuffer[ci + 1] = cbrushBufferP[pIndex + 1];
                        cbrushBuffer[ci + 2] = cbrushBufferP[pIndex + 2];
                        if (knife) {
                            cbrushBuffer[ci + 3] = cbrushBufferP[pIndex + 3];
                        }
                        bb = coverageBlend(bb, (last_frac & 0xffff), (last_frac >>> 16));
                        if (aa <= bb) {
                            if (aa == 0 || eff <= oo) {
                                continue;
                            }
                            aa = (bb * 0x1010000 + 257) >>> 16;
                        } else {
                            if (bb != 0) {
                                aa = Math.round(((aa - bb) << 16) / (255 - bb));
                            }
                        }
                    }
                }
            }

            oo = Math.max(oo, eff);

            if (bb == 0) {
                // Stencil test
                var stencilIndex = stcIndex >> 5;
                var stencilBit  = 1 << (stcIndex & 0x1f);
                var stencilMask = stencilBuffer[stencilIndex];
                if ((stencilMask & stencilBit) == 0) {
                    stencilBuffer[stencilIndex] = stencilMask | stencilBit;
                    var dstColor = colorBuffer[dstIndex];
                    stagingBuffer[dstIndex] = dstColor; // stroke starting destination color
                    oo = eff;

                    // Pick up the colour under the brush, weighted by its alpha (the canvas is
                    // premultiplied); a pixel already painted by this stroke is not picked up again
                    var dstColorA = dstColor >>> 24; // Unsigned shift!
                    var under = (dstColorA == 255) ? (dstColor & 0xffffff) : (dstColorA != 0) ? unpremultiply(dstColor, dstColorA) : 0;
                    if (knife) {
                        // the knife's amount is a running blend of the alphas it crosses; its colour
                        // follows, weighted by amount
                        var m = cbrushBuffer[ci + 3] * (1 - pk) + pk * dstColorA / 255;
                        if (dstColorA != 0) {
                            pickUp(cbrushBuffer, ci, under, pk * dstColorA / 255 / m, mix);
                        }
                        cbrushBuffer[ci + 3] = m;
                    } else if (dstColorA != 0) {
                        pickUp(cbrushBuffer, ci, under, dstColorA * pickW, mix);
                        if (!picked && soiled(cbrushBuffer, ci, clean)) {
                            picked = this.strokePicked = true;
                        }
                    }
                }

                // To fixed16
                aa = (aa * 0x1010000 + 257) >>> 16;
            }

            aaBuffer[dstIndex] = oo;

            // The brush color, rounded for the deposit
            var brushColorR = (cbrushBuffer[ci] + 0.5) | 0;
            var brushColorG = (cbrushBuffer[ci + 1] + 0.5) | 0;
            var brushColorB = (cbrushBuffer[ci + 2] + 0.5) | 0;

            // Get stroke starting destination color
            var _dstColor  = stagingBuffer[dstIndex];
            var _dstColorA = _dstColor >>> 24; // Unsigned shift!
            var _dstColorB = (_dstColor >> 16) & 0xff;
            var _dstColorG = (_dstColor >> 8) & 0xff;
            var _dstColorR = _dstColor & 0xff;

            // Apply brush opacity
            var _outColorA, _outColorB, _outColorG, _outColorR;
            if (knife) {
                // the carried paint (amount m) laid over the stroke-start pixel by the opacity; the
                // knife never lowers the alpha, so dragging an empty knife over paint leaves it be
                var o = oo / 0x8000, keep = 1 - o, wK = cbrushBuffer[ci + 3] * o;
                var dA = _dstColorA / 255, sum = wK + dA * keep;
                if (sum > 0) {
                    var outA = Math.max(dA, sum), k = outA / sum;
                    _outColorA = (outA * 255 + 0.5) | 0;
                    _outColorB = ((brushColorB * wK + _dstColorB * keep) * k + 0.5) | 0;
                    _outColorG = ((brushColorG * wK + _dstColorG * keep) * k + 0.5) | 0;
                    _outColorR = ((brushColorR * wK + _dstColorR * keep) * k + 0.5) | 0;
                } else {
                    _outColorA = _dstColorA; _outColorB = _dstColorB; _outColorG = _dstColorG; _outColorR = _dstColorR;
                }
            } else {
                var _invAlpha  = 0x8000 - oo;
                _outColorA = (        255 * oo + _dstColorA * _invAlpha + 0x4000) >> 15;
                _outColorB = (brushColorB * oo + _dstColorB * _invAlpha + 0x4000) >> 15;
                _outColorG = (brushColorG * oo + _dstColorG * _invAlpha + 0x4000) >> 15;
                _outColorR = (brushColorR * oo + _dstColorR * _invAlpha + 0x4000) >> 15;
            }

            // Get destination color
            var dstColor  = colorBuffer[dstIndex];
            var dstColorA = dstColor >>> 24; // Unsigned shift!
            var dstColorB = (dstColor >> 16) & 0xff;
            var dstColorG = (dstColor >> 8) & 0xff;
            var dstColorR = dstColor & 0xff;

            // Apply coverage alpha
            var invAlpha  = 0x10000 - aa;
            var outColorA = (_outColorA * aa + dstColorA * invAlpha + 0x8000) >> 16;
            var outColorB = (_outColorB * aa + dstColorB * invAlpha + 0x8000) >> 16;
            var outColorG = (_outColorG * aa + dstColorG * invAlpha + 0x8000) >> 16;
            var outColorR = (_outColorR * aa + dstColorR * invAlpha + 0x8000) >> 16;
            
            // Write output
            var outColor = (outColorA << 24) | (outColorB << 16) | (outColorG << 8) | outColorR;
            colorBuffer[dstIndex] = outColor;
        }
    }
};

Device.prototype.__drawPencil = function (cx, cy, brushSize, opacity) {
    //--
    //console.log('cx='+cx.toString(16)+',cy='+cy.toString(16));
    var colorBuffer   = this.colorBuffer;
    var stencilBuffer = this.stencilBuffer;
    var stagingBuffer = this.stagingBuffer;
    var brushBuffer   = this.brushBuffers[brushSize-1];
    var aaBuffer      = this.aaBuffer;

    //--
    var brushColor  = this.pencilColor;
    var brushColorB = (brushColor >> 16) & 0xff;
    var brushColorG = (brushColor >> 8) & 0xff;
    var brushColorR = brushColor & 0xff;

    //--
    var canvasWidth  = this.canvasWidth;
    var canvasHeight = this.canvasHeight;
    var brushWidth   = brushSize+1;
    var srcWidth     = brushWidth;
    var srcHeight    = brushWidth;

    //--
    var brushWidthH = brushWidth << (16 - 1);
    var dstX = cx - brushWidthH;
    var dstY = cy - brushWidthH;
    var xfrac = dstX & 0xffff;
    var yfrac = dstY & 0xffff;
    dstX >>= 16;
    dstY >>= 16;

    // clamp x coordinate
    var srcX = 0;
    if (dstX < 0) {
        srcX = -dstX;
        srcWidth += dstX;
        dstX = 0;
    }
    var overflowX = (dstX + srcWidth) - canvasWidth;
    if (overflowX > 0) {
        srcWidth -= overflowX;
    }

    // clamp y coordinate
    var srcY = 0;
    if (dstY < 0) {
        srcY = -dstY;
        srcHeight += dstY;
        dstY = 0;
    }
    var overflowY = (dstY + srcHeight) - canvasHeight;
    if (overflowY > 0) {
        srcHeight -= overflowY;
    }

    //--
    var offsetX = dstX - srcX;
    var offsetY = dstY - srcY;

    //--
    var xmax = srcX + srcWidth;
    var ymax = srcY + srcHeight;

    //--
    var spans = this.brushSpans[brushSize];
    var alphaFull = (opacity * 255 * 257 + 257) >>> 16;     // where the mask is full, coverage is 255
    for (var y = srcY; y < ymax; ++y) {
        //--
        var dstRow = offsetX + (y + offsetY) * canvasWidth;
        var stcRow = offsetX + (y + offsetY) * ((canvasWidth + 31) & ~31);
        var f0 = spans[y * 4 + 2], f1 = spans[y * 4 + 3];
        //--
        for (var x = Math.max(srcX, spans[y * 4]), xe = Math.min(xmax, spans[y * 4 + 1]); x < xe; ++x) {
            // Brush shape test
            var alpha = alphaFull;
            if (x < f0 || x >= f1) {
                var aa = coverageMask(brushBuffer, x, y, brushWidth);
                if (aa == 0) {
                    continue;
                }
                aa = coverageBlend(aa, xfrac, yfrac);
                alpha = (opacity * aa * 257 + 257) >>> 16;
            }

            // Stencil test
            var dstIndex = x + dstRow;
            var stcIndex = x + stcRow;
            var stencilIndex = stcIndex >> 5;
            var stencilBit  = 1 << (stcIndex & 0x1f);
            var stencilMask = stencilBuffer[stencilIndex];
            if (stencilMask & stencilBit) {
                if (alpha <= aaBuffer[dstIndex]) {
                    continue;
                }
            } else {
                stencilBuffer[stencilIndex] = stencilMask | stencilBit;
                stagingBuffer[dstIndex] = colorBuffer[dstIndex];
            }
            aaBuffer[dstIndex] = alpha;

            // Get destination color
            var dstColor  = stagingBuffer[dstIndex];
            var dstColorA = dstColor >>> 24;    // Unsigned shift!
            var dstColorB = (dstColor >> 16) & 0xff;
            var dstColorG = (dstColor >> 8) & 0xff;
            var dstColorR = dstColor & 0xff;

            // Calculate output color
            var invAlpha  = 0x8000 - alpha;
            var outColorA = (        255 * alpha + dstColorA * invAlpha + 0x4000) >> 15;
            var outColorB = (brushColorB * alpha + dstColorB * invAlpha + 0x4000) >> 15;
            var outColorG = (brushColorG * alpha + dstColorG * invAlpha + 0x4000) >> 15;
            var outColorR = (brushColorR * alpha + dstColorR * invAlpha + 0x4000) >> 15;

            // Write output
            var outColor = (outColorA << 24) | (outColorB << 16) | (outColorG << 8) | outColorR;
            colorBuffer[dstIndex] = outColor;
        }
    }
};

// The pencil's dab with grain or a soft edge (see dabTexture): __drawPencil, with the opacity varying per
// pixel. The grain is fixed to the canvas, so spaced dabs keep their exactness: at a given opacity the
// highest alpha over the dabs is the grain's factor times the highest coverage.
Device.prototype.__drawGraphite = function (cx, cy, brushSize, opacity) {
    //--
    var colorBuffer   = this.colorBuffer;
    var stencilBuffer = this.stencilBuffer;
    var stagingBuffer = this.stagingBuffer;
    var aaBuffer      = this.aaBuffer;

    //--
    // the dab's mask: the disc of its size, or its shaped tip at the stroke's angle (see __steerTip)
    var tip = this.texture.tip, entry = null;
    var brushBuffer, spans;
    if (tip) {
        var angle = this.prevCoords.tip.angle;
        entry = tipEntry(tip, brushSize, (angle < 0) ? TIP_DOWN : angle);
        brushBuffer = entry.mask;
        spans = entry.spans;
    } else {
        brushBuffer = this.brushBuffers[brushSize-1];
        spans = this.brushSpans[brushSize];
    }

    //--
    var brushColor  = this.pencilColor;
    var brushColorB = (brushColor >> 16) & 0xff;
    var brushColorG = (brushColor >> 8) & 0xff;
    var brushColorR = brushColor & 0xff;

    //--
    var canvasWidth  = this.canvasWidth;
    var canvasHeight = this.canvasHeight;
    var brushWidth   = brushSize+1;
    var srcWidth     = brushWidth;
    var srcHeight    = brushWidth;

    //--
    var brushWidthH = brushWidth << (16 - 1);
    var dstX = cx - brushWidthH;
    var dstY = cy - brushWidthH;
    var xfrac = dstX & 0xffff;
    var yfrac = dstY & 0xffff;
    dstX >>= 16;
    dstY >>= 16;

    // clamp x coordinate
    var srcX = 0;
    if (dstX < 0) {
        srcX = -dstX;
        srcWidth += dstX;
        dstX = 0;
    }
    var overflowX = (dstX + srcWidth) - canvasWidth;
    if (overflowX > 0) {
        srcWidth -= overflowX;
    }

    // clamp y coordinate
    var srcY = 0;
    if (dstY < 0) {
        srcY = -dstY;
        srcHeight += dstY;
        dstY = 0;
    }
    var overflowY = (dstY + srcHeight) - canvasHeight;
    if (overflowY > 0) {
        srcHeight -= overflowY;
    }

    //--
    var offsetX = dstX - srcX;
    var offsetY = dstY - srcY;

    //--
    var xmax = srcX + srcWidth;
    var ymax = srcY + srcHeight;

    //--
    var tex = dabTexture(this.texture, opacity, 0x8000, false);
    var rows = tex.rows, tile = tex.tile, stagger = tex.stagger, row = tex.row, base = tex.base;
    var soft = tex.soft, core2 = tex.core2, invFade = tex.invFade;
    var cxF = brushSize / 2 + xfrac / 65536, cyF = brushSize / 2 + yfrac / 65536;
    var invR2 = 4 / (brushSize * brushSize);
    // a tip's soft edge, in its own frame: u along the stroke, v across it
    var tco = 0, tsi = 0, invA2 = 0, invB2 = 0, rect = false;
    if (entry !== null) {
        tco = entry.co; tsi = entry.si; invA2 = entry.invA2; invB2 = entry.invB2; rect = entry.rect;
    }
    var meanSoft = soft && brushSize <= SOFT_MEAN_MAX;
    for (var y = srcY; y < ymax; ++y) {
        //--
        var dstRow = offsetX + (y + offsetY) * canvasWidth;
        var stcRow = offsetX + (y + offsetY) * ((canvasWidth + 31) & ~31);
        var f0 = spans[y * 4 + 2], f1 = spans[y * 4 + 3];
        var gy = y + offsetY, gRow = (gy & 255) << 8, gShift = offsetX + (gy >> 8) * stagger;
        var fdy = y + 0.5 - cyF, fdy2 = fdy * fdy;
        //--
        for (var x = Math.max(srcX, spans[y * 4]), xe = Math.min(xmax, spans[y * 4 + 1]); x < xe; ++x) {
            // Brush shape test
            var aa = 255;                                   // where the mask is full, coverage is 255
            if (x < f0 || x >= f1) {
                aa = coverageMask(brushBuffer, x, y, brushWidth);
                if (aa == 0) {
                    continue;
                }
                aa = coverageBlend(aa, xfrac, yfrac);
            }
            var eff = (rows !== null) ? base + rows[row + tile[gRow | ((x + gShift) & 255)]] : base;
            if (soft && meanSoft) {
                eff = Math.round(eff * softMean(x + 0.5 - cxF, fdy, invR2, tco, tsi, invA2, invB2, rect, entry !== null, core2, invFade));
            } else if (soft) {
                var fdx = x + 0.5 - cxF, q;
                if (entry === null) {
                    q = (fdx * fdx + fdy2) * invR2;
                } else {
                    var tu = fdx * tco + fdy * tsi, tv = fdy * tco - fdx * tsi;
                    var qu = tu * tu * invB2, qv = tv * tv * invA2;
                    q = rect ? Math.max(qu, qv) : qu + qv;
                }
                if (q > core2) {
                    var u = (q - core2) * invFade;
                    eff = (u < 1) ? Math.round(eff * (1 - u * u * (3 - 2 * u))) : 0;
                }
            }
            var alpha = (eff * aa * 257 + 257) >>> 16;

            // Stencil test
            var dstIndex = x + dstRow;
            var stcIndex = x + stcRow;
            var stencilIndex = stcIndex >> 5;
            var stencilBit  = 1 << (stcIndex & 0x1f);
            var stencilMask = stencilBuffer[stencilIndex];
            if (stencilMask & stencilBit) {
                if (alpha <= aaBuffer[dstIndex]) {
                    continue;
                }
            } else {
                stencilBuffer[stencilIndex] = stencilMask | stencilBit;
                stagingBuffer[dstIndex] = colorBuffer[dstIndex];
            }
            aaBuffer[dstIndex] = alpha;

            // Get destination color
            var dstColor  = stagingBuffer[dstIndex];
            var dstColorA = dstColor >>> 24;    // Unsigned shift!
            var dstColorB = (dstColor >> 16) & 0xff;
            var dstColorG = (dstColor >> 8) & 0xff;
            var dstColorR = dstColor & 0xff;

            // Calculate output color
            var invAlpha  = 0x8000 - alpha;
            var outColorA = (        255 * alpha + dstColorA * invAlpha + 0x4000) >> 15;
            var outColorB = (brushColorB * alpha + dstColorB * invAlpha + 0x4000) >> 15;
            var outColorG = (brushColorG * alpha + dstColorG * invAlpha + 0x4000) >> 15;
            var outColorR = (brushColorR * alpha + dstColorR * invAlpha + 0x4000) >> 15;

            // Write output
            var outColor = (outColorA << 24) | (outColorB << 16) | (outColorG << 8) | outColorR;
            colorBuffer[dstIndex] = outColor;
        }
    }
};

Device.prototype.__erase = function (cx, cy, brushSize, opacity) {
    //--
    //console.log('cx='+cx.toString(16)+',cy='+cy.toString(16));
    var colorBuffer   = this.colorBuffer;
    var stencilBuffer = this.stencilBuffer;
    var stagingBuffer = this.stagingBuffer;
    var brushBuffer   = this.brushBuffers[brushSize-1];
    var aaBuffer      = this.aaBuffer;

    //--
    var canvasWidth  = this.canvasWidth;
    var canvasHeight = this.canvasHeight;
    var brushWidth   = brushSize+1;
    var srcWidth     = brushWidth;
    var srcHeight    = brushWidth;

    //--
    var brushWidthH = brushWidth << (16 - 1);
    var dstX = cx - brushWidthH;
    var dstY = cy - brushWidthH;
    var xfrac = dstX & 0xffff;
    var yfrac = dstY & 0xffff;
    dstX >>= 16;
    dstY >>= 16;

    // clamp x coordinate
    var srcX = 0;
    if (dstX < 0) {
        srcX = -dstX;
        srcWidth += dstX;
        dstX = 0;
    }
    var overflowX = (dstX + srcWidth) - canvasWidth;
    if (overflowX > 0) {
        srcWidth -= overflowX;
    }

    // clamp y coordinate
    var srcY = 0;
    if (dstY < 0) {
        srcY = -dstY;
        srcHeight += dstY;
        dstY = 0;
    }
    var overflowY = (dstY + srcHeight) - canvasHeight;
    if (overflowY > 0) {
        srcHeight -= overflowY;
    }

    //--
    var offsetX = dstX - srcX;
    var offsetY = dstY - srcY;

    //--
    var xmax = srcX + srcWidth;
    var ymax = srcY + srcHeight;

    //--
    var spans = this.brushSpans[brushSize];
    var alphaFull = (opacity * 255 * 257 + 257) >>> 16;     // where the mask is full, coverage is 255
    for (var y = srcY; y < ymax; ++y) {
        //--
        var dstRow = offsetX + (y + offsetY) * canvasWidth;
        var stcRow = offsetX + (y + offsetY) * ((canvasWidth + 31) & ~31);
        var f0 = spans[y * 4 + 2], f1 = spans[y * 4 + 3];
        //--
        for (var x = Math.max(srcX, spans[y * 4]), xe = Math.min(xmax, spans[y * 4 + 1]); x < xe; ++x) {
            // Brush shape test
            var alpha = alphaFull;
            if (x < f0 || x >= f1) {
                var aa = coverageMask(brushBuffer, x, y, brushWidth);
                if (aa == 0) {
                    continue;
                }
                aa = coverageBlend(aa, xfrac, yfrac);
                alpha = (opacity * aa * 257 + 257) >>> 16;
            }

            // Stencil test
            var dstIndex = x + dstRow;
            var stcIndex = x + stcRow;
            var stencilIndex = stcIndex >> 5;
            var stencilBit  = 1 << (stcIndex & 0x1f);
            var stencilMask = stencilBuffer[stencilIndex];
            if (stencilMask & stencilBit) {
                if (alpha <= aaBuffer[dstIndex]) {
                    continue;
                }
            } else {
                stencilBuffer[stencilIndex] = stencilMask | stencilBit;
                stagingBuffer[dstIndex] = colorBuffer[dstIndex];
            }
            aaBuffer[dstIndex] = alpha;

            // Get destination alpha
            var dstColor  = stagingBuffer[dstIndex];
            var dstColorA = dstColor >>> 24;    // Unsigned shift!
            var dstColorB = (dstColor >> 16) & 0xff;
            var dstColorG = (dstColor >> 8) & 0xff;
            var dstColorR = dstColor & 0xff;

            // Calculate output color
            var invAlpha  = 0x8000 - alpha;
            var outColorA = (dstColorA * invAlpha + 0x4000) >> 15;
            var outColorB = (dstColorB * invAlpha + 0x4000) >> 15;
            var outColorG = (dstColorG * invAlpha + 0x4000) >> 15;
            var outColorR = (dstColorR * invAlpha + 0x4000) >> 15;

            // Write output
            var outColor = (outColorA << 24) | (outColorB << 16) | (outColorG << 8) | outColorR;
            colorBuffer[dstIndex] = outColor;
        }
    }
};

Device.prototype.updateBackBuffer = function () {
    //--
    this.backBufferValid = true;
    this.backBuffer.fill(this.bgColor);
    composite(this.layers, 0, this.activeLayerIndex, this.backBuffer, this.backBuffer,
              this.canvasWidth, 0, 0, this.canvasWidth, this.canvasHeight);
};

Device.prototype.clear = function () {
    //--
    if (!this.backBufferValid) {
        this.updateBackBuffer();
    }
    this.displayBuffer.set(this.backBuffer);
};

Device.prototype.__composite = function (x0, y0, x1, y1) {
    //--
    if (!this.backBufferValid) {
        this.updateBackBuffer();
        this.__recompositePending();
    }
    this.__lightPending(x0, y0, x1, y1);
    composite(this.layers, this.activeLayerIndex, this.layers.length, this.displayBuffer, this.backBuffer,
              this.canvasWidth, x0, y0, x1, y1);
    this.__light(x0, y0, x1, y1);
};

//--------------------------------------------------------------------------------------------------
// The display's lighting: the paper's relief (rendering/relief.js) over displayBuffer, never a layer or the
// back buffer. Each composite rewrites its rect from the back buffer first, so it never applies twice.
//
// A present of the whole canvas shows the composite at once and lights what is on the screen (at a zoom of
// LIGHT_FULL_ZOOM or more); the rest of its 32×32 tiles wait, and are lit in idle slices of LIGHT_SLICE_MS,
// those on the screen first. relight, for a change of the lighting alone, composites again only what it lights
// at once: its other tiles wait to be composited and lit. A composite over a waiting tile settles it first;
// settleDisplay settles them all, before the canvas is read (export, thumbnail, video). Zoomed out, the relief fades (the browser shrinks the
// canvas without filtering it, and a fine weave would shimmer): full at LIGHT_FULL_ZOOM, none at
// LIGHT_NONE_ZOOM device pixels a canvas pixel; a zoom that changes it presents again, once it settles.
//
// Its state is kept apart, per device: the device's own fields make V8 compile the dab loops slower (see
// the constructor).
var LIGHTING = new WeakMap();
var LIGHT_SLICE_MS = 4;
var LIGHT_FULL_ZOOM = 0.5;
var LIGHT_NONE_ZOOM = 0.125;
var LIGHT_REFADE_MS = 150;

// The device's lighting state, made anew for a new canvas (`fresh`): waiting tiles' marks (LIT_WAIT: composited,
// to light; COMPOSITE_WAIT: to composite and light), and their queue.
var LIT_WAIT = 1;
var COMPOSITE_WAIT = 2;

Device.prototype.__lighting = function (fresh) {
    //--
    var s = LIGHTING.get(this);
    if (!s) {
        s = { on: true, marks: new Uint8Array(0), queue: new Int32Array(0), head: 0, tail: 0, tilesX: 0,
              request: 0, applied: -1, refade: 0, clock: null, refadeAt: 0 };
        LIGHTING.set(this, s);
    }
    if (fresh) {
        if (s.request) {
            (window.cancelIdleCallback || clearTimeout)(s.request);
        }
        clearTimeout(s.refade);
        var tilesX = (this.canvasWidth + 31) >> 5, n = tilesX * ((this.canvasHeight + 31) >> 5);
        s.marks = new Uint8Array(n);
        s.queue = new Int32Array(n);
        s.head = s.tail = s.request = s.refade = s.refadeAt = 0;
        s.tilesX = tilesX;
        s.applied = -1;
    }
    return s;
};

// Whether the display is lit at all: a device without a screen (recording/headless.js) does without.
Device.prototype.setDisplayLighting = function (on) {
    //--
    this.__lighting(false).on = on;
};

// The relief's strength, in percent, shown at `zoom` (device px a canvas px; the screen's when left out): the
// paper's texture, faded by the zoom; 0 without relief.
Device.prototype.__reliefTexture = function (zoom) {
    //--
    var paper = this.doc.paper;
    if (!paper.texture || !surfaceOf(paper.surface).relief) {
        return 0;
    }
    if (zoom === undefined) {
        zoom = this.cvTransform ? this.cvTransform.s * (window.devicePixelRatio || 1) : 1;
    }
    var fade = (zoom - LIGHT_NONE_ZOOM) / (LIGHT_FULL_ZOOM - LIGHT_NONE_ZOOM);
    return Math.round(paper.texture * Math.min(1, Math.max(0, fade)));
};

// The relief's light table now, or null when there is none to show.
Device.prototype.__reliefTable = function () {
    //--
    var s = LIGHTING.get(this);
    return (s && !s.on) ? null : reliefTable(this.doc.paper.surface, this.__reliefTexture(), this.doc.bgColor);
};

// Lights the rect of displayBuffer just composited.
Device.prototype.__light = function (x0, y0, x1, y1) {
    //--
    var table = this.__reliefTable();
    if (table !== null) {
        lightRect(this.displayBuffer, this.canvasWidth, x0, y0, x1, y1, table, surfaceOf(this.doc.paper.surface).stagger);
    }
};

// Settles waiting tile t (marked `mark`): composites it again if it waits for that, and lights it with `table`
// (none: null). Returns its rect, [x0, y0, x1, y1].
Device.prototype.__settleTile = function (t, mark, tilesX, table, stagger) {
    //--
    var W = this.canvasWidth, H = this.canvasHeight;
    var x0 = (t % tilesX) << 5, y0 = ((t / tilesX) | 0) << 5, x1 = Math.min(x0 + 32, W), y1 = Math.min(y0 + 32, H);
    if (mark === COMPOSITE_WAIT) {
        composite(this.layers, this.activeLayerIndex, this.layers.length, this.displayBuffer, this.backBuffer, W, x0, y0, x1, y1);
    }
    if (table !== null) {
        lightRect(this.displayBuffer, W, x0, y0, x1, y1, table, stagger);
    }
    TILE_RECT[0] = x0; TILE_RECT[1] = y0; TILE_RECT[2] = x1; TILE_RECT[3] = y1;
    return TILE_RECT;
};
var TILE_RECT = [0, 0, 0, 0];

// The back buffer was made again, over the whole display: the tiles waiting to be lit wait to be composited too.
Device.prototype.__recompositePending = function () {
    //--
    var s = LIGHTING.get(this);
    if (s) {
        for (var i = s.head, marks = s.marks, queue = s.queue; i < s.tail; ++i) {
            if (marks[queue[i]] === LIT_WAIT) {
                marks[queue[i]] = COMPOSITE_WAIT;
            }
        }
    }
};

// Settles the waiting tiles the rect touches, and shows them: a composite is about to rewrite part of them.
Device.prototype.__lightPending = function (x0, y0, x1, y1) {
    //--
    var s = LIGHTING.get(this);
    if (!s || s.head === s.tail) {
        return;
    }
    var W = this.canvasWidth, H = this.canvasHeight, marks = s.marks, table, stagger = 0, first = true;
    var bx0 = W, by0 = H, bx1 = 0, by1 = 0;
    for (var ty = y0 >> 5, ty1 = (y1 + 31) >> 5; ty < ty1; ++ty) {
        for (var tx = x0 >> 5, tx1 = (x1 + 31) >> 5; tx < tx1; ++tx) {
            var t = tx + ty * s.tilesX, mark = marks[t];
            if (mark) {
                marks[t] = 0;
                if (first) {
                    table = this.__reliefTable();
                    stagger = surfaceOf(this.doc.paper.surface).stagger;
                    first = false;
                }
                if (mark === LIT_WAIT && table === null) {
                    continue;               // the paper has no relief now: the composite is what shows
                }
                var r = this.__settleTile(t, mark, s.tilesX, table, stagger);
                bx0 = Math.min(bx0, r[0]); by0 = Math.min(by0, r[1]); bx1 = Math.max(bx1, r[2]); by1 = Math.max(by1, r[3]);
            }
        }
    }
    if (bx0 < bx1) {
        this.context.putImageData(this.displayImage, 0, 0, bx0, by0, bx1 - bx0, by1 - by0);
    }
};

// Settles up to `ms` of waiting tiles (all of them for 0), in their queue's order, and shows them.
Device.prototype.__lightSlice = function (s, ms) {
    //--
    if (LIGHTING.get(this) !== s) {
        return;
    }
    var H = this.canvasHeight, marks = s.marks, queue = s.queue, tilesX = s.tilesX;
    var table = this.__reliefTable(), stagger = surfaceOf(this.doc.paper.surface).stagger;
    var t0 = performance.now();
    // the tiles settled are shown in runs along a row of tiles
    var rx0 = 0, rx1 = 0, ry = -1;
    while (s.head < s.tail) {
        var t = queue[s.head++], mark = marks[t];
        if (!mark) {
            continue;
        }
        marks[t] = 0;
        if (mark === LIT_WAIT && table === null) {
            continue;                   // the paper has no relief now: the composite is what shows
        }
        if (mark === COMPOSITE_WAIT && !this.backBufferValid) {
            this.updateBackBuffer();
            this.__recompositePending();
        }
        var r = this.__settleTile(t, mark, tilesX, table, stagger), ty = r[1] >> 5;
        if (ty === ry && r[0] === rx1) {
            rx1 = r[2];
        } else {
            if (ry >= 0) {
                this.context.putImageData(this.displayImage, 0, 0, rx0, ry << 5, rx1 - rx0, Math.min(32, H - (ry << 5)));
            }
            rx0 = r[0]; rx1 = r[2]; ry = ty;
        }
        if (ms && performance.now() - t0 >= ms) {
            break;
        }
    }
    if (ry >= 0) {
        this.context.putImageData(this.displayImage, 0, 0, rx0, ry << 5, rx1 - rx0, Math.min(32, H - (ry << 5)));
    }
    if (s.head === s.tail) {
        s.head = s.tail = 0;
    } else {
        this.__scheduleLighting(s);
    }
};

Device.prototype.__scheduleLighting = function (s) {
    //--
    if (s.request || s.head === s.tail) {
        return;
    }
    var that = this;
    var run = function () { s.request = 0; that.__lightSlice(s, LIGHT_SLICE_MS); };
    s.request = window.requestIdleCallback ? window.requestIdleCallback(run, { timeout: 100 }) : setTimeout(run, 0);
};

// Settles every tile still waiting, now: what the canvas shows is then the whole lit picture (and, on a clock of
// its own, the relief's refade once it is due).
Device.prototype.settleDisplay = function () {
    //--
    var s = LIGHTING.get(this);
    if (s && s.clock && s.refadeAt && s.clock() >= s.refadeAt) {
        s.refadeAt = 0;
        if (this.canvasWidth && this.__reliefTexture() !== s.applied) {
            this.relight();
        }
    }
    if (s && s.head !== s.tail) {
        if (s.request) {
            (window.cancelIdleCallback || clearTimeout)(s.request);
            s.request = 0;
        }
        this.__lightSlice(s, 0);
    }
};

// The tiles of the canvas on the screen, [x0, y0, x1, y1] in tiles, and whether they are lit at once: at a zoom of
// LIGHT_FULL_ZOOM or more.
Device.prototype.__visibleTiles = function () {
    //--
    var vis = this.__visibleRect(), zoom = this.cvTransform ? this.cvTransform.s * (window.devicePixelRatio || 1) : 1;
    var v = [vis.x0 >> 5, vis.y0 >> 5, (vis.x1 + 31) >> 5, (vis.y1 + 31) >> 5];
    return { v: v, now: zoom >= LIGHT_FULL_ZOOM && v[0] < v[2] && v[1] < v[3] };
};

// Marks every tile `mark` but those of the screen's tiles `v` when they are settled at once (`now`), and queues
// them, the screen's first. A queue cut short goes on from the row where it stopped: a slider dragged on, far
// out, settles the whole screen in turn, not its top again and again.
Device.prototype.__queueTiles = function (s, v, now, mark) {
    //--
    var tilesX = s.tilesX, tilesY = (this.canvasHeight + 31) >> 5, queue = s.queue, marks = s.marks, n = 0;
    var rows = v[3] - v[1], from = 0, ty, tx, t;
    if (s.head < s.tail) {
        ty = ((queue[s.head] / tilesX) | 0) - v[1];
        from = (ty > 0 && ty < rows) ? ty : 0;
    }
    marks.fill(mark);
    for (var k = 0; k < rows; ++k) {
        ty = v[1] + (from + k) % rows;
        for (tx = v[0]; tx < v[2]; ++tx) {
            t = tx + ty * tilesX;
            if (now) {
                marks[t] = 0;
            } else {
                queue[n++] = t;
            }
        }
    }
    for (ty = 0; ty < tilesY; ++ty) {
        for (tx = 0; tx < tilesX; ++tx) {
            if (tx < v[0] || tx >= v[2] || ty < v[1] || ty >= v[3]) {
                queue[n++] = tx + ty * tilesX;
            }
        }
    }
    s.head = 0;
    s.tail = n;
};

// Presents the whole canvas with the relief `table`: the composite at once, lit at once where it is on the
// screen at a zoom of LIGHT_FULL_ZOOM or more; its other tiles wait to be lit, those on the screen first.
Device.prototype.__presentWhole = function (table) {
    //--
    var W = this.canvasWidth, H = this.canvasHeight, s = this.__lighting(false), vt = this.__visibleTiles(), v = vt.v;
    composite(this.layers, this.activeLayerIndex, this.layers.length, this.displayBuffer, this.backBuffer, W, 0, 0, W, H);
    if (vt.now) {
        lightRect(this.displayBuffer, W, v[0] << 5, v[1] << 5, Math.min(v[2] << 5, W), Math.min(v[3] << 5, H), table,
                  surfaceOf(this.doc.paper.surface).stagger);
    }
    this.__queueTiles(s, v, vt.now, LIT_WAIT);
    this.context.putImageData(this.displayImage, 0, 0, 0, 0, W, H);
    this.__scheduleLighting(s);
};

// Shows a change of the display's lighting alone (the paper's texture or surface, the relief's fade), the
// painting unchanged: at a zoom of LIGHT_FULL_ZOOM or more, what is on the screen is composited and lit again at
// once; the other tiles keep what they show until they are, in idle slices, those on the screen first.
Device.prototype.relight = function () {
    //--
    var W = this.canvasWidth, H = this.canvasHeight, s = this.__lighting(false);
    if (!W || !s.on) {
        return;
    }
    if (!this.backBufferValid) {
        this.present(0, 0, W, H);                   // the painting changed as well
        return;
    }
    var vt = this.__visibleTiles(), v = vt.v;
    s.applied = this.__reliefTexture();
    this.__queueTiles(s, v, vt.now, COMPOSITE_WAIT);
    if (vt.now) {
        var x0 = v[0] << 5, y0 = v[1] << 5, x1 = Math.min(v[2] << 5, W), y1 = Math.min(v[3] << 5, H);
        composite(this.layers, this.activeLayerIndex, this.layers.length, this.displayBuffer, this.backBuffer, W, x0, y0, x1, y1);
        this.__light(x0, y0, x1, y1);
        this.context.putImageData(this.displayImage, 0, 0, x0, y0, x1 - x0, y1 - y0);
    }
    this.__scheduleLighting(s);                     // (a slice on its way runs the new queue)
};

// The clock the relief's refade waits on: fn() in ms (a video's, while one is made: player.js), settled by
// settleDisplay; null: the wall clock's timer.
Device.prototype.setLightingClock = function (clock) {
    //--
    var s = this.__lighting(false), due = !!(s.refade || s.refadeAt);
    clearTimeout(s.refade);
    s.refade = s.refadeAt = 0;
    s.clock = clock || null;
    if (due) {
        this.__refadeRelief();          // on the new clock
    }
};

// A zoom that changes the relief's fade lights the painting again, once it settles.
Device.prototype.__refadeRelief = function () {
    //--
    var s = LIGHTING.get(this);
    if (!s || !s.on || !this.doc || !this.canvasWidth || this.__reliefTexture() === s.applied) {
        return;
    }
    if (s.clock) {
        s.refadeAt = s.clock() + LIGHT_REFADE_MS;
        return;
    }
    var that = this;
    clearTimeout(s.refade);
    s.refade = setTimeout(function () {
        s.refade = 0;
        if (LIGHTING.get(that) === s && that.canvasWidth && that.__reliefTexture() !== s.applied) {
            that.relight();
        }
    }, LIGHT_REFADE_MS);
};

Device.prototype.present = function (x0, y0, x1, y1) {
    //--
    var W = this.canvasWidth, H = this.canvasHeight;
    if (x0 <= 0 && y0 <= 0 && x1 >= W && y1 >= H) {
        var s = this.__lighting(false), table = this.__reliefTable();
        s.head = s.tail = 0;                        // all composited again below
        s.applied = this.__reliefTexture();
        if (table !== null) {
            if (!this.backBufferValid) {
                this.updateBackBuffer();
            }
            this.__presentWhole(table);
            return;
        }
    }
    this.__composite(x0, y0, x1, y1);

    //--
    this.context.putImageData(this.displayImage, 0, 0, x0, y0, x1 - x0, y1 - y0);
};

// Presents only the part of the canvas on the screen (its bounding box, whatever the view's zoom and turn):
// for previews that redraw the whole painting while a slider is dragged.
Device.prototype.presentVisible = function () {
    //--
    var r = this.__visibleRect();
    if (r.x0 < r.x1 && r.y0 < r.y1) {
        this.present(r.x0, r.y0, r.x1, r.y1);      // the whole canvas when it is all on the screen: see present
    }
};

// The part of the canvas in the window: the bounding box, in canvas px, of the window's corners.
Device.prototype.__visibleRect = function () {
    //--
    // a present may come while the layout still changes (a turn of the device): the place it measures is not
    // kept for input, which measures it again itself
    var remeasure = this.positionChanged;
    var W = window.innerWidth, H = window.innerHeight;
    var x0 = Infinity, y0 = Infinity, x1 = -Infinity, y1 = -Infinity;
    var corners = [[0, 0], [W, 0], [0, H], [W, H]];
    for (var i = 0; i < 4; ++i) {
        var c = this.toCanvasCoords(corners[i][0], corners[i][1]);
        x0 = Math.min(x0, c.x); y0 = Math.min(y0, c.y); x1 = Math.max(x1, c.x); y1 = Math.max(y1, c.y);
    }
    if (remeasure) {
        this.positionChanged = true;
    }
    return { x0: Math.max(0, Math.floor(x0) - 1), y0: Math.max(0, Math.floor(y0) - 1),
             x1: Math.min(this.canvasWidth, Math.ceil(x1) + 1), y1: Math.min(this.canvasHeight, Math.ceil(y1) + 1) };
};

Device.prototype.beginStroke = function (pageX, pageY, pressure, pointerType) {
    //--
    // a stroke whose END never arrived is committed
    if (this.recorder.active) {
        this.__sinkEnd(false);
        this.__commitStroke();
    }
    if (this.painters.sink) {
        this.painters.sinking = true;
        this.painters.sink.begin(this.__strokeState(), this.doc.activeLayer);
    }

    //--
    var coords = this.toCanvasCoords(pageX, pageY);
    var x = Math.round(coords.x * 0x10000), y = Math.round(coords.y * 0x10000);

    //--
    this.strokePen = (pointerType == 'pen');
    this.penPressure = (pressure > 0) ? penPressure(pressure) : 0;     // some pens report 0 at touch-down: the stated values
    var f = this.__pressure(pressure);
    var brushSize = this.calcBrushSize(f), opacity = this.calcOpacity(f), depth = this.calcDepth(f);
    if (this.painters.sinking) {
        this.painters.sink.events([StrokeEvent.SAMPLE, x, y, brushSize, opacity, depth]);
    }
    this.__beginAt(x, y, brushSize, opacity, depth, this.doc.activeLayer);
};

// Places the brush for a stroke on `layer` (its first sample, Q16) and saves the brush pickup state
// for cancelStroke.
Device.prototype.__beginAt = function (x, y, brushSize, opacity, depth, layer) {
    //--
    this.prevCoords.x = x;
    this.prevCoords.y = y;
    this.prevCoords.depth = depth;
    this.prevBrushSize = brushSize;
    this.prevOpacity = opacity;

    //--
    this.recorder.begin(layer);
    var pickup = this.pickup;
    pickup.cbrushBuffer.set(this.cbrushBuffer);
    pickup.cbrushBufferP.set(this.cbrushBufferP);
    pickup.knifeBuffer.set(this.knifeBuffer);
    pickup.knifeBufferP.set(this.knifeBufferP);
    pickup.cbrushSize = this.cbrushSize;
    pickup.knifeSize = this.knifeSize;
    pickup.last_x = this.last_x;
    pickup.last_y = this.last_y;
    pickup.last_frac = this.last_frac;
    pickup.last_brushSize = this.last_brushSize;
    pickup.resetBrushColor = this.resetBrushColor;

    //--
    this.isStrokeStart = true;
    this.strokePicked = false;
    this.dabCarry = Infinity;                           // the first segment starts with a dab
    this.dabDirection = null;
    this.prevCoords.tip.angle = -1;
};

Device.prototype.moveStroke = function (pageX, pageY, pressure) {
    //--
    var coords = this.toCanvasCoords(pageX, pageY);
    this.__moveTo(coords.x, coords.y, pressure);
    this.__flushFrame();
};

Device.prototype.__moveTo = function (canvasX, canvasY, pressure) {
    //--
    var f = this.__pressure(pressure);
    var x = Math.round(canvasX * 0x10000), y = Math.round(canvasY * 0x10000);
    var brushSize = this.calcBrushSize(f), opacity = this.calcOpacity(f), depth = this.calcDepth(f);
    if (this.painters.sinking) {
        this.painters.sink.events([StrokeEvent.SAMPLE, x, y, brushSize, opacity, depth]);
    }
    this.drawLine(x, y, brushSize, opacity, depth);
};

// Marks the 32×32 tiles of a drawn rect for the next flush.
Device.prototype.__dirtyFrame = function (x0, y0, x1, y1) {
    //--
    var tilesX = (this.canvasWidth + 31) >> 5;
    var marks = this.frameMarks;
    for (var ty = y0 >> 5, ty1 = (y1 + 31) >> 5; ty < ty1; ++ty) {
        for (var tx = x0 >> 5, tx1 = (x1 + 31) >> 5; tx < tx1; ++tx) {
            var t = tx + ty * tilesX;
            if (!marks[t]) {
                marks[t] = 1;
                this.frameTiles.push(t);
            }
        }
    }
};

// Composites the tiles drawn since the last flush and uploads their bounding box once.
Device.prototype.__flushFrame = function () {
    //--
    var tiles = this.frameTiles;
    if (tiles.length == 0) {
        return;
    }
    var tilesX = (this.canvasWidth + 31) >> 5;
    var x0 = this.canvasWidth, y0 = this.canvasHeight, x1 = 0, y1 = 0;
    for (var i = 0; i < tiles.length; ++i) {
        var t = tiles[i];
        this.frameMarks[t] = 0;
        var tx = (t % tilesX) << 5, ty = ((t / tilesX) | 0) << 5;
        var tx1 = Math.min(tx + 32, this.canvasWidth), ty1 = Math.min(ty + 32, this.canvasHeight);
        this.__composite(tx, ty, tx1, ty1);
        x0 = Math.min(x0, tx); y0 = Math.min(y0, ty); x1 = Math.max(x1, tx1); y1 = Math.max(y1, ty1);
    }
    this.frameTiles = [];
    this.context.putImageData(this.displayImage, 0, 0, x0, y0, x1 - x0, y1 - y0);
};

// Pointer samples are queued in canvas coordinates (a zoom before the next frame must not bend them)
// and drawn once per animation frame.
Device.prototype.__queueSamples = function (samples) {
    //--
    var that = this;
    for (var i = 0; i < samples.length; ++i) {
        var s = samples[i];
        var coords = this.toCanvasCoords(s.pageX, s.pageY);
        this.sampleQueue.push({pageX: s.pageX, pageY: s.pageY, x: coords.x, y: coords.y,
                               pressure: s.force});
    }
    if (!this.frameRequest && this.sampleQueue.length) {
        var raf = window.requestAnimationFrame || function (cb) { return setTimeout(cb, 16); };
        this.frameRequest = raf(function () { that.frameRequest = 0; that.__drainSamples(); });
    }
};

Device.prototype.__drainSamples = function () {
    //--
    this.__drawQueued();
    this.__flushFrame();
};

Device.prototype.__drawQueued = function () {
    //--
    if (this.frameRequest) {
        (window.cancelAnimationFrame || clearTimeout)(this.frameRequest);
        this.frameRequest = 0;
    }
    var queue = this.sampleQueue;
    this.sampleQueue = [];
    for (var i = 0; i < queue.length; ++i) {
        var s = queue[i];
        this.__moveTo(s.x, s.y, s.pressure);
    }
};

Device.prototype.endStroke = function () {
    //--
    if (!this.recorder.active) {
        return;
    }
    this.__drawQueued();                                // the last frame and the end dab upload together
    this.drawPoint(this.prevCoords.x, this.prevCoords.y, this.prevBrushSize, this.prevOpacity, this.prevCoords.depth);
    this.__flushFrame();

    //--
    this.__sinkEnd(true);
    this.__commitStroke();

    //--
    // only a clean (Clean brush, a new brush colour, auto clean) turns the button off: a stroke's reload
    // never cleans the brush. Auto clean cleans it at the next stroke's first dab, like Clean brush, without
    // being a Clean brush of the painter's (a recording does not show one after each stroke).
    if (this.paintTool == PaintTool.BRUSH) {
        if (this.autoClean) {
            this.resetBrushColor = true;
            app.cleanBrushTool.isDirty(false);
        } else if (this.strokePicked) {
            app.cleanBrushTool.isDirty(true);
        }
    }
};

Device.prototype.drawImage = function (url, onDone) {
    //--
    var that = this;

    var img = new Image();
    img.onerror = function () {
        if (onDone) onDone(false);
    };
    img.onload = function () {
        //--
        var dstWidth  = that.canvasWidth;
        var dstHeight = that.canvasHeight;

        //--
        var scaleX = dstWidth / img.width;
        var scaleY = dstHeight / img.height;
        var scale  = Math.min(scaleX, scaleY);
        var width  = Math.round(img.width * scale);
        var height = Math.round(img.height * scale);
        var x0 = (dstWidth - width) >> 1;
        var y0 = (dstHeight - height) >> 1;

        //--
        var canvas  = document.createElement('canvas');
        var context = canvas.getContext('2d');
        canvas.width  = width;
        canvas.height = height;
        context.drawImage(img, 0, 0, width, height);
        var srcImgData = context.getImageData(0, 0, width, height);
        if (onDone) onDone(true);

        //--
        // ImageData is straight alpha; layer buffers are premultiplied
        var srcPixels = srcImgData.data;
        var colorBuffer = new Uint32Array(dstWidth * dstHeight);
        for (var y = 0; y < height; ++y) {
            //--
            var srcRow = y * width;
            var dstRow = x0 + (y + y0) * dstWidth;
            //--
            for (var x = 0; x < width; ++x) {
                //--
                var srcIndex = (x + srcRow) * 4;
                var colorR = srcPixels[srcIndex + 0];
                var colorG = srcPixels[srcIndex + 1];
                var colorB = srcPixels[srcIndex + 2];
                var colorA = srcPixels[srcIndex + 3];
                if (colorA != 255) {
                    colorR = (colorR * colorA * 257 + 0x8080) >>> 16;
                    colorG = (colorG * colorA * 257 + 0x8080) >>> 16;
                    colorB = (colorB * colorA * 257 + 0x8080) >>> 16;
                }
                colorBuffer[x + dstRow] = (colorA << 24) | (colorB << 16) | (colorG << 8) | colorR;
            }
        }

        //--
        // a new layer: never overwrites (or bypasses the lock of) existing work; undo removes it
        if (!that.layerPanel.canAddLayer()) {
            return;
        }
        that.layerPanel.newLayer(0x10000, BlendMode.NORMAL, true, false, colorBuffer, true);
        that.present(0, 0, dstWidth, dstHeight);
        that.isCanvasDirty = true;
    };

    img.src = url;
};

// A stroke segment may write [x0, x1) × [y0, y1) of the active layer: its tiles become candidates for
// the undo record and occupied for the compositor (before present() composites them).
Device.prototype.__markStroke = function (x0, y0, x1, y1) {
    //--
    this.recorder.mark(x0, y0, x1, y1);
    var layer = this.recorder.layer;
    if (layer && layer.tiles) {
        markOccupancy(layer.tiles, this.canvasWidth, x0, y0, x1, y1);
    }
};

Device.prototype.__commitStroke = function () {
    //--
    this.__settleTip();
    var record = this.recorder.end();
    if (record) {
        if (this.painters.current === this.painters.local && !this.painters.sink) {
            this.history.addLayerDraw(record);      // in a shared session, undo is the session's
        }
        this.doc.layerChanged(record.layer, 'pixels');
    }

    //--
    this.isCanvasDirty = true;
    return record;
};

// A shaped tip's footprint turned back to TIP_DOWN as its stroke ends, so that the next stroke starts
// from it (and its stroke state, __footprint, holds it so).
Device.prototype.__settleTip = function () {
    //--
    var ts = this.prevCoords.tip, last = ts.last;
    ts.last = null;
    if (last !== null && last.angle != TIP_DOWN && this.cbrushSize == last.size) {
        var w = last.size + 1;
        resampleTip(this.cbrushBufferP, w, tipEntry(last.tip, last.size, TIP_DOWN).mask, this.cbrushBufferP, w, last.mask,
                    this.maxBrushSize + 1, 3, ((TIP_DOWN - last.angle + 96) & 63) - 32);
    }
};

// Aborts the current stroke: its pixels and the brush pickup state return to how they were at
// beginStroke, and nothing is recorded (a touch stroke that turns into a pinch).
Device.prototype.cancelStroke = function () {
    //--
    if (!this.recorder.active) {
        return;
    }
    if (this.frameRequest) {
        (window.cancelAnimationFrame || clearTimeout)(this.frameRequest);
        this.frameRequest = 0;
    }
    this.sampleQueue = [];
    for (var f = 0; f < this.frameTiles.length; ++f) {
        this.frameMarks[this.frameTiles[f]] = 0;
    }
    this.frameTiles = [];
    this.__cancelCore();
    // after the restore: the sink may apply numbered strokes that waited for this one (collab/sync.js)
    if (this.painters.sinking) {
        this.painters.sinking = false;
        this.painters.sink.cancel();
    }
};

// Restores the current stroke's pixels and the brush pickup state, and presents the restored tiles.
Device.prototype.__cancelCore = function () {
    //--
    var layer = this.recorder.layer;
    var tiles = this.recorder.cancel();

    //--
    var pickup = this.pickup;
    this.cbrushBuffer.set(pickup.cbrushBuffer);
    this.cbrushBufferP.set(pickup.cbrushBufferP);
    this.knifeBuffer.set(pickup.knifeBuffer);
    this.knifeBufferP.set(pickup.knifeBufferP);
    this.cbrushSize = pickup.cbrushSize;
    this.knifeSize = pickup.knifeSize;
    this.last_x = pickup.last_x;
    this.last_y = pickup.last_y;
    this.last_frac = pickup.last_frac;
    this.last_brushSize = pickup.last_brushSize;
    this.resetBrushColor = pickup.resetBrushColor;
    this.isStrokeStart = false;
    this.prevCoords.tip.last = null;

    //--
    for (var i = 0; i < tiles.length; ++i) {
        var t = tiles[i];
        this.present(t.x, t.y, t.x + t.w, t.y + t.h);
    }
    if (tiles.length) {
        this.doc.layerChanged(layer, 'pixels');
    }
};


//--------------------------------------------------------------------------------------------------
// Painter contexts and stroke events (collaborative painting)

// The local painter's stroke settings, as a stroke begins (see StrokeEvent.STATE).
Device.prototype.__strokeState = function () {
    //--
    // The brush footprint, so that a replay starts from the same brush (cbrushBufferP holds the corner
    // written last, what the next stroke picks up from). A brush to be cleaned (a new colour, Clean) is
    // cleaned whole at the first sample, before any dab, and the clean is sent (StrokeEvent.CLEAN): its
    // footprint would be replaced unread, so none is sent.
    var fp = (this.paintTool == PaintTool.BRUSH && this.resetBrushColor) ? null : this.__footprint();
    var t = this.texture;
    return { tool: this.paintTool, color: this.brushColor, pencilColor: this.pencilColor, mixing: (this.mixing == 'light') ? 1 : 0,
             blending: this.blending, grain: t ? t.grain : 0, edge: t ? t.edge : 0, tip: t ? t.tip : 0, knifePickup: this.knifePickup,
             dabSpacing: this.dabSpacing, brushSize: this.cbrushSize, brushFootprint: fp };
};

// A copy of the brush footprint's (cbrushSize + 1)² cells in use, rows packed.
Device.prototype.__footprint = function () {
    //--
    var n = this.cbrushSize + 1, stride = this.maxBrushSize + 1;
    var fp = new Float32Array(n * n * 3);
    for (var r = 0; r < n; ++r) {
        fp.set(this.cbrushBufferP.subarray(r * stride * 3, (r * stride + n) * 3), r * n * 3);
    }
    return fp;
};

Device.prototype.__sinkState = function () {
    //--
    if (this.painters.sinking && this.painters.current === this.painters.local) {
        var t = this.texture;
        this.painters.sink.events([StrokeEvent.STATE, this.paintTool, this.brushColor, (this.mixing == 'light') ? 1 : 0, this.blending,
                                   this.pencilColor, t ? t.grain : 0, t ? t.edge : 0, t ? t.tip : 0]);
    }
};

Device.prototype.__sinkEnd = function (endDab) {
    //--
    if (this.painters.sinking) {
        this.painters.sinking = false;
        this.painters.sink.end(endDab);
    }
};

// Another painter's brush and stroke state, for a painter whose brush buffers were made for
// `maxBrushSize` (their screen's) on this canvas. Its brush starts as freshly made: callers set the
// footprint with importBrushState when it must match the painter's own.
Device.prototype.createStrokeContext = function (maxBrushSize) {
    //--
    var ctx = {};
    var w = this.canvasWidth, h = this.canvasHeight;
    if (maxBrushSize == this.__localField('maxBrushSize')) {
        ctx.brushBuffers = this.__localField('brushBuffers');       // read-only: shared
        ctx.brushSpans = this.__localField('brushSpans');
    } else {
        ctx.brushBuffers = new Array(maxBrushSize);
        ctx.brushSpans = new Array(maxBrushSize + 1);
        for (var i = 0; i < maxBrushSize; ++i) {
            ctx.brushBuffers[i] = this.createBrushBuffer(i+1);
            ctx.brushSpans[i+1] = coverageSpans(ctx.brushBuffers[i], i+2);
        }
    }
    var cells = (maxBrushSize+1) * (maxBrushSize+1);
    ctx.maxBrushSize = maxBrushSize;
    ctx.cbrushBuffer = new Float32Array(cells * 3);
    ctx.cbrushBufferP = new Float32Array(cells * 3);
    ctx.knifeBuffer = new Float32Array(cells * 4);
    ctx.knifeBufferP = new Float32Array(cells * 4);
    ctx.pickup = {
        cbrushBuffer:  new Float32Array(cells * 3),
        cbrushBufferP: new Float32Array(cells * 3),
        knifeBuffer:   new Float32Array(cells * 4),
        knifeBufferP:  new Float32Array(cells * 4),
        cbrushSize: 0, knifeSize: 0,
        last_x: 0, last_y: 0, last_frac: 0, last_brushSize: 0, resetBrushColor: false
    };
    ctx.stencilBuffer = new Uint32Array(((w + 31) >> 5) * h);
    ctx.stagingBuffer = new Uint32Array(w * h);
    ctx.aaBuffer = new Uint16Array(w * h);
    ctx.recorder = new StrokeRecorder();
    ctx.recorder.bind(w, h, ctx.stencilBuffer, ctx.stagingBuffer);
    ctx.paintTool = PaintTool.BRUSH;
    ctx.__draw = this.__drawBrush;
    ctx.brushColor = 0;
    ctx.pencilColor = 0;
    ctx.texture = null;
    ctx.mixing = 'paint';
    ctx.__mix = mixPaintF;
    ctx.blending = Globals.DEFAULT_BLENDING;
    ctx.blendWeights = blendWeights(ctx.blending, maxBrushSize);
    ctx.knifePickup = KNIFE_PICKUP;
    ctx.dabSpacing = true;
    ctx.cbrushSize = 0;
    ctx.knifeSize = 0;
    ctx.last_x = 0;
    ctx.last_y = 0;
    ctx.last_frac = 0;
    ctx.last_brushSize = 0;
    ctx.resetBrushColor = false;
    ctx.strokePicked = false;
    ctx.prevCoords = {x: 0, y: 0, depth: 0x8000, tip: { ax: 0, ay: 0, angle: -1, last: null }, grain: newDabGrain()};
    ctx.prevBrushSize = 0;
    ctx.prevOpacity = 0;
    ctx.dabCarry = 0;
    ctx.dabDirection = null;
    ctx.isStrokeStart = false;
    ctx.strokePen = false;
    ctx.penPressure = 0;
    ctx.remoteLayer = null;     // not a swapped field: remote* calls read it on the context
    return ctx;
};

// A field of the local painter's state, wherever it is (the device, or the local context while
// another painter's is swapped in).
Device.prototype.__localField = function (name) {
    //--
    return (this.painters.current === this.painters.local) ? this[name] : this.painters.local[name];
};

// Swaps `ctx`'s fields into the device; returns the context that was swapped in before.
Device.prototype.__swapIn = function (ctx) {
    //--
    var cur = this.painters.current;
    if (cur !== ctx) {
        for (var i = 0; i < CONTEXT_FIELDS.length; ++i) {
            var f = CONTEXT_FIELDS[i];
            cur[f] = this[f];
            this[f] = ctx[f];
        }
        this.painters.current = ctx;
    }
    return cur;
};

// Runs fn with `ctx`'s painter state in the device (the local painter's when ctx is localContext).
Device.prototype.withContext = function (ctx, fn) {
    //--
    var prev = this.__swapIn(ctx);
    try {
        return fn.call(this);
    } finally {
        this.__swapIn(prev);
    }
};

// The brush state that carries from one stroke to the next: the brush footprint's colours (the
// corner in use) and its size. The knife starts each stroke empty.
Device.prototype.exportBrushState = function (ctx) {
    //--
    return this.withContext(ctx, function () {
        return { cbrushSize: this.cbrushSize, footprint: this.__footprint() };
    });
};

Device.prototype.importBrushState = function (ctx, state) {
    //--
    this.withContext(ctx, function () {
        var n = state.cbrushSize + 1, stride = this.maxBrushSize + 1;
        for (var r = 0; r < n; ++r) {
            this.cbrushBufferP.set(state.footprint.subarray(r * n * 3, (r + 1) * n * 3), r * stride * 3);
        }
        this.cbrushSize = state.cbrushSize;
    });
};

// Another painter's stroke, as it arrives: begin, then events (any number of calls), then end or
// cancel. `state` is StrokeEvent.STATE's fields as an object (see __strokeState); the stroke paints
// `layer` whichever layer is active here.
Device.prototype.remoteBegin = function (ctx, state, layer) {
    //--
    this.withContext(ctx, function () {
        if (this.recorder.active) {
            this.__commitStroke();
        }
        this.__applyState(state.tool, state.color, state.mixing, state.blending, state.pencilColor, state.grain, state.edge, state.tip);
        this.knifePickup = state.knifePickup;
        this.dabSpacing = state.dabSpacing;
        // the brush as the stroke began (none: it is cleaned at the first sample)
        if (state.brushFootprint) {
            var n = state.brushSize + 1, stride = this.maxBrushSize + 1;
            for (var r = 0; r < n; ++r)
                this.cbrushBufferP.set(state.brushFootprint.subarray(r * n * 3, (r + 1) * n * 3), r * stride * 3);
            this.cbrushSize = state.brushSize;
        }
    });
    ctx.remoteLayer = layer;                            // its layer until its first sample places the brush
};

Device.prototype.__applyState = function (tool, color, mixing, blending, pencilColor, grain, edge, tip) {
    //--
    this.paintTool = tool;
    this.__useTool(tool, { grain: grain, edge: edge, tip: tip });
    this.brushColor = color;
    this.pencilColor = pencilColor;
    this.mixing = mixing ? 'light' : 'paint';
    this.__mix = mixing ? mixLightF : mixPaintF;
    this.__useBlending(blending);
};

Device.prototype.remoteEvents = function (ctx, events) {
    //--
    var layer = this.withContext(ctx, function () {
        for (var i = 0; i < events.length;) {
            switch (events[i]) {
            case StrokeEvent.SAMPLE:
                if (ctx.remoteLayer) {
                    this.__beginAt(events[i+1], events[i+2], events[i+3], events[i+4], events[i+5], ctx.remoteLayer);
                    ctx.remoteLayer = null;
                } else if (this.recorder.active) {
                    this.drawLine(events[i+1], events[i+2], events[i+3], events[i+4], events[i+5]);
                }
                i += 6;
                break;
            case StrokeEvent.CLEAN:
                this.__cleanBrush(events[i+1]);
                i += 2;
                break;
            case StrokeEvent.STATE:
                this.__applyState(events[i+1], events[i+2], events[i+3], events[i+4], events[i+5], events[i+6], events[i+7], events[i+8]);
                i += 9;
                break;
            default:
                throw new Error('remoteEvents: unknown stroke event ' + events[i]);
            }
        }
        return this.recorder.layer;
    });
    this.__flushRemote(layer);
};

// Ends another painter's stroke (with its end dab, as a lifted pointer gives); returns the stroke's
// tile record, or null when it changed nothing.
Device.prototype.remoteEnd = function (ctx, endDab) {
    //--
    var layer = null;
    ctx.remoteLayer = null;
    var record = this.withContext(ctx, function () {
        if (!this.recorder.active) {
            return null;
        }
        layer = this.recorder.layer;
        if (endDab) {
            this.drawPoint(this.prevCoords.x, this.prevCoords.y, this.prevBrushSize, this.prevOpacity, this.prevCoords.depth);
        }
        return this.__commitStroke();
    });
    this.__flushRemote(layer);
    return record;
};

Device.prototype.remoteCancel = function (ctx) {
    //--
    ctx.remoteLayer = null;
    this.withContext(ctx, function () {
        if (this.recorder.active) {
            if (this.layers.indexOf(this.recorder.layer) < this.activeLayerIndex) {
                this.backBufferValid = false;               // the back buffer caches the layer's old pixels
            }
            this.__cancelCore();
        }
    });
};

// A whole stroke of another painter: {state, layer, events, endDab}; returns its tile record.
Device.prototype.replayStroke = function (ctx, stroke) {
    //--
    this.remoteBegin(ctx, stroke.state, stroke.layer);
    this.remoteEvents(ctx, stroke.events);
    return this.remoteEnd(ctx, stroke.endDab);
};

// Shows what another painter drew: their layer may lie below the active one, whose composite the
// back buffer caches.
Device.prototype.__flushRemote = function (layer) {
    //--
    var index = layer ? this.layers.indexOf(layer) : -1;
    if (index >= 0 && index < this.activeLayerIndex && this.backBufferValid) {
        var tilesX = (this.canvasWidth + 31) >> 5, back = this.backBuffer, bg = this.bgColor;
        for (var i = 0; i < this.frameTiles.length; ++i) {
            var t = this.frameTiles[i];
            var x0 = (t % tilesX) << 5, y0 = ((t / tilesX) | 0) << 5;
            var x1 = Math.min(x0 + 32, this.canvasWidth), y1 = Math.min(y0 + 32, this.canvasHeight);
            for (var y = y0; y < y1; ++y) {
                back.fill(bg, y * this.canvasWidth + x0, y * this.canvasWidth + x1);
            }
            composite(this.layers, 0, this.activeLayerIndex, back, back, this.canvasWidth, x0, y0, x1, y1);
        }
    }
    this.__flushFrame();
};

Device.prototype.openEyeDropper = function (touchPos) {
    //--
    this.eyeDropperTimeoutID = null;
    this.cancelStroke();                            // the press began a stroke; picking a colour leaves no trace
    this.eyeDropper.open(true);
    this.eyeDropper.bind(this, touchPos);
};

Device.prototype.toCanvasCoords = function (pageX, pageY) {
    //--
    if (this.positionChanged) {
        this.screenToCanvas = utils.matrix.fromElement(this.canvas).inverse();
        this.screenToCanvas = this.screenToCanvas.multiply(utils.matrix.translation(0.5, 0.5));
        //console.log("transform="+this.screenToCanvas.toStr());
        this.positionChanged = false;
    }
    return this.screenToCanvas.transformPoint(pageX, pageY);
};

// A second finger turns a one-finger touch into a pinch when it lands within PINCH_HANDOFF_MS, while
// the stroke is still shorter than PINCH_SHORT_PX, or when within PINCH_PROBE_MS the new finger moves
// and the fingers spread or close, both by more than PINCH_SPREAD_PX (the partial stroke is undone).
// A finger that rests while the other paints is not a pinch.
var PINCH_HANDOFF_MS = 250;
var PINCH_SHORT_PX   = 8;
var PINCH_SPREAD_PX  = 12;
var PINCH_PROBE_MS   = 150;

Device.prototype.onTouch = function (event) {
    //--
    var that = this;

    //--
    if (this.eyeDropperTimeoutID) {
        clearTimeout(this.eyeDropperTimeoutID);
        this.eyeDropperTimeoutID = null;
    }

    //--
    switch (event.etype) {
    case TouchEvent.START:
        if (event.rebaseline) {
            this.__onRebaseline(event);
            return;
        }
        //--
        var touchPos = event.touches[0];
        this.gestureTouch = (event.pointerType == 'touch');
        this.gestureTime = event.timeStamp;
        this.gestureStart = {x: touchPos.pageX, y: touchPos.pageY};
        this.gestureEnded = false;
        this.pinchProbe = null;
        //--
        if (this.handTool.enabled) {
            this.handTool.bind(this);
            this.handTool.onTouch(event);
            return;
        }
        //--
        if (this.eyeDropper.enabled) {
            this.eyeDropper.bind(this, touchPos);
            return;
        }
        //--
        if (this.isLayerWriteEnabled) {
            this.beginStroke(touchPos.pageX, touchPos.pageY, touchPos.force, event.pointerType);
        }
        //--
        // the long-press eyedropper is a finger's: a mouse or pen held still before a stroke is a hesitation
        // (they have the eyedropper tool); a long press beside the canvas would pick black
        if (event.pointerType == 'touch' && event.target === this.canvas) {
            this.eyeDropperTimeoutID = setTimeout(function () { that.openEyeDropper(touchPos); },
                                                  Globals.EYEDROPPER_TIMEOUT);
        }
        break;
    case TouchEvent.MOVE:
        //--
        if (this.pinchProbe && this.__probePinch(event)) {
            return;
        }
        if (!this.gestureEnded && this.recorder.active) {
            this.__queueSamples(event.samples);
        }
        break;
    case TouchEvent.END:
        //--
        this.endStroke();
        break;
    case TouchEvent.CANCEL:
        //--
        if (this.recorder.active) {
            if (event.discard) {
                this.cancelStroke();        // a palm, superseded by the pen
            } else {
                this.endStroke();
            }
        }
        break;
    }
};

// A pointer joined or left the gesture.
Device.prototype.__onRebaseline = function (event) {
    //--
    if (this.gestureEnded) {
        return;
    }
    this.pinchProbe = null;
    if (event.touches.length == 2 && this.gestureTouch && !event.primaryChanged) {
        var p = event.touches[0];
        var moved = utils.distance(this.gestureStart.x, this.gestureStart.y, p.pageX, p.pageY);
        if ((event.timeStamp - this.gestureTime) < PINCH_HANDOFF_MS || moved < PINCH_SHORT_PX) {
            this.__startPinch(event);
            return;
        }
        var q = event.touches[1];
        this.pinchProbe = {time: event.timeStamp, distance: this.__fingerDistance(event.touches), x: q.pageX, y: q.pageY};
    }
    if (event.primaryChanged && this.recorder.active) {
        // the painting finger lifted while another stays down: the stroke ends here
        this.endStroke();
        this.gestureEnded = true;
    }
};

Device.prototype.__fingerDistance = function (touches) {
    //--
    return utils.distance(touches[0].pageX, touches[0].pageY, touches[1].pageX, touches[1].pageY);
};

Device.prototype.__startPinch = function (event) {
    //--
    this.pinchProbe = null;
    this.cancelStroke();
    this.handTool.bind(this, {transient: true});
    this.handTool.onTouch(event);
};

// A late second finger: true once it moves into a pinch, which then takes over.
Device.prototype.__probePinch = function (event) {
    //--
    var probe = this.pinchProbe, touches = event.touches;
    if (event.timeStamp - probe.time > PINCH_PROBE_MS || touches.length < 2) {
        this.pinchProbe = null;
        return false;
    }
    if (utils.distance(probe.x, probe.y, touches[1].pageX, touches[1].pageY) <= PINCH_SPREAD_PX
     || Math.abs(this.__fingerDistance(touches) - probe.distance) <= PINCH_SPREAD_PX) {
        return false;
    }
    this.__startPinch({etype: TouchEvent.START, touches: event.touches, timeStamp: event.timeStamp,
                       stopPropagation: function () {}});
    return true;
};

// Wheel and trackpad: scrolling pans (Shift: horizontally), Ctrl/Cmd zooms (a trackpad pinch arrives
// as Ctrl+wheel), R rotates; with the hand tool the wheel zooms. A wheel notch zooms by WHEEL_ZOOM.
var WHEEL_ZOOM = 1.1;

Device.prototype.__onWheel = function (event) {
    //--
    var onCanvas = (event.target === this.canvas) || (event.target === this.stage);
    var zoom = event.ctrlKey || event.metaKey;          // Chrome/Firefox send trackpad pinch as ctrl+wheel
    if (zoom) {
        event.preventDefault();                         // never zoom the page
    }
    if (!onCanvas || !this.canvasWidth) {
        return;
    }
    event.preventDefault();
    var unit = (event.deltaMode == 1) ? 16 : (event.deltaMode == 2) ? window.innerHeight : 1;
    var dx = event.deltaX * unit, dy = event.deltaY * unit;
    if (this.handTool.rotateKey) {
        this.handTool.transformAt(this, event.clientX, event.clientY, 1, ((dy > 0) ? -1 : 1) * (Math.PI / 36));
    } else if (zoom || this.handTool.enabled) {
        this.handTool.transformAt(this, event.clientX, event.clientY, wheelZoom(event, dy), 0);
    } else {
        if (event.shiftKey && !dx) {
            dx = dy; dy = 0;
        }
        var t = this.cvTransform;
        this.setView({tx: t.tx - dx, ty: t.ty - dy, s: t.s, r: t.r});
    }
};

// A mouse wheel notch (100 px, 3 lines or a page) zooms by WHEEL_ZOOM; trackpad pinch deltas are
// small and continuous, with Chrome's scale = exp(-deltaY / 100), so they follow the fingers.
function wheelZoom(event, dy) {
    //--
    var notches = (event.deltaMode == 1) ? event.deltaY / 3
                : (event.deltaMode == 2) ? event.deltaY
                : (Math.abs(dy) >= 50 && Number.isInteger(dy)) ? dy / 100 : 0;
    return notches ? Math.pow(WHEEL_ZOOM, -notches) : Math.exp(-dy / 100);
}

// Safari trackpad pinch/rotate.
Device.prototype.__onGesture = function (event) {
    //--
    event.preventDefault();
    if (event.type == 'gesturestart') {
        this.gestureScale = 1;
        this.gestureRotation = 0;
        return;
    }
    var k = event.scale / this.gestureScale;
    var a = (event.rotation - this.gestureRotation) * (Math.PI / 180);
    this.gestureScale = event.scale;
    this.gestureRotation = event.rotation;
    this.handTool.transformAt(this, event.clientX, event.clientY, k, a);
};

Device.prototype.updateTransform = function (cvTransform) {
    //--
    var rot_deg = cvTransform.r * (180 / Math.PI);
    var transform = "translate(" + cvTransform.tx + "px," + cvTransform.ty + "px) " +
                    "scale(" + cvTransform.s + "," + cvTransform.s + ") " +
                    "rotate(" + rot_deg + "deg)";
    //console.log(transform);
    this.canvas.style.webkitTransform = transform;
    //--
    this.cvTransform = cvTransform;
    this.positionChanged = true;
    // any transform but the automatic fit is the user's view (hand tool, wheel, gestures)
    this.viewIsFit = !!this.__fitting;
    this.__showViewInfo();
    this.__refadeRelief();
};

// The zoom and angle of a user's view, on a button that returns to the fit.
Device.prototype.__showViewInfo = function () {
    //--
    var info = this.viewInfo;
    if (!info) {
        return;
    }
    info.hidden = this.viewIsFit;
    if (!this.viewIsFit) {
        var t = this.cvTransform, dpr = window.devicePixelRatio || 1;
        var deg = Math.round(((t.r * 180 / Math.PI) % 360 + 540) % 360 - 180);
        info.textContent = Math.round(t.s * dpr * 100) + '%' + (deg ? ' · ' + deg + '°' : '') + ' · Fit';
    }
};

export { Device, StrokeEvent };
