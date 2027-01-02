// @ts-check
/* Copyright 2012, Blaise Tine. */

// The surfaces a painting is made on: paper or canvas. Each is one height field over a 256 × 256 tile,
// made by rendering/grain.js from the recipe here, and it gives two tables:
//   - the grain (grain.js): the heights' ranks, the tooth that grainy strokes catch. It reaches the layers'
//     pixels, so it is made with integer maths only: the same bytes on every engine.
//   - the relief (rendering/relief.js): a light over the finished composite, on its way to the screen, from
//     the heights' slopes. Display only: it never reaches a layer, a hash or a replay.
// The surface is the painting's (PaintDocument.paper), not the painter's: every painter's strokes and every
// replay catch the painting's own.
//
// The tile is repeated over the canvas, each band of 256 rows shifted sideways by the surface's stagger.
// Smooth is the original paper grain, byte for byte, with its 97 px stagger. The others wrap "sheared": their
// lattices continue across the tile's bottom edge shifted by their stagger, 96 px, a multiple of every cell
// and weave repeat, so that the band seams do not show even on a coarse surface.

/**
 * A surface's recipe: [kind, …] layers added into the height field (see grain.js):
 *   ['noise', cell, weight, seed]                smooth value noise of cells `cell` px wide
 *   ['weave', thread, weight, seed, irregular]   a plain weave of threads `thread` px wide, whose thicknesses
 *                                                vary by up to `irregular` 256ths
 * @typedef {['noise', number, number, number] | ['weave', number, number, number, number]} SurfaceLayer
 * @typedef {{id: string, name: string, stagger: number, tooth: number, relief: number, cavity: number,
 *            recipe: SurfaceLayer[] | null}} Surface
 * @typedef {{surface: string, texture: number}} Paper
 */

// tooth: how much of the tooth, in percent, the paint brushes catch at least (the grain they paint with is the
// larger of their preset's and this). relief: the steepness of its light (the RMS of its slopes, whatever its
// scale); cavity: how much darker its valleys look. recipe null: the original paper grain.
/** @type {ReadonlyArray<Surface>} */
const SURFACES = Object.freeze([
    { id: 'smooth', name: 'Smooth paper', stagger: 97, tooth: 0, relief: 0, cavity: 0, recipe: null },
    { id: 'canvas', name: 'Canvas', stagger: 96, tooth: 20, relief: 0.22, cavity: 0.06,
      recipe: [['weave', 8, 12, 11, 40], ['noise', 2, 2, 12], ['noise', 16, 4, 13]] },
    { id: 'linen', name: 'Fine linen', stagger: 96, tooth: 15, relief: 0.2, cavity: 0.05,
      recipe: [['weave', 4, 12, 21, 64], ['noise', 1, 1, 22], ['noise', 8, 2, 23]] },
    { id: 'coldpress', name: 'Cold-press', stagger: 96, tooth: 20, relief: 0.2, cavity: 0.06,
      recipe: [['noise', 16, 3, 31], ['noise', 8, 4, 32], ['noise', 4, 3, 33], ['noise', 2, 1, 34]] },
]);

/** @type {Map<string, Surface>} */
const BY_ID = new Map(SURFACES.map((s) => [s.id, s]));

/** The surface `id`, or undefined when there is none of that name. @param {string} id */
function findSurface(id) {
    return BY_ID.get(id);
}

/** The surface `id`; throws when there is none. @param {string} id @returns {Surface} */
function surfaceOf(id) {
    const s = BY_ID.get(id);
    if (!s) throw new Error('Unknown surface: ' + id);
    return s;
}

// What a new painting is made on (the New painting bar remembers the last surface chosen).
/** @type {Readonly<Paper>} */
const DEFAULT_PAPER = Object.freeze({ surface: 'canvas', texture: 50 });

/** A painting's paper as stored: a known surface and a whole texture percent. @param {any} p @returns {p is Paper} */
function isPaper(p) {
    return !!p && typeof p === 'object' && typeof p.surface === 'string' && BY_ID.has(p.surface) &&
           Number.isInteger(p.texture) && p.texture >= 0 && p.texture <= 100;
}

export { SURFACES, DEFAULT_PAPER, findSurface, surfaceOf, isPaper };
