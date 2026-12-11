import { defineConfig, devices } from '@playwright/test';

/**
 * Browser workflows against a running console + API (see ../scripts/run-browser-tests.sh, which
 * starts both against a fresh, isolated test database). Uses the locally installed Google Chrome.
 */
export default defineConfig({
  testDir: './e2e',
  // screenshots.spec.ts only runs through scripts/capture-screenshots.sh (it needs a populated database)
  testIgnore: process.env.SCREENSHOT_DIR ? [] : ['**/screenshots.spec.ts'],
  fullyParallel: false,
  workers: 1,
  retries: 0,
  timeout: 60_000,
  reporter: [['list']],
  use: {
    baseURL: process.env.CONSOLE_URL ?? 'http://127.0.0.1:3300',
    channel: process.env.PW_CHANNEL ?? 'chrome',
    trace: 'retain-on-failure',
    screenshot: 'only-on-failure',
  },
  projects: [
    { name: 'desktop', use: { ...devices['Desktop Chrome'], channel: process.env.PW_CHANNEL ?? 'chrome', viewport: { width: 1440, height: 900 } } },
    { name: 'mobile', use: { ...devices['Pixel 7'], channel: process.env.PW_CHANNEL ?? 'chrome' }, grep: /@mobile/ },
  ],
});
