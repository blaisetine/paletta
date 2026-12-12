import { defineConfig } from 'vite';

// No build step is needed to run the app (native ES modules); `vite build` produces an optional bundle.
// The site is served unbundled, and sw.js precaches the unbundled files: the bundle gets no offline support.
export default defineConfig({ server: { host: '127.0.0.1' }, build: { outDir: 'dist' } });
