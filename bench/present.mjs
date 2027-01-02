// Full-present cost in the real app, in Chromium: what a present of the whole canvas blocks for (composite, the
// paper's relief on what is lit at once, the upload) and with its lighting finished, the same for a relight (a
// change of the texture alone), and the relief kernel alone, per canvas pixel.
//   node bench/present.mjs [WxH] [dpr] [--throttle N] [--surface canvas] [--texture 50] [--zoom fit|0.5|1] [--paint]
// --throttle slows the CPU N times (Chrome DevTools emulation), a rough stand-in for a tablet.
// --zoom: the view, in device pixels per canvas pixel (fit: the automatic fit, the canvas whole on the screen).
// --paint: every pixel painted over, opaque, in random colours (else a seventh, half covered): the relief's dearest case.
// The canvas may be larger than the app's limit: newProject is called directly.
/* global app */
import { chromium } from '@playwright/test';
import { spawn } from 'node:child_process';

const args = process.argv.slice(2);
const opt = (name, def) => { const i = args.indexOf(`--${name}`); return i >= 0 ? args.splice(i, 2)[1] : def; };
const throttle = Number(opt('throttle', 1));
const surface = opt('surface', 'canvas');
const texture = Number(opt('texture', 50));
const zoom = opt('zoom', 'fit');
const paint = args.includes('--paint') ? (args.splice(args.indexOf('--paint'), 1), true) : false;
const [W, H] = (args[0] || '2048x2048').split('x').map(Number);
const dpr = Number(args[1] || 1);
const server = spawn(process.execPath, ['e2e/static-server.js', '4176'], { stdio: 'ignore' });
await new Promise((r) => setTimeout(r, 500));
try {
    const browser = await chromium.launch();
    const page = await browser.newPage({ viewport: { width: 1024, height: 768 }, deviceScaleFactor: dpr, serviceWorkers: 'block' });
    await page.goto('http://127.0.0.1:4176/index.html');
    await page.waitForFunction(() => window.app && window.app.started);
    if (throttle > 1) await (await page.context().newCDPSession(page)).send('Emulation.setCPUThrottlingRate', { rate: throttle });
    const out = await page.evaluate(async ([W, H, surface, texture, zoom, paint]) => {
        const d = app.device;
        app.gallery.open();
        app.gallery.close();
        d.newProject(W, H, 0xffffffff, { surface, texture });
        for (let i = 0; i < 2; ++i) app.layerPanel.addLayer(false);
        let seed = 1;
        for (const l of d.layers) {
            const px = l.colorBuffer;
            for (let i = 0; i < px.length; i += paint ? 1 : 7) {
                seed = (seed * 1103515245 + 12345) & 0x7fffffff;
                px[i] = (paint ? 0xff000000 : 0x80000000) | (seed >>> 8);
            }
        }
        d.backBufferValid = false;
        if (zoom !== 'fit') {
            const s = Number(zoom) / devicePixelRatio, t = d.cvTransform;
            d.updateTransform({ tx: t.tx, ty: t.ty, s, r: 0 });
        }
        const settle = () => { if (d.settleDisplay) d.settleDisplay(); };
        const median = (a) => a.slice().sort((x, y) => x - y)[a.length >> 1];
        const idle = () => new Promise((r) => setTimeout(r, 50));
        const present = [], total = [], light = [], relight = [], relightTotal = [];
        d.present(0, 0, W, H); settle();                              // warm-up: tables, JIT
        for (let k = 0; k < 7; ++k) {
            await idle();
            const t0 = performance.now();
            d.present(0, 0, W, H);
            const t1 = performance.now();
            settle();
            const t2 = performance.now();
            present.push(t1 - t0); total.push(t2 - t0);
        }
        for (let k = 0; k < 7 && d.relight; ++k) {
            await idle();
            const t0 = performance.now();
            d.relight();
            const t1 = performance.now();
            settle();
            const t2 = performance.now();
            relight.push(t1 - t0); relightTotal.push(t2 - t0);
        }
        // the kernel alone over the whole display, each time on the composite (a pixel of the paper's colour or a
        // grey costs one lookup, another colour three, whatever its tone)
        const { composite } = await import('./js/rendering/composite.js');
        for (let k = 0; k < 7; ++k) {
            composite(d.layers, d.activeLayerIndex, d.layers.length, d.displayBuffer, d.backBuffer, W, 0, 0, W, H);
            const t0 = performance.now();
            d.__light(0, 0, W, H);
            light.push(performance.now() - t0);
        }
        d.present(0, 0, W, H); settle();
        return { present: median(present), total: median(total), light: median(light), zoom: d.cvTransform.s * devicePixelRatio,
                 relight: relight.length ? median(relight) : NaN, relightTotal: relight.length ? median(relightTotal) : NaN };
    }, [W, H, surface, texture, zoom, paint]);
    console.log(`canvas ${W}x${H} (${(W * H / 1e6).toFixed(1)} Mpx), dpr ${dpr}, cpu x${throttle}, ${surface} at ${texture} %, ` +
                `zoom ${(out.zoom * 100).toFixed(0)} %${paint ? ', painted over' : ''}; median of 7`);
    console.log(`full present blocks ${out.present.toFixed(1)} ms; with the lighting finished ${out.total.toFixed(1)} ms; ` +
                `relief kernel ${out.light.toFixed(1)} ms = ${(out.light * 1e6 / (W * H)).toFixed(2)} ns/px`);
    console.log(`relight blocks ${out.relight.toFixed(1)} ms; with the lighting finished ${out.relightTotal.toFixed(1)} ms`);
    await browser.close();
} finally {
    server.kill();
}
