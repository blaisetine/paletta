// Stroke cost in the real app, in Chromium: rasterization (the dab loop) against the frame flush
// (compositing and putImageData), per tool and brush size.
//   node bench/stroke.mjs [WxH] [dpr]
/* global app */
import { chromium } from '@playwright/test';
import { spawn } from 'node:child_process';

const [W, H] = (process.argv[2] || '2048x1536').split('x').map(Number);
const dpr = Number(process.argv[3] || 2);
const server = spawn(process.execPath, ['e2e/static-server.js', '4175'], { stdio: 'ignore' });
await new Promise((r) => setTimeout(r, 500));
try {
    const browser = await chromium.launch();
    const page = await browser.newPage({ viewport: { width: 1024, height: 768 }, deviceScaleFactor: dpr, serviceWorkers: 'block' });
    await page.goto('http://127.0.0.1:4175/index.html');
    await page.waitForFunction(() => window.app && window.app.started);
    const rows = await page.evaluate(([W, H]) => {
        const d = app.device;
        app.gallery.open();
        d.newProject(W, H, 0xffffff);
        for (let i = 0; i < 3; ++i) {                      // three painted layers above the background
            app.layerPanel.addLayer(false);
            const l = d.layers[d.activeLayerIndex]; l.colorBuffer.fill(0x40204080 + i); l.tiles.fill(1);
        }
        d.backBufferValid = false;
        let flushMs = 0, putMs = 0;
        const put = d.context.putImageData.bind(d.context);
        d.context.putImageData = (...a) => { const t = performance.now(); put(...a); putMs += performance.now() - t; };
        const rows = [];
        // a 3000 px zig-zag at 24 px per frame in 4 samples, pressure 0.5 (the stated size and opacity)
        function stroke(tool, size) {
            d.setPaintTool(tool); d.setBrushSize(tool, size); d.cleanBrush();
            const s = d.cvTransform.s;
            let x = 100, y = 100, dx = 6, rasterMs = 0;
            flushMs = putMs = 0;
            const toPage = (cx, cy) => [cx * s + d.cvTransform.tx, cy * s + d.cvTransform.ty];   // unrotated fit view
            d.beginStroke(...toPage(x, y), 0.5);
            for (let f = 0; f < 125; ++f) {
                const t0 = performance.now();
                for (let k = 0; k < 4; ++k) {
                    x += dx; y += 1.5;
                    if (x > W - 100 || x < 100) dx = -dx;
                    d.__moveTo(x, y, 0.5);
                }
                const t1 = performance.now();
                d.__flushFrame();
                rasterMs += t1 - t0; flushMs += performance.now() - t1;
            }
            d.endStroke();
            return { rasterMs, flushMs, putMs };
        }
        for (const [tool, name] of [[0, 'brush'], [1, 'pencil'], [2, 'eraser']]) {
            for (const size of [4, 12, 32, 64]) {
                stroke(tool, size);                          // warm-up
                const best = [0, 1, 2].map(() => stroke(tool, size)).sort((a, b) => a.rasterMs - b.rasterMs)[1];
                rows.push({ tool: name, px: Math.ceil(size * devicePixelRatio),
                            raster_ms_per_frame: +(best.rasterMs / 125).toFixed(3),
                            flush_ms_per_frame: +(best.flushMs / 125).toFixed(3),
                            put_ms_per_frame: +(best.putMs / 125).toFixed(3) });
            }
        }
        return rows;
    }, [W, H]);
    console.log(`canvas ${W}x${H}, dpr ${dpr}, 4 layers; per frame = 24 px of stroke (median of 3)`);
    for (const r of rows) console.log(`${r.tool.padEnd(7)} ${String(r.px).padStart(4)} px  raster ${String(r.raster_ms_per_frame).padStart(8)} ms  flush ${String(r.flush_ms_per_frame).padStart(7)} ms  (put ${r.put_ms_per_frame})`);
    await browser.close();
} finally {
    server.kill();
}
