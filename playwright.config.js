import { defineConfig, devices } from '@playwright/test';

export default defineConfig({
  testDir: 'e2e',
  use: { baseURL: 'http://127.0.0.1:4173/', ...devices['Desktop Chrome'] },
  webServer: { command: 'node e2e/static-server.js 4173', url: 'http://127.0.0.1:4173/index.html', reuseExistingServer: false },
});
