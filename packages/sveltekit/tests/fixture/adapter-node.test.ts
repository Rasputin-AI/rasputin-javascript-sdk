import { afterAll, describe, expect, test } from 'bun:test';
import { existsSync, rmSync, writeFileSync } from 'node:fs';
import { createServer } from 'node:http';
import { join, resolve } from 'node:path';
import { gunzipSync } from 'node:zlib';
import { ingestEventsFrom } from './ingest-events';
import { forbiddenHits, readTreeText } from './scan-built-output';

const fixtureDir = resolve(import.meta.dir, '../../fixtures/adapter-node');
const secretKey = 'rp_secret_test_key';
const privateSecret = 'rp_private_fixture_secret';
const forbidden = ['projectApiKey', secretKey, privateSecret, 'PRIVATE_FIXTURE_SECRET'];

type Ingest = { path: string; body: unknown };

const ingest: Ingest[] = [];
let apiUrl = '';
const mock = createServer((req, res) => {
	const chunks: Buffer[] = [];
	req.on('data', (chunk) => chunks.push(chunk as Buffer));
	req.on('end', () => {
		const raw = Buffer.concat(chunks);
		let body: unknown = raw.toString('utf8');
		try {
			const text =
				raw.length >= 2 && raw[0] === 0x1f && raw[1] === 0x8b
					? gunzipSync(raw).toString('utf8')
					: raw.toString('utf8');
			body = text ? JSON.parse(text) : null;
		} catch {
			body = raw.toString('utf8');
		}
		const path = req.url ?? '';
		ingest.push({ path, body });
		if (path.includes('instrumentationManifest/preflight')) {
			res.writeHead(200, { 'content-type': 'application/json' });
			res.end(
				JSON.stringify({
					status: 'success',
					payload: { outcome: 'upload', uploadToken: 'test-upload-token' },
				}),
			);
			return;
		}
		if (path.includes('instrumentationManifest')) {
			res.writeHead(200, { 'content-type': 'application/json' });
			res.end(
				JSON.stringify({
					payload: { verification: { status: 'unavailable', verified: 0, unresolved: [] } },
				}),
			);
			return;
		}
		if (path.includes('browserArtifacts')) {
			res.writeHead(201, { 'content-type': 'application/json' });
			res.end(JSON.stringify({ ok: true, duplicate: false }));
			return;
		}
		res.writeHead(200, { 'content-type': 'application/json' });
		res.end('{"ok":true}');
	});
});

await new Promise<void>((resolveListen) => {
	mock.listen(0, '127.0.0.1', () => resolveListen());
});
const address = mock.address();
if (!address || typeof address === 'string') throw new Error('missing ingest port');
apiUrl = `http://127.0.0.1:${address.port}`;

const env = {
	...process.env,
	RASPUTIN_DSN: 'http://rdn_test@localhost/proj_test',
	RASPUTIN_PROJECT_API_KEY: secretKey,
	RASPUTIN_API_URL: apiUrl,
	PRIVATE_FIXTURE_SECRET: privateSecret,
	NODE_ENV: 'production',
};

const artifactsDir = join(fixtureDir, '.rasputin');
rmSync(artifactsDir, { recursive: true, force: true });

const buildStarted = performance.now();
const built = Bun.spawn(['bunx', '--bun', 'vite', 'build'], {
	cwd: fixtureDir,
	env,
	stderr: 'pipe',
	stdout: 'pipe',
});
const buildExitCode = await built.exited;
const buildMs = performance.now() - buildStarted;
const buildStderr = await new Response(built.stderr).text();
const buildStdout = await new Response(built.stdout).text();
if (buildExitCode !== 0) {
	throw new Error(`fixture build failed:\n${buildStderr}\n${buildStdout}`);
}
const ingestAfterBuild = ingest.length;

const clientDir = join(fixtureDir, 'build', 'client');
const serverDir = join(fixtureDir, 'build', 'server');
const clientFiles = readTreeText(clientDir);
const serverFiles = readTreeText(serverDir);
const htmlFiles = clientFiles.filter((file) => file.path.endsWith('.html'));
const buildUploads = ingest.slice(0, ingestAfterBuild);

const appPort = 4179;
const app = Bun.spawn(['node', 'build/index.js'], {
	cwd: fixtureDir,
	env: {
		...env,
		PORT: String(appPort),
		HOST: '127.0.0.1',
		ORIGIN: `http://127.0.0.1:${appPort}`,
	},
	stdout: 'pipe',
	stderr: 'pipe',
});

const started = await Promise.race([
	(async () => {
		for (let attempt = 0; attempt < 50; attempt += 1) {
			try {
				const response = await fetch(`http://127.0.0.1:${appPort}/about`);
				if (response.status > 0) return true;
			} catch {
				await Bun.sleep(200);
			}
		}
		return false;
	})(),
	new Promise<boolean>((resolveTimeout) => setTimeout(() => resolveTimeout(false), 15_000)),
]);

if (!started) {
	app.kill();
	mock.close();
	throw new Error('fixture server did not start');
}

const origin = `http://127.0.0.1:${appPort}`;
const get = (path: string) => fetch(`${origin}${path}`, { redirect: 'manual' });

afterAll(async () => {
	app.kill();
	await new Promise<void>((done) => mock.close(() => done()));
});

describe('adapter-node fixture', () => {
	test('serves client/server routes, keeps secrets out of client output, and isolates requests', async () => {
		expect(existsSync(clientDir)).toBe(true);
		expect(existsSync(serverDir)).toBe(true);
		const clientHits = forbiddenHits([...clientFiles, ...htmlFiles], forbidden);
		expect(clientHits).toEqual([]);
		expect(existsSync(join(artifactsDir, 'artifacts.json'))).toBe(false);
		expect(existsSync(join(artifactsDir, 'server', 'instrumentation-manifest.json'))).toBe(false);
		const browserUploads = buildUploads.filter((item) => item.path.includes('browserArtifacts'));
		const preflightUploads = buildUploads.filter((item) =>
			item.path.includes('instrumentationManifest/preflight'),
		);
		const manifestUploads = buildUploads.filter(
			(item) =>
				item.path.includes('instrumentationManifest') &&
				!item.path.includes('instrumentationManifest/preflight'),
		);
		expect(browserUploads).toHaveLength(1);
		expect(preflightUploads).toHaveLength(1);
		expect(manifestUploads).toHaveLength(1);
		expect(buildUploads.some((item) => item.path.includes('/ingest'))).toBe(false);
		expect(buildUploads.some((item) => item.path.includes('/deploy'))).toBe(false);
		expect(JSON.stringify(browserUploads[0]?.body)).not.toContain(secretKey);
		expect(JSON.stringify(manifestUploads[0]?.body)).not.toContain(secretKey);
		expect(
			JSON.stringify((browserUploads[0]?.body as { artifact?: unknown }).artifact),
		).not.toContain('projectApiKey');
		expect(forbiddenHits(serverFiles, [secretKey])).toEqual([]);
		const clientArtifact = (browserUploads[0]?.body as { artifact?: { buildId?: string } })
			.artifact;
		expect(clientArtifact?.buildId).toMatch(/^b_/);
		expect(
			(manifestUploads[0]?.body as { manifest?: { schema_version?: number } }).manifest
				?.schema_version,
		).toBe(3);
		const virtualIdentity = clientFiles.filter((file) =>
			file.text.includes('__RASPUTIN_BUILD_ID__'),
		);
		expect(virtualIdentity.some((file) => file.text.includes('b_'))).toBe(true);
		expect(forbiddenHits(virtualIdentity, forbidden)).toEqual([]);

		const clientText = clientFiles.map((file) => file.text).join('\n');
		const serverText = serverFiles.map((file) => file.text).join('\n');
		expect(clientText).toContain('rasputin.execution.runtime.v3');
		expect(clientText).toContain('__RASPUTIN_BUILD_ID__');
		expect(clientText).toContain('client-component-boom');
		expect(clientText).not.toContain('@rasputin-ai/node');
		expect(clientText).not.toContain('RASPUTIN_HANDLE_RUN_PREFIX');
		expect(serverText).toContain('__rasputinPlans__');
		expect(serverText).toContain('pageLabel');
		expect(serverText).toContain('echoBody');
		expect(serverText).toContain('decorate');
		expect(serverText).not.toContain('rasputin.browser.client.v1');
		expect(serverText).not.toContain('registerBrowserIdentities');
		expect(serverText).not.toContain('"@rasputin-ai/node"');

		const home = await get('/');
		const homeHtml = await home.text();
		expect(home.status).toBe(200);
		expect(homeHtml).toContain('PAGE-OK');
		expect(homeHtml).toContain('layout-ok');
		expect(homeHtml).not.toContain(privateSecret);
		expect(homeHtml).not.toContain(secretKey);

		const about = await get('/about');
		expect(about.status).toBe(200);
		expect(await about.text()).toContain('prerendered');

		const clientErrorPage = await get('/client-error');
		expect(clientErrorPage.status).toBe(200);
		expect(await clientErrorPage.text()).toContain('explode');

		const [left, right] = await Promise.all([get('/api/echo?id=left'), get('/api/echo?id=right')]);
		expect(await left.json()).toEqual({ body: 'echo:left' });
		expect(await right.json()).toEqual({ body: 'echo:right' });

		const streamed = await get('/api/stream');
		expect(await streamed.text()).toBe('chunk-1chunk-2');

		const action = await fetch(`${origin}/action`, {
			method: 'POST',
			headers: {
				'content-type': 'application/x-www-form-urlencoded',
				origin: origin,
			},
			body: 'name=ada',
			redirect: 'manual',
		});
		expect(action.status).toBeLessThan(400);
		if (action.status === 303 || action.status === 302) {
			const next = await get(action.headers.get('location') ?? '/action');
			expect(await next.text()).toContain('decorated:ada');
		} else {
			expect(await action.text()).toContain('decorated:ada');
		}

		const redirected = await get('/redirect');
		expect([303, 302]).toContain(redirected.status);

		const beforeErrors = ingest.length;
		const [boomLeft, boomRight] = await Promise.all([get('/boom?id=left'), get('/boom?id=right')]);
		expect(boomLeft.status).toBe(500);
		expect(boomRight.status).toBe(500);
		expect(await boomLeft.text()).toContain('boom:left');
		expect(await boomRight.text()).toContain('boom:right');

		const ssrError = await get('/ssr-error');
		expect(ssrError.status).toBe(500);
		expect(await ssrError.text()).toContain('ssr-component-boom');

		await Bun.sleep(6_500);
		const errorIngest = ingest.slice(beforeErrors).filter((item) => item.path.includes('ingest'));
		const messages = JSON.stringify(errorIngest);
		expect(messages).toContain('boom:left');
		expect(messages).toContain('boom:right');
		expect(messages).toContain('ssr-component-boom');
		expect(messages).not.toContain(privateSecret);

		const reported = ingestEventsFrom(errorIngest);
		const leftBoom = reported.filter((event) => event.message === 'boom:left');
		const rightBoom = reported.filter((event) => event.message === 'boom:right');
		const ssrBoom = reported.filter((event) => event.message === 'ssr-component-boom');
		expect(leftBoom).toHaveLength(1);
		expect(rightBoom).toHaveLength(1);
		expect(ssrBoom).toHaveLength(1);
		expect(leftBoom[0]?.executionId).toBeTruthy();
		expect(rightBoom[0]?.executionId).toBeTruthy();
		expect(leftBoom[0]?.executionId).not.toBe(rightBoom[0]?.executionId);
		expect(leftBoom[0]?.route).toBe('/boom');
		expect(rightBoom[0]?.route).toBe('/boom');
		expect(leftBoom[0]?.functionFiles.some((file) => file.includes('boom/+page.server.ts'))).toBe(
			true,
		);
		expect(rightBoom[0]?.functionFiles.some((file) => file.includes('boom/+page.server.ts'))).toBe(
			true,
		);
		expect(ssrBoom[0]?.functionFiles.some((file) => file.includes('ssr-error/+page.svelte'))).toBe(
			true,
		);
		expect(ssrBoom[0]?.functionNames).toContain('explode');
		expect(leftBoom[0]?.parentLinks).toBeGreaterThan(0);
		const generatedStack = (file: string) => {
			const path = file.replaceAll('\\', '/');
			return (
				path.startsWith('.svelte-kit/output/') ||
				path.includes('/.svelte-kit/output/') ||
				path === 'build/server' ||
				path.startsWith('build/server/')
			);
		};
		for (const event of [...leftBoom, ...rightBoom, ...ssrBoom]) {
			if (event.stackFilenames.some(generatedStack)) {
				expect(event.resolution).not.toBe('exact');
			}
		}

		const clientBytes = clientFiles.reduce((sum, file) => sum + file.text.length, 0);
		const serverBytes = serverFiles.reduce((sum, file) => sum + file.text.length, 0);
		const memoryBefore = process.memoryUsage().heapUsed;
		const latency: number[] = [];
		for (let index = 0; index < 40; index += 1) {
			const startedAt = performance.now();
			const response = await get(`/api/echo?id=${index}`);
			expect((await response.json()).body).toBe(`echo:${index}`);
			latency.push(performance.now() - startedAt);
		}
		const memoryAfter = process.memoryUsage().heapUsed;
		const meanLatency = latency.reduce((sum, value) => sum + value, 0) / latency.length;
		expect(buildMs).toBeGreaterThan(0);
		expect(clientBytes).toBeGreaterThan(0);
		expect(serverBytes).toBeGreaterThan(0);
		expect(meanLatency).toBeGreaterThan(0);
		expect(memoryAfter).toBeGreaterThan(0);
		expect(memoryBefore).toBeGreaterThan(0);
		writeFileSync(
			join(fixtureDir, 'build', 'rasputin-fixture-metrics.json'),
			`${JSON.stringify(
				{
					buildMs,
					clientBytes,
					serverBytes,
					meanRequestMs: meanLatency,
					testProcessHeapDeltaBytes: memoryAfter - memoryBefore,
					ingestDuringBuild: ingestAfterBuild,
				},
				null,
				'\t',
			)}\n`,
		);
	}, 180_000);
});
