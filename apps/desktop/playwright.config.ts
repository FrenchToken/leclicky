import { defineConfig } from '@playwright/test';

// Tier A runs with no OS permission; tier B (tests/e2e/tierB) needs Screen Recording + Accessibility.
export default defineConfig({
  testDir: 'tests/e2e',
  workers: 1,
  retries: 0,
  timeout: 60_000,
  fullyParallel: false,
  reporter: [['list']],
  outputDir: 'test-results',
  projects: [
    { name: 'tierA', testIgnore: ['**/tierB/**'] },
    { name: 'tierB', testDir: 'tests/e2e/tierB' },
  ],
});
