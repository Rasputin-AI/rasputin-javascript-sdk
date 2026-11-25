import { afterEach, describe, expect, test } from 'bun:test';
import { existsSync, mkdirSync, mkdtempSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { fileURLToPath, pathToFileURL } from 'node:url';
import { validateFunctionMetricsBatch } from '@rasputin-ai/core';

const sdkRoot = fileURLToPath(new URL('../../../..', import.meta.url));
const distBun = join(sdkRoot, 'packages/node/dist/instrument/bun.js');
const distIndex = join(sdkRoot, 'packages/node/dist/index.js');
const distMissing = !existsSync(distBun) || !existsSync(distIndex);

const workspaces: string[] = [];

afterEach(() => {
	for (const directory of workspaces.splice(0)) {
		rmSync(directory, { recursive: true, force: true });
	}
});

describe('packaged function metric identity', () => {
	test.skipIf(distMissing)(
		'eight processes share stable and fallback identities across checkouts and caches',
		async () => {
			const cacheDir = mkdtempSync(join(tmpdir(), 'rasputin-packaged-identity-cache-'));
			workspaces.push(cacheDir);
			const createApp = () => {
				const appRoot = mkdtempSync(join(tmpdir(), 'rasputin-packaged-identity-app-'));
				workspaces.push(appRoot);
				mkdirSync(join(appRoot, 'src/billing'), { recursive: true });
				writeFileSync(
					join(appRoot, 'package.json'),
					JSON.stringify({ name: '@acme/api', private: true, type: 'module' }),
				);
				writeFileSync(
					join(appRoot, 'src/billing/create-payment.ts'),
					'export function getPaymentDetails() { return [1].map((x) => x)[0] + [2].map((x) => x)[0]; }\n',
				);
				writeFileSync(
					join(appRoot, 'app.mjs'),
					`import { getPaymentDetails } from ${JSON.stringify(pathToFileURL(join(appRoot, 'src/billing/create-payment.ts')).href)};
import { RasputinInit } from ${JSON.stringify(pathToFileURL(distIndex).href)};

const client = RasputinInit({
	dsn: 'http://rdn_test@127.0.0.1/proj_test',
	projectApiKey: 'rp_test',
	environment: 'local',
	release: 'abcdef0',
	apiUrl: process.env.RASPUTIN_TEST_API,
	moduleUrl: import.meta.url,
	logSuccess: false,
	installGlobalHandlers: false,
	installTransportSignalHandlers: false,
	executionRecorder: { enabled: true, alwaysCaptureValues: true },
});
const scope = client.execution.createScope({ kind: 'job', name: 'billing' });
if (scope.run(() => getPaymentDetails()) !== 3) throw new Error('unexpected result');
scope.finish();
await client.flush(5_000);
await client.close();
`,
				);
				return appRoot;
			};

			const run = async (appRoot: string) => {
				const bodies: string[] = [];
				const server = Bun.serve({
					hostname: '127.0.0.1',
					port: 0,
					fetch: async (request) => {
						if (request.method === 'POST' && request.url.includes('/ingest/functionMetrics')) {
							bodies.push(await request.text());
						}
						return new Response(null, { status: 204 });
					},
				});
				try {
					const proc = Bun.spawn(['bun', '--preload', distBun, join(appRoot, 'app.mjs')], {
						cwd: sdkRoot,
						env: {
							...process.env,
							RASPUTIN_TEST_API: `http://127.0.0.1:${server.port}`,
							RASPUTIN_TRANSFORM_CACHE_DIR: cacheDir,
							RASPUTIN_VERIFY_TRANSFORM: '0',
							RASPUTIN_SUPPRESS_RUNTIME_TRANSFORM_WARNING: '1',
						},
						stdout: 'pipe',
						stderr: 'pipe',
					});
					const exitCode = await proc.exited;
					if (exitCode !== 0) {
						throw new Error(
							`packaged identity probe failed (${exitCode}): ${await proc.stderr.text()}\n${await proc.stdout.text()}`,
						);
					}
					const body = bodies.at(-1);
					if (!body) throw new Error('missing function metrics upload');
					const validated = validateFunctionMetricsBatch(JSON.parse(body), {
						observedAt: new Date(),
						decodedByteLength: body.length,
					});
					if (!validated.ok) throw new Error('invalid metrics batch');
					return validated.batch;
				} finally {
					server.stop(true);
				}
			};

			const appRoot = createApp();
			const cold = await run(appRoot);
			const stable = cold.functions.find(
				(row) =>
					row.descriptor.identity_kind === 'stable' &&
					row.descriptor.binding_name === 'getPaymentDetails',
			);
			expect(stable?.descriptor).toMatchObject({
				identity_kind: 'stable',
				source_basis: 'package',
				package_name: '@acme/api',
				path: 'src/billing/create-payment.ts',
				binding_name: 'getPaymentDetails',
			});
			const fallback = cold.functions.filter((row) => row.identity_kind === 'release_scoped');
			expect(fallback.length).toBeGreaterThanOrEqual(2);
			expect(new Set(fallback.map((row) => row.logical_key)).size).toBe(fallback.length);
			const expectedKeys = cold.functions.map((row) => row.logical_key).sort();
			const producers = new Set([cold.producer_id]);
			const batches = new Set([cold.batch_id]);
			for (let index = 1; index < 8; index++) {
				const batch = await run(index === 1 ? appRoot : createApp());
				expect(batch.release).toBe('abcdef0');
				expect(batch.functions.map((row) => row.logical_key).sort()).toEqual(expectedKeys);
				producers.add(batch.producer_id);
				batches.add(batch.batch_id);
			}
			expect(producers.size).toBe(8);
			expect(batches.size).toBe(8);
		},
		30_000,
	);
});
