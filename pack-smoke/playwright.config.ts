import { defineConfig, devices } from '@playwright/test';

export default defineConfig({
	testDir: './tests-browser',
	fullyParallel: false,
	workers: 1,
	timeout: 30_000,
	use: {
		baseURL: process.env.RASPUTIN_SMOKE_URL ?? 'http://127.0.0.1:4180',
		trace: 'off',
	},
	projects: [{ name: 'chromium', use: { ...devices['Desktop Chrome'] } }],
});
