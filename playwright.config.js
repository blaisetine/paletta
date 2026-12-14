import { defineConfig, devices } from '@playwright/test';

export default defineConfig({
  testDir: 'e2e',
  // service workers only where a spec asks for them (offline.spec.js): elsewhere they would serve cached files
  use: { baseURL: 'http://127.0.0.1:4173/', serviceWorkers: 'block' },
  projects: [
    { name: 'chromium', use: { ...devices['Desktop Chrome'],
      // voice and camera tests (collab.spec.js): a fake microphone and camera, no permission prompt
      launchOptions: { args: ['--use-fake-device-for-media-stream', '--use-fake-ui-for-media-stream'] } } },
    // the engine of Safari on iPad: what must match across engines (collaborative painting replays strokes)
    { name: 'webkit', use: { ...devices['Desktop Safari'] }, testMatch: /determinism\.spec\.js/ },
  ],
  webServer: { command: 'node e2e/static-server.js 4173', url: 'http://127.0.0.1:4173/index.html', reuseExistingServer: false },
});
