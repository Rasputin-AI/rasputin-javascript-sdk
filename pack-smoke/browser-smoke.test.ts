import { afterAll, beforeAll, describe, expect, test } from 'bun:test';
import {
	existsSync,
	mkdirSync,
	mkdtempSync,
	readdirSync,
	readFileSync,
	rmSync,
	writeFileSync,
} from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { $ } from 'bun';

const sdkRoot = join(import.meta.dir, '..');
const browserDir = join(sdkRoot, 'packages/browser');
let workDir = '';
let packDir = '';
let tarball = '';

type NpmPackResult = {
	filename: string;
	files: Array<{ path: string }>;
};

beforeAll(async () => {
	packDir = mkdtempSync(join(tmpdir(), 'rasputin-browser-pack-'));
	workDir = mkdtempSync(join(tmpdir(), 'rasputin-browser-app-'));
	await $`bun ../../scripts/build-package.ts .`.cwd(browserDir);
	const output = await $`npm pack --json --pack-destination ${packDir}`.cwd(browserDir).text();
	const [result] = JSON.parse(output) as NpmPackResult[];
	if (!result?.filename.endsWith('.tgz')) throw new Error('npm pack produced no tarball');
	tarball = join(packDir, result.filename);

	writeFileSync(
		join(workDir, 'package.json'),
		JSON.stringify({
			name: 'browser-pack-smoke',
			private: true,
			type: 'module',
			scripts: { build: 'vite build' },
		}),
	);
	mkdirSync(join(workDir, 'src'), { recursive: true });
	writeFileSync(
		join(workDir, 'index.html'),
		`<!doctype html><html><body><script type="module" src="/src/main.ts"></script></body></html>`,
	);
	writeFileSync(
		join(workDir, 'src/main.ts'),
		`import { RasputinInit } from '@rasputin-ai/browser'
RasputinInit({
  dsn: 'http://rdn_local@localhost/local',
  environment: 'local',
  release: 'a39498e31207580763ebac2c752a82fdb30b133b',
  logSuccess: false,
})
export const boom = () => { throw new Error('BROWSER_PACK_SMOKE') }
Reflect.set(globalThis, 'boom', boom)
`,
	);
	writeFileSync(
		join(workDir, 'vite.config.ts'),
		`import { rasputin } from '@rasputin-ai/browser/vite'
import { defineConfig } from 'vite'
export default defineConfig({
  plugins: [rasputin({ release: 'a39498e31207580763ebac2c752a82fdb30b133b', projectApiKey: 'rp_should_never_appear' })],
  build: { minify: true },
})
`,
	);
	await $`npm install --no-package-lock ${tarball} vite@6.3.5 typescript@5.8.3`.cwd(workDir);
	await $`npm run build`.cwd(workDir);
}, 240_000);

afterAll(() => {
	try {
		if (workDir) rmSync(workDir, { recursive: true, force: true });
		if (packDir) rmSync(packDir, { recursive: true, force: true });
	} catch {
		// Windows can keep a preview handle briefly.
	}
});

describe('packed @rasputin-ai/browser', () => {
	test('production Vite build records artifacts and strips public maps', () => {
		const artifactsPath = join(workDir, '.rasputin', 'artifacts.json');
		expect(existsSync(artifactsPath)).toBe(true);
		const artifacts = JSON.parse(readFileSync(artifactsPath, 'utf8')) as {
			buildId?: string;
			functions?: Array<{ name?: string }>;
		};
		expect(typeof artifacts.buildId).toBe('string');
		expect(artifacts.buildId?.startsWith('b_')).toBe(true);
		expect(artifacts.functions?.some((fn) => fn.name === 'boom')).toBe(true);
		const assets = join(workDir, 'dist', 'assets');
		const files = existsSync(assets) ? readdirSync(assets) : [];
		expect(files.some((name) => name.endsWith('.js'))).toBe(true);
		expect(files.filter((name) => name.endsWith('.map'))).toEqual([]);
		const js = files
			.filter((name) => name.endsWith('.js'))
			.map((name) => readFileSync(join(assets, name), 'utf8'))
			.join('\n');
		expect(js).not.toContain('sourceMappingURL=');
		expect(js).not.toContain('"name":"boom"');
		expect(js).not.toContain('rp_should_never_appear');
		expect(js).not.toContain('RASPUTIN_PROJECT_API_KEY');
		expect(js).toContain('//# debugId=');
	});

	test('Chromium captures a production error and artifacts resolve compact ids', async () => {
		const preview = Bun.spawn(
			[
				'bun',
				'--bun',
				'./node_modules/vite/bin/vite.js',
				'preview',
				'--host',
				'127.0.0.1',
				'--port',
				'4180',
				'--strictPort',
			],
			{ cwd: workDir, stdout: 'pipe', stderr: 'pipe' },
		);
		const readyAt = Date.now() + 15_000;
		while (Date.now() < readyAt) {
			try {
				const response = await fetch('http://127.0.0.1:4180/');
				if (response.ok) break;
			} catch {
				await Bun.sleep(150);
			}
		}
		try {
			await $`npx --no-install playwright test`.cwd(join(sdkRoot, 'pack-smoke')).env({
				...process.env,
				RASPUTIN_SMOKE_URL: 'http://127.0.0.1:4180',
				RASPUTIN_SMOKE_ARTIFACTS: join(workDir, '.rasputin', 'artifacts.json'),
			});
		} finally {
			preview.kill();
		}
	}, 90_000);

	test('packed runtime stays inert without a DSN', async () => {
		const { RasputinInit } = await import(
			join(workDir, 'node_modules/@rasputin-ai/browser/dist/index.js')
		);
		const client = RasputinInit({
			dsn: '',
			release: 'a39498e31207580763ebac2c752a82fdb30b133b',
			environment: 'local',
			logSuccess: false,
		});
		expect(client.verifyConfiguration().enabled).toBe(false);
		client.captureException(new Error('nope'));
		expect(client.getStats().transport.enqueued).toBe(0);
		await client.close();
	});
});
