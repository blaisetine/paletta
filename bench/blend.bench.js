// Compositing benchmark: Phase 0 kernels against the current kernels behind composite() (the
// present path, which skips the tiles a layer leaves transparent).
//   node bench/blend.bench.js            (Node)
//   page.evaluate(() => import('/bench/blend.bench.js').then((m) => m.run()))   (a browser)
// Cases: a 2048×1536 present and dab-sized rects (64², 256²), on an opaque painted layer and on
// 90%-transparent ones (uncorrelated scatter, and stroke-like discs). Each timing is the median of RUNS runs, interleaved with
// the other kernel's, after a warm-up.

const W = 2048, H = 1536, RUNS = 21, WARMUP = 10;

function makeLayers() {
    let seed = 7;
    const rnd = (k) => { seed = (seed * 1103515245 + 12345) & 0x7fffffff; return seed % k; };
    const premul = (a) => ((a << 24) | (rnd(a + 1) << 16) | (rnd(a + 1) << 8) | rnd(a + 1)) >>> 0;
    const back = new Uint32Array(W * H), opaque = new Uint32Array(W * H);
    const scatter = new Uint32Array(W * H), strokes = new Uint32Array(W * H);
    for (let i = 0; i < W * H; i++) {
        back[i] = premul(255);
        opaque[i] = premul(255);
        scatter[i] = rnd(10) === 0 ? premul(rnd(256)) : 0;       // 10% of pixels, uncorrelated
    }
    let covered = 0;                                              // ~10% of pixels, in stroke-like discs
    while (covered < W * H / 10) {
        const cx = rnd(W), cy = rnd(H), r = 4 + rnd(28), a = 1 + rnd(255);
        for (let y = Math.max(cy - r, 0); y < Math.min(cy + r, H); y++) {
            for (let x = Math.max(cx - r, 0); x < Math.min(cx + r, W); x++) {
                if ((x - cx) ** 2 + (y - cy) ** 2 <= r * r && !strokes[x + y * W]) { strokes[x + y * W] = premul(a); covered++; }
            }
        }
    }
    return { back, opaque, scatter, strokes };
}

function median(a) {
    const s = a.slice().sort((x, y) => x - y);
    return s[s.length >> 1];
}

// Times two kernels on the same case with their runs interleaved, so that load drift on a busy
// machine affects both alike. Returns the median ms per call of each.
function timePair(fa, fb, out, back, layer, rect) {
    const [x0, y0, x1, y1] = rect;
    const reps = Math.max(1, Math.round((W * H) / ((x1 - x0) * (y1 - y0)) / 4));   // ~¼ frame of pixels per run
    const once = (fn) => {
        const t0 = performance.now();
        for (let r = 0; r < reps; r++) fn(out, back, layer, 0xc000, W, x0, y0, x1, y1);
        return (performance.now() - t0) / reps;
    };
    for (let i = 0; i < WARMUP; i++) { once(fa); once(fb); }
    const ta = [], tb = [];
    for (let i = 0; i < RUNS; i++) {
        if (i & 1) { tb.push(once(fb)); ta.push(once(fa)); } else { ta.push(once(fa)); tb.push(once(fb)); }
    }
    return [median(ta), median(tb)];
}

export async function run(modes, candidate = '../js/blendOps.js') {
    const { BlendOps: Phase0 } = await import('../tests/fixtures/blendOps.phase0.js');
    const { BlendOps, BlendMode } = await import(candidate);
    const { composite } = await import('../js/composite.js');
    const { computeOccupancy } = await import('../js/tileUndo.js');
    const oldOps = new Phase0(); oldOps.init();
    const newOps = new BlendOps(); newOps.init();
    const { back, opaque, scatter, strokes } = makeLayers();
    const out = new Uint32Array(W * H);
    const occupancy = new Map([opaque, scatter, strokes].map((l) => [l, computeOccupancy(l, W, H)]));
    const rects = { full: [0, 0, W, H], r256: [800, 600, 1056, 856], r64: [1000, 700, 1064, 764] };
    const rows = [];
    for (const name of modes || Object.keys(BlendMode).filter((k) => k !== 'MAXVALUE')) {
        const m = BlendMode[name];
        for (const [layerName, layer] of [['opaque', opaque], ['scatter', scatter], ['strokes', strokes]]) {
            for (const [rectName, rect] of Object.entries(rects)) {
                // the present path: Phase 0 blended the layer over the rect; now composite() blends it on
                // the tiles its occupancy map marks
                const blend = newOps.getBlendFunction(m), tiles = occupancy.get(layer);
                const viaComposite = (o, bk, src, O, w, x0, y0, x1, y1) =>
                    composite([{ visible: true, opacity: O, colorBuffer: src, blend, tiles }], 0, 1, o, bk, w, x0, y0, x1, y1);
                const [a, b] = timePair(oldOps.getBlendFunction(m), viaComposite, out, back, layer, rect);
                rows.push({ mode: name, layer: layerName, rect: rectName, phase0_ms: +a.toFixed(4), new_ms: +b.toFixed(4), ratio: +(b / a).toFixed(3) });
            }
        }
    }
    return rows;
}

if (typeof process !== 'undefined' && process.argv && import.meta.url === `file://${process.argv[1]}`) {
    globalThis.window = globalThis;
    const rows = await run(process.argv[2] ? process.argv[2].split(',') : undefined);
    for (const r of rows) console.log(`${r.mode.padEnd(10)} ${r.layer.padEnd(7)} ${r.rect.padEnd(4)} phase0 ${String(r.phase0_ms).padStart(8)} ms  new ${String(r.new_ms).padStart(8)} ms  x${r.ratio}`);
}
