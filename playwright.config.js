import { defineConfig, devices } from '@playwright/test';

export default defineConfig({
  testDir: 'e2e',
  // service workers only where a spec asks for them (offline.spec.js): elsewhere they would serve cached files
  use: { baseURL: 'http://127.0.0.1:4173/', ...devices['Desktop Chrome'], serviceWorkers: 'block' },
  webServer: { command: 'node e2e/static-server.js 4173', url: 'http://127.0.0.1:4173/index.html', reuseExistingServer: false },
});
