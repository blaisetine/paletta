// Stroke cost in the real app, in Chromium: rasterization (the dab loop) against the frame flush
// (compositing and putImageData), per tool and brush size.
//   node bench/stroke.mjs [WxH] [dpr] [--throttle N] [--ground layers|flat|noise] [--mixing paint|light] [--tools brush,pencil,eraser,knife]
//                         [--texture grain,edge] [--tip 0|1|2|3] [--path zigzag|circle] [--surface smooth|canvas|linen|coldpress]
//                         [--preset round|flat|filbert|blender|detail|dry] [--opacity N]
// --throttle slows the CPU N times (Chrome DevTools emulation), a rough stand-in for a tablet.
// --ground: 'layers' paints over three translucent layers; 'flat' and 'noise' over an opaque
// ground of one colour or of random colours (every brush pickup is then a new colour pair).
// --texture: the brush's and pencil's grain and edge (percent); their presets' own when left out.
// --tip: the brush's and pencil's tip (rendering/brushMask.js Tip: 1 flat, 2 filbert, 3 side; 0 round).
// --surface: the painting's paper (rendering/surface.js), at texture 50; Smooth at texture 0 by default.
// --preset: the brush's preset (tools/presets.js), its values but the size; --opacity: the brush's stated opacity (percent).
// --path: a zig-zag (nearly straight runs), or circles of 400 px radius (a shaped tip turns all the time).
/* global app */
import { chromium } from '@playwright/test';
import { spawn } from 'node:child_process';

const args = process.argv.slice(2);
const opt = (name, def) => { const i = args.indexOf(`--${name}`); return i >= 0 ? args.splice(i, 2)[1] : def; };
const throttle = Number(opt('throttle', 1));
const ground = opt('ground', 'layers');
const mixing = opt('mixing', 'paint');
const tools = opt('tools', 'brush,pencil,eraser').split(',');
const texture = opt('texture', '');
const tip = Number(opt('tip', 0));
const path = opt('path', 'zigzag');
const surface = opt('surface', 'smooth');
const preset = opt('preset', '');
const opacity = Number(opt('opacity', 0));
const [W, H] = (args[0] || '2048x1536').split('x').map(Number);
const dpr = Number(args[1] || 2);
const server = spawn(process.execPath, ['e2e/static-server.js', '4175'], { stdio: 'ignore' });
await new Promise((r) => setTimeout(r, 500));
try {
    const browser = await chromium.launch();
    const page = await browser.newPage({ viewport: { width: 1024, height: 768 }, deviceScaleFactor: dpr, serviceWorkers: 'block' });
    await page.goto('http://127.0.0.1:4175/index.html');
    await page.waitForFunction(() => window.app && window.app.started);
    if (throttle > 1) await (await page.context().newCDPSession(page)).send('Emulation.setCPUThrottlingRate', { rate: throttle });
    const rows = await page.evaluate(([W, H, ground, mixing, tools, texture, tip, path, surface, preset, opacity]) => {
        const d = app.device;
        app.gallery.open();
        d.newProject(W, H, 0xffffff, { surface, texture: surface === 'smooth' ? 0 : 50 });
        if (preset) app.presets.select(0, preset);
        if (opacity) d.setBrushOpacity(opacity, 0);
        if (d.setMixing) d.setMixing(mixing);
        if (texture && d.setGrain) {
            const [grain, edge] = texture.split(',').map(Number);
            for (const tool of [0, 1]) { d.setGrain(tool, grain); d.setEdge(tool, edge); }
        }
        if (tip) for (const tool of [0, 1]) d.setTip(tool, tip);
        const layers = ground === 'layers' ? 3 : 1;
        for (let i = 0; i < layers; ++i) {
            app.layerPanel.addLayer(false);
            d.layers[d.activeLayerIndex].tiles.fill(1);
        }
        let seed = 1;
        const paintGround = () => {
            const px = d.layers[d.activeLayerIndex].colorBuffer;
            if (ground === 'layers') {
                for (let i = 0; i < layers; ++i) d.layers[d.layers.length - 1 - i].colorBuffer.fill(0x40204080 + i);
            } else if (ground === 'flat') {
                px.fill(0xff3060c0);
            } else {
                for (let i = 0; i < px.length; ++i) { seed = (seed * 1103515245 + 12345) & 0x7fffffff; px[i] = 0xff000000 | (seed >>> 7); }
            }
            d.backBufferValid = false;
        };
        let flushMs = 0;
        const rows = [];
        // a 3000 px zig-zag at 24 px per frame in 4 samples, mouse input (the stated size and opacity)
        function stroke(tool, size) {
            paintGround();
            d.setPaintTool(tool); d.setBrushSize(tool, size); d.cleanBrush();
            const s = d.cvTransform.s;
            let x = 100, y = 100, dx = 6, a = 0;
            if (path === 'circle') { x = W / 2 + 400; y = H / 2; }
            const frames = [];
            flushMs = 0;
            const toPage = (cx, cy) => [cx * s + d.cvTransform.tx, cy * s + d.cvTransform.ty];   // unrotated fit view
            d.beginStroke(...toPage(x, y), 0.5, 'mouse');
            for (let f = 0; f < 125; ++f) {
                const t0 = performance.now();
                for (let k = 0; k < 4; ++k) {
                    if (path === 'circle') {
                        a += 6 / 400;
                        x = W / 2 + 400 * Math.cos(a); y = H / 2 + 400 * Math.sin(a);
                    } else {
                        x += dx; y += 1.5;
                        if (x > W - 100 || x < 100) dx = -dx;
                    }
                    d.__moveTo(x, y, 0.5);
                }
                const t1 = performance.now();
                d.__flushFrame();
                frames.push(t1 - t0); flushMs += performance.now() - t1;
            }
            d.endStroke();
            const sorted = frames.slice().sort((a, b) => a - b);
            return { mean: frames.reduce((a, b) => a + b, 0) / frames.length, p95: sorted[Math.floor(frames.length * 0.95)],
                     max: sorted[sorted.length - 1], first: frames[0], flush: flushMs / frames.length };
        }
        for (const [tool, name] of [[0, 'brush'], [1, 'pencil'], [2, 'eraser'], [5, 'knife']]) {
            if (!tools.includes(name)) continue;
            for (const size of [4, 12, 32, 64]) {
                stroke(tool, size);                          // warm-up
                const runs = [0, 1, 2].map(() => stroke(tool, size)).sort((a, b) => a.mean - b.mean);
                const r = runs[1];
                rows.push({ tool: name, px: Math.ceil(size * devicePixelRatio), ...Object.fromEntries(Object.entries(r).map(([k, v]) => [k, +v.toFixed(3)])) });
            }
        }
        return rows;
    }, [W, H, ground, mixing, tools, texture, tip, path, surface, preset, opacity]);
    console.log(`canvas ${W}x${H}, dpr ${dpr}, ground ${ground}, mixing ${mixing}, cpu x${throttle}${texture ? ', texture ' + texture : ''}, ${surface}` +
                `${preset ? ', preset ' + preset : ''}${opacity ? ', opacity ' + opacity : ''}` +
                `${tip ? ', tip ' + tip : ''}, path ${path}; raster ms per frame of 24 px (median of 3 runs)`);
    for (const r of rows) {
        console.log(`${r.tool.padEnd(7)} ${String(r.px).padStart(4)} px  mean ${String(r.mean).padStart(8)}  p95 ${String(r.p95).padStart(8)}  max ${String(r.max).padStart(8)}  first ${String(r.first).padStart(8)}  flush ${String(r.flush).padStart(7)}`);
    }
    await browser.close();
} finally {
    server.kill();
}
