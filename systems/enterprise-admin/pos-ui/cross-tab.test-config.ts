import { defineConfig } from '@playwright/test';

// Own a loopback-only Vite process. All business HTTP is intercepted by the spec.
// Optionally set CROSS_TAB_CHROME to an already-installed Chrome executable.
const executablePath = process.env.CROSS_TAB_CHROME;
export default defineConfig({
  testDir: './e2e', testMatch: 'checkout-cross-tab.spec.ts', workers: 1, retries: 0,
  use: { baseURL: 'http://127.0.0.1:27673', headless: true,
    launchOptions: executablePath ? { executablePath } : {} },
  webServer: {
    command: 'npm run dev -- --config cross-tab.vite.config.mts --host 127.0.0.1 --port 27673 --strictPort',
    url: 'http://127.0.0.1:27673/', reuseExistingServer: false, timeout: 30000,
  },
});
