// Runs bench/blend.bench.js inside real browsers through Playwright.
//   node bench/browser.mjs [chromium,webkit] [MODE,MODE...]
import { chromium, webkit } from '@playwright/test';
import { spawn } from 'node:child_process';

const engines = { chromium, webkit };
const names = (process.argv[2] || 'chromium').split(',');
const modes = process.argv[3] ? process.argv[3].split(',') : null;
const candidate = process.argv[4] || '../js/blendOps.js';   // kernel module to compare with Phase 0
const server = spawn(process.execPath, ['e2e/static-server.js', '4174'], { stdio: 'ignore' });
await new Promise((r) => setTimeout(r, 500));
try {
    for (const name of names) {
        let browser;
        try { browser = await engines[name].launch(); } catch (e) { console.log(`${name}: cannot launch (${e.message.split('\n')[0]})`); continue; }
        const page = await browser.newPage();
        await page.goto('http://127.0.0.1:4174/e2e/blank.html');
        const rows = await page.evaluate(async ([m, c]) => (await import('/bench/blend.bench.js')).run(m || undefined, c), [modes, candidate]);
        for (const r of rows) console.log(`${name.padEnd(8)} ${r.mode.padEnd(10)} ${r.layer.padEnd(7)} ${r.rect.padEnd(4)} phase0 ${String(r.phase0_ms).padStart(8)} new ${String(r.new_ms).padStart(8)} x${r.ratio}`);
        await browser.close();
    }
} finally {
    server.kill();
}
