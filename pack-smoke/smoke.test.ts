import { afterAll, beforeAll, describe, expect, test } from 'bun:test';
import { existsSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { $ } from 'bun';

type IngestBody = {
	events: Array<{
		message?: string;
		runtime_state?: {
			execution?: {
				kind?: string;
				request?: { route?: string; method?: string; status?: number };
			};
			input?: unknown;
			functions?: Array<{
				functionId: string;
				name: string;
				source?: { packageName?: string; packageRelativePath: string };
			}>;
			events?: Array<{ functionId?: string; parentCallId?: number }>;
		};
	}>;
	sdk_version?: string;
	sdk_name?: string;
};

const sdkRoot = join(import.meta.dir, '..');
const coreDir = join(sdkRoot, 'packages/core');
const nodeDir = join(sdkRoot, 'packages/node');
const elysiaDir = join(sdkRoot, 'packages/elysia');
const expressDir = join(sdkRoot, 'packages/express');
const fastifyDir = join(sdkRoot, 'packages/fastify');
const honoDir = join(sdkRoot, 'packages/hono');
const nodeVersion = JSON.parse(readFileSync(join(nodeDir, 'package.json'), 'utf8')) as {
	version: string;
};
const received: IngestBody[] = [];
let server: ReturnType<typeof Bun.serve> | undefined;
let workDir = '';
let packDir = '';
const packedFiles: Record<string, string[]> = {};
let elysiaTarball = '';
let expressTarball = '';
let fastifyTarball = '';
let honoTarball = '';
const nodeBinary = process.env.RASPUTIN_NODE_BINARY ?? 'node';

type NpmPackResult = {
	filename: string;
	files: Array<{ path: string }>;
};

const packPackage = async (directory: string) => {
	const output = await $`npm pack --json --pack-destination ${packDir}`.cwd(directory).text();
	const [result] = JSON.parse(output) as NpmPackResult[];
	if (!result?.filename.endsWith('.tgz')) throw new Error('npm pack produced no tarball');
	packedFiles[directory] = result.files.map(({ path }) => path.replaceAll('\\', '/'));
	return join(packDir, result.filename);
};

const assertSupportedNodeRuntime = () => {
	const result = Bun.spawnSync([nodeBinary, '--version'], {
		stdout: 'pipe',
		stderr: 'pipe',
	});
	const version = result.stdout.toString().trim();
	const match = /^v(\d+)\.(\d+)\./.exec(version);
	const major = Number(match?.[1]);
	const minor = Number(match?.[2]);
	if (result.exitCode !== 0 || !match || major < 22 || (major === 22 && minor < 15)) {
		throw new Error(
			`Packed automatic instrumentation requires Node 22.15 or newer; ${nodeBinary} reported "${version || result.stderr.toString().trim() || 'unknown'}"`,
		);
	}
};

const runConsumer = async (command: string[]) => {
	const proc = Bun.spawn(command, {
		cwd: workDir,
		stdin: 'ignore',
		stdout: 'pipe',
		stderr: 'pipe',
	});
	let timedOut = false;
	const killTimer = setTimeout(() => {
		timedOut = true;
		proc.kill('SIGKILL');
	}, 20_000);
	try {
		const [exitCode, stdout, stderr] = await Promise.all([
			proc.exited,
			new Response(proc.stdout).text(),
			new Response(proc.stderr).text(),
		]);
		if (timedOut) {
			throw new Error(`Packed consumer did not complete within 20 seconds: ${command.join(' ')}`);
		}
		if (exitCode !== 0) {
			throw new Error(`${command.join(' ')} failed (${exitCode}):\n${stdout}\n${stderr}`);
		}
		return { stdout, stderr };
	} finally {
		clearTimeout(killTimer);
	}
};

const eventForProbe = (receivedBefore: number, message: string) =>
	received
		.slice(receivedBefore)
		.flatMap((body) => body.events)
		.find((event) => event.message === message);

const assertNoSdkFunctions = (
	functions: Array<{ source?: { packageName?: string; packageRelativePath: string } }>,
) => {
	expect(
		functions.filter((definition) =>
			/^@rasputin-ai\/(?:core|node|elysia|express|fastify|hono)$/.test(
				definition.source?.packageName ?? '',
			),
		),
		'Packed instrumentation must never record SDK internals',
	).toEqual([]);
};

beforeAll(async () => {
	assertSupportedNodeRuntime();
	await $`bun ${join(sdkRoot, 'scripts/build-packages.ts')}`;

	server = Bun.serve({
		port: 0,
		hostname: '127.0.0.1',
		async fetch(req) {
			const url = new URL(req.url);
			if (url.pathname === '/ingest') {
				const body = (await req.json()) as IngestBody;
				received.push(body);
				return Response.json({ ok: true, received: body.events.length });
			}
			// Drain leftover POSTs. An unread keep-alive body hangs Node fetch
			// against this Bun server, so the smoke process never exits.
			await req.arrayBuffer();
			if (url.pathname === '/deploy') {
				return Response.json({ ok: true });
			}
			if (url.pathname === '/ingest/functionMetrics') {
				return new Response(null, { status: 204 });
			}
			return new Response('not found', { status: 404 });
		},
	});

	packDir = mkdtempSync(join(tmpdir(), 'rasputin-pack-'));
	const coreTarball = await packPackage(coreDir);
	const nodeTarball = await packPackage(nodeDir);
	elysiaTarball = await packPackage(elysiaDir);
	expressTarball = await packPackage(expressDir);
	fastifyTarball = await packPackage(fastifyDir);
	honoTarball = await packPackage(honoDir);

	workDir = mkdtempSync(join(tmpdir(), 'rasputin-pack-smoke-'));
	writeFileSync(
		join(workDir, 'package.json'),
		JSON.stringify({ name: 'pack-smoke-consumer', type: 'module', private: true }, null, 2),
	);
	writeFileSync(
		join(workDir, 'capture.mjs'),
		`import { RasputinInit } from '@rasputin-ai/node';

const client = RasputinInit({
  dsn: 'http://rdn_test@localhost/proj_test',
  projectApiKey: 'rp_test',
  environment: 'local',
  release: 'bbbbbbb',
  apiUrl: ${JSON.stringify(`http://127.0.0.1:${server.port}`)},
  moduleUrl: import.meta.url,
  enabled: true,
});

try {
  throw new Error('PACK_SMOKE_PROBE');
} catch (error) {
  client.captureException(error);
}

await client.flush(5_000);
`,
	);
	writeFileSync(
		join(workDir, 'instrumented.mjs'),
		`import { RasputinInit } from '@rasputin-ai/node';

const client = RasputinInit({
  dsn: 'http://rdn_test@localhost/proj_test',
  projectApiKey: 'rp_test',
  environment: 'local',
  release: 'ccccccc',
  apiUrl: ${JSON.stringify(`http://127.0.0.1:${server.port}`)},
  moduleUrl: import.meta.url,
  enabled: true,
});

const loadOrder = (id) => ({ id, total: 42 });
const processOrder = async (id) => {
  const order = loadOrder(id);
  throw new Error(\`PACK_INSTRUMENTATION_PROBE:\${order.id}\`);
};

const scope = client.execution.createScope({ kind: 'custom', name: 'pack-smoke' });
try {
  await scope.run(() => processOrder('order-1'));
} catch (error) {
  const observation = scope.observeError(error);
  client.captureException(error, { observation });
} finally {
  scope.finish();
}

await client.flush(5_000);
`,
	);
	writeFileSync(
		join(workDir, 'elysia-instrumented.mjs'),
		`import { Elysia } from 'elysia';
import { RasputinInit } from '@rasputin-ai/elysia';

const { client, plugin } = RasputinInit({
  dsn: 'http://rdn_test@localhost/proj_test',
  projectApiKey: 'rp_test',
  environment: 'local',
  release: 'ddddddd',
  apiUrl: ${JSON.stringify(`http://127.0.0.1:${server.port}`)},
  moduleUrl: import.meta.url,
  enabled: true,
});

const loadWallet = (id) => ({ id, balance: 42 });
const handleWallet = async (id) => {
  const wallet = loadWallet(id);
  throw new Error(\`ELYSIA_INSTRUMENTATION_PROBE:\${wallet.id}\`);
};

const app = new Elysia().use(plugin).get('/wallets/:id', ({ params }) => handleWallet(params.id));
const response = await app.handle(new Request('http://localhost/wallets/wallet-1'));
if (response.status !== 500) throw new Error(\`unexpected status: \${response.status}\`);
await client.flush(5_000);
`,
	);
	writeFileSync(
		join(workDir, 'express-instrumented.mjs'),
		`import { createServer } from 'node:http';
import express from 'express';
import { RasputinInit } from '@rasputin-ai/express';

const { client, requestMiddleware, errorMiddleware } = RasputinInit({
  dsn: 'http://rdn_test@localhost/proj_test',
  projectApiKey: 'rp_test',
  environment: 'local',
  release: 'fffffff',
  apiUrl: ${JSON.stringify(`http://127.0.0.1:${server.port}`)},
  moduleUrl: import.meta.url,
  enabled: true,
});

const loadWallet = (id) => ({ id, balance: 42 });
const handleWallet = async (id) => {
  const wallet = loadWallet(id);
  throw new Error(\`EXPRESS_INSTRUMENTATION_PROBE:\${wallet.id}\`);
};
const priceSku = (sku) => ({ sku, cents: 500 });
const handleCharge = async (body) => {
  const charge = priceSku(body.sku);
  await new Promise((resolve) => setTimeout(resolve, 50));
  throw new Error(\`EXPRESS_JSON_PROBE:\${charge.sku}\`);
};

const app = express();

app.use(requestMiddleware);
app.use(express.json());
app.get('/wallets/:id', async (req) => {
  await handleWallet(req.params.id);
});
app.post('/charges', async (req) => {
  await handleCharge(req.body);
});
app.use(errorMiddleware);
app.use((_error, _req, res, _next) => {
  res.status(500).json({ message: 'handled-by-app' });
});

const httpServer = createServer(app);
await new Promise((resolve, reject) => {
  httpServer.listen(0, '127.0.0.1', () => resolve());
  httpServer.once('error', reject);
});
const address = httpServer.address();
if (!address || typeof address === 'string') throw new Error('no listening port');
const response = await fetch(\`http://127.0.0.1:\${address.port}/wallets/wallet-1\`);
if (response.status !== 500) throw new Error(\`unexpected status: \${response.status}\`);
const body = await response.json();
if (body.message !== 'handled-by-app') throw new Error(\`unexpected body: \${JSON.stringify(body)}\`);
const chargeResponse = await fetch(\`http://127.0.0.1:\${address.port}/charges\`, {
  method: 'POST',
  headers: { 'content-type': 'application/json' },
  body: JSON.stringify({ sku: 'sku_1' }),
});
if (chargeResponse.status !== 500) {
  throw new Error(\`unexpected charge status: \${chargeResponse.status}\`);
}
await client.flush(5_000);
await client.close();
await new Promise((resolve, reject) => {
  httpServer.close((error) => (error ? reject(error) : resolve()));
});
`,
	);
	writeFileSync(
		join(workDir, 'fastify-instrumented.mjs'),
		`import Fastify from 'fastify';
import { RasputinInit } from '@rasputin-ai/fastify';

const { client, plugin } = RasputinInit({
  dsn: 'http://rdn_test@localhost/proj_test',
  projectApiKey: 'rp_test',
  environment: 'local',
  release: '1111111',
  apiUrl: ${JSON.stringify(`http://127.0.0.1:${server.port}`)},
  moduleUrl: import.meta.url,
  enabled: true,
});

const loadWallet = (id) => ({ id, balance: 42 });
const handleWallet = async (id) => {
  const wallet = loadWallet(id);
  throw new Error(\`FASTIFY_INSTRUMENTATION_PROBE:\${wallet.id}\`);
};
const priceSku = (sku) => ({ sku, cents: 500 });
const handleCharge = async (body) => {
  const charge = priceSku(body.sku);
  await new Promise((resolve) => setTimeout(resolve, 50));
  throw new Error(\`FASTIFY_JSON_PROBE:\${charge.sku}\`);
};

const app = Fastify({ logger: false });
await app.register(plugin);
app.get('/wallets/:id', async (request) => {
  await handleWallet(request.params.id);
});
app.post('/charges', async (request) => {
  await handleCharge(request.body);
});
app.setErrorHandler((_error, _request, reply) => {
  reply.status(500).send({ message: 'handled-by-app' });
});

await app.listen({ host: '127.0.0.1', port: 0 });
const address = app.server.address();
if (!address || typeof address === 'string') throw new Error('no listening port');
const response = await fetch(\`http://127.0.0.1:\${address.port}/wallets/wallet-1\`);
if (response.status !== 500) throw new Error(\`unexpected status: \${response.status}\`);
const body = await response.json();
if (body.message !== 'handled-by-app') throw new Error(\`unexpected body: \${JSON.stringify(body)}\`);
const chargeResponse = await fetch(\`http://127.0.0.1:\${address.port}/charges\`, {
  method: 'POST',
  headers: { 'content-type': 'application/json' },
  body: JSON.stringify({ sku: 'sku_1' }),
});
if (chargeResponse.status !== 500) {
  throw new Error(\`unexpected charge status: \${chargeResponse.status}\`);
}
await client.flush(5_000);
await client.close();
await app.close();
`,
	);
	writeFileSync(
		join(workDir, 'hono-instrumented.mjs'),
		`import { Hono } from 'hono';
import { RasputinInit } from '@rasputin-ai/hono';

const { client, middleware } = RasputinInit({
  dsn: 'http://rdn_test@localhost/proj_test',
  projectApiKey: 'rp_test',
  environment: 'local',
  release: 'aaaaaaa',
  apiUrl: ${JSON.stringify(`http://127.0.0.1:${server.port}`)},
  moduleUrl: import.meta.url,
  enabled: true,
});

const loadWallet = (id) => ({ id, balance: 42 });
const handleWallet = async (id) => {
  const wallet = loadWallet(id);
  throw new Error(\`HONO_INSTRUMENTATION_PROBE:\${wallet.id}\`);
};

const app = new Hono();
app.use(middleware);
app.get('/wallets/:id', async (c) => {
  await handleWallet(c.req.param('id'));
  return c.body(null);
});
app.onError((_error, c) => c.json({ message: 'handled-by-app' }, 500));

const start = async () => {
  if (typeof Bun !== 'undefined') {
    const bunServer = Bun.serve({ hostname: '127.0.0.1', port: 0, fetch: app.fetch });
    return {
      origin: \`http://127.0.0.1:\${bunServer.port}\`,
      close: () => bunServer.stop(true),
    };
  }
  const { serve } = await import('@hono/node-server');
  const listening = await new Promise((resolve, reject) => {
    const nodeServer = serve({ fetch: app.fetch, hostname: '127.0.0.1', port: 0 }, (info) => {
      resolve({
        origin: \`http://127.0.0.1:\${info.port}\`,
        close: () =>
          new Promise((done, fail) => {
            nodeServer.close((error) => (error ? fail(error) : done()));
          }),
      });
    });
    nodeServer.once('error', reject);
  });
  return listening;
};

const { origin, close } = await start();
const response = await fetch(\`\${origin}/wallets/wallet-1\`);
if (response.status !== 500) throw new Error(\`unexpected status: \${response.status}\`);
const body = await response.json();
if (body.message !== 'handled-by-app') throw new Error(\`unexpected body: \${JSON.stringify(body)}\`);
await client.flush(5_000);
await client.close();
await close();
`,
	);
	writeFileSync(
		join(workDir, 'instrumented.cjs'),
		`const loadInvoice = (id) => ({ id, total: 42 });

(async () => {
  const { RasputinInit } = await import('@rasputin-ai/node');
  const client = RasputinInit({
    dsn: 'http://rdn_test@localhost/proj_test',
    projectApiKey: 'rp_test',
    environment: 'local',
    release: 'eeeeeee',
    apiUrl: ${JSON.stringify(`http://127.0.0.1:${server.port}`)},
    repoRoot: __dirname,
    enabled: true,
  });
  const scope = client.execution.createScope({ kind: 'custom', name: 'commonjs-smoke' });
  try {
    await scope.run(() => {
      const invoice = loadInvoice('invoice-1');
      throw new Error(\`COMMONJS_INSTRUMENTATION_PROBE:\${invoice.id}\`);
    });
  } catch (error) {
    const observation = scope.observeError(error);
    client.captureException(error, { observation });
  } finally {
    scope.finish();
  }
  await client.flush(5_000);
})();
`,
	);

	await $`npm install --no-package-lock ${coreTarball} ${nodeTarball} ${elysiaTarball} ${expressTarball} ${fastifyTarball} ${honoTarball} elysia@1.4.29 express@5.1.0 fastify@5.12.8 hono@4.13.22 @hono/node-server@2.1.11`.cwd(
		workDir,
	);
}, 120_000);

afterAll(() => {
	server?.stop();
	if (workDir) rmSync(workDir, { recursive: true, force: true });
	if (packDir) rmSync(packDir, { recursive: true, force: true });
});

describe('packed @rasputin-ai/node', () => {
	const runCapture = async (runtime: 'node' | 'bun') => {
		const receivedBefore = received.length;
		const { stdout, stderr } = await runConsumer([
			runtime === 'node' ? nodeBinary : 'bun',
			'capture.mjs',
		]);
		const event = eventForProbe(receivedBefore, 'PACK_SMOKE_PROBE');
		if (!event) {
			throw new Error(
				`${runtime}: missing packed smoke event (stdout: ${stdout.slice(0, 500)}, stderr: ${stderr.slice(0, 500)})`,
			);
		}
		return event;
	};

	test('installs from tarball and sends ingest with sdk metadata (node)', async () => {
		const event = await runCapture('node');

		const body = received.find((item) => item.events.includes(event));
		expect(body).toBeDefined();
		expect(body?.sdk_version).toBe(nodeVersion.version);
		expect(body?.sdk_name).toBe('@rasputin-ai/node');
		expect(event?.message).toBe('PACK_SMOKE_PROBE');
	}, 60_000);

	const runInstrumentedCapture = async (runtime: 'node' | 'bun') => {
		const receivedBefore = received.length;
		const binary = runtime === 'node' ? nodeBinary : 'bun';
		const preloadFlag = runtime === 'node' ? '--import' : '--preload';
		const adapter = `@rasputin-ai/node/instrument/${runtime}`;
		const { stdout, stderr } = await runConsumer([
			binary,
			preloadFlag,
			adapter,
			'instrumented.mjs',
		]);

		const state = eventForProbe(
			receivedBefore,
			'PACK_INSTRUMENTATION_PROBE:order-1',
		)?.runtime_state;
		if (!state) {
			throw new Error(
				`${runtime}: missing packed runtime state (stdout: ${stdout.slice(0, 500)}, stderr: ${stderr.slice(0, 500)})`,
			);
		}
		assertNoSdkFunctions(state.functions ?? []);
		expect(state.functions?.some((definition) => definition.name === 'processOrder')).toBe(true);
		expect(state.functions?.some((definition) => definition.name === 'loadOrder')).toBe(true);
		return state;
	};

	test('ships working automatic instrumentation for Node and Bun', async () => {
		const nodeState = await runInstrumentedCapture('node');
		const bunState = await runInstrumentedCapture('bun');
		const nodeFunctions = nodeState?.events?.map(({ functionId }) => functionId).filter(Boolean);
		const bunFunctions = bunState?.events?.map(({ functionId }) => functionId).filter(Boolean);
		expect(bunFunctions).toEqual(nodeFunctions);
	}, 60_000);

	test('instruments an unbundled CommonJS application on Node', async () => {
		const receivedBefore = received.length;
		await runConsumer([
			nodeBinary,
			'--import',
			'@rasputin-ai/node/instrument/node',
			'instrumented.cjs',
		]);

		const state = eventForProbe(
			receivedBefore,
			'COMMONJS_INSTRUMENTATION_PROBE:invoice-1',
		)?.runtime_state;
		if (!state) throw new Error('Node/CommonJS packed capture did not contain runtime state');
		assertNoSdkFunctions(state.functions ?? []);
		expect(state.functions?.some((definition) => definition.name === 'loadInvoice')).toBe(true);
	}, 60_000);

	const runElysiaCapture = async (runtime: 'node' | 'bun') => {
		const receivedBefore = received.length;
		const binary = runtime === 'node' ? nodeBinary : 'bun';
		const preloadFlag = runtime === 'node' ? '--import' : '--preload';
		const adapter = `@rasputin-ai/elysia/instrument/${runtime}`;
		const { stdout, stderr } = await runConsumer([
			binary,
			preloadFlag,
			adapter,
			'elysia-instrumented.mjs',
		]);

		const state = eventForProbe(
			receivedBefore,
			'ELYSIA_INSTRUMENTATION_PROBE:wallet-1',
		)?.runtime_state;
		if (!state) {
			throw new Error(
				`${runtime}/elysia: missing packed runtime state (stdout: ${stdout.slice(0, 500)}, stderr: ${stderr.slice(0, 500)})`,
			);
		}
		expect(state?.execution).toMatchObject({
			kind: 'http',
			request: { method: 'GET', route: '/wallets/:id' },
		});
		assertNoSdkFunctions(state.functions ?? []);
		expect(state.functions?.some((definition) => definition.name === 'handleWallet')).toBe(true);
		expect(state.functions?.some((definition) => definition.name === 'loadWallet')).toBe(true);
		return state;
	};

	test('gives Elysia the same automatic HTTP execution tree on Node and Bun', async () => {
		const nodeState = await runElysiaCapture('node');
		const bunState = await runElysiaCapture('bun');
		const nodeFunctions = nodeState?.events?.map(({ functionId }) => functionId).filter(Boolean);
		const bunFunctions = bunState?.events?.map(({ functionId }) => functionId).filter(Boolean);
		expect(bunFunctions).toEqual(nodeFunctions);
	}, 60_000);

	const runExpressCapture = async (runtime: 'node' | 'bun') => {
		const receivedBefore = received.length;
		const binary = runtime === 'node' ? nodeBinary : 'bun';
		const preloadFlag = runtime === 'node' ? '--import' : '--preload';
		const adapter = `@rasputin-ai/express/instrument/${runtime}`;
		const { stdout, stderr } = await runConsumer([
			binary,
			preloadFlag,
			adapter,
			'express-instrumented.mjs',
		]);

		const event = eventForProbe(receivedBefore, 'EXPRESS_INSTRUMENTATION_PROBE:wallet-1');
		const state = event?.runtime_state;
		if (!state) {
			throw new Error(
				`${runtime}/express: missing packed runtime state (stdout: ${stdout.slice(0, 500)}, stderr: ${stderr.slice(0, 500)})`,
			);
		}
		expect(state.execution).toMatchObject({
			kind: 'http',
			request: { method: 'GET', route: '/wallets/:id', status: 500 },
		});
		assertNoSdkFunctions(state.functions ?? []);
		expect(state.functions?.some((definition) => definition.name === 'handleWallet')).toBe(true);
		expect(state.functions?.some((definition) => definition.name === 'loadWallet')).toBe(true);
		expect(event && received.find((item) => item.events.includes(event))?.sdk_name).toBe(
			'@rasputin-ai/express',
		);

		const jsonEvent = eventForProbe(receivedBefore, 'EXPRESS_JSON_PROBE:sku_1');
		const jsonState = jsonEvent?.runtime_state;
		if (!jsonState) {
			throw new Error(
				`${runtime}/express: missing packed JSON POST runtime state (stdout: ${stdout.slice(0, 500)}, stderr: ${stderr.slice(0, 500)})`,
			);
		}
		expect(jsonState.execution).toMatchObject({
			kind: 'http',
			request: { method: 'POST', route: '/charges', status: 500 },
		});
		expect(jsonState.input).toEqual({ sku: 'sku_1' });
		assertNoSdkFunctions(jsonState.functions ?? []);
		expect(jsonState.functions?.some((definition) => definition.name === 'handleCharge')).toBe(
			true,
		);
		expect(jsonState.functions?.some((definition) => definition.name === 'priceSku')).toBe(true);
		return state;
	};

	test('gives Express the same automatic HTTP execution tree on Node and Bun', async () => {
		const nodeState = await runExpressCapture('node');
		const bunState = await runExpressCapture('bun');
		const nodeFunctions = nodeState?.events?.map(({ functionId }) => functionId).filter(Boolean);
		const bunFunctions = bunState?.events?.map(({ functionId }) => functionId).filter(Boolean);
		expect(bunFunctions).toEqual(nodeFunctions);
	}, 60_000);

	const runFastifyCapture = async (runtime: 'node' | 'bun') => {
		const receivedBefore = received.length;
		const binary = runtime === 'node' ? nodeBinary : 'bun';
		const preloadFlag = runtime === 'node' ? '--import' : '--preload';
		const adapter = `@rasputin-ai/fastify/instrument/${runtime}`;
		const { stdout, stderr } = await runConsumer([
			binary,
			preloadFlag,
			adapter,
			'fastify-instrumented.mjs',
		]);

		const event = eventForProbe(receivedBefore, 'FASTIFY_INSTRUMENTATION_PROBE:wallet-1');
		const state = event?.runtime_state;
		if (!state) {
			throw new Error(
				`${runtime}/fastify: missing packed runtime state (stdout: ${stdout.slice(0, 500)}, stderr: ${stderr.slice(0, 500)})`,
			);
		}
		expect(state.execution).toMatchObject({
			kind: 'http',
			request: { method: 'GET', route: '/wallets/:id', status: 500 },
		});
		assertNoSdkFunctions(state.functions ?? []);
		expect(state.functions?.some((definition) => definition.name === 'handleWallet')).toBe(true);
		expect(state.functions?.some((definition) => definition.name === 'loadWallet')).toBe(true);
		expect(event && received.find((item) => item.events.includes(event))?.sdk_name).toBe(
			'@rasputin-ai/fastify',
		);

		const jsonEvent = eventForProbe(receivedBefore, 'FASTIFY_JSON_PROBE:sku_1');
		const jsonState = jsonEvent?.runtime_state;
		if (!jsonState) {
			throw new Error(
				`${runtime}/fastify: missing packed JSON POST runtime state (stdout: ${stdout.slice(0, 500)}, stderr: ${stderr.slice(0, 500)})`,
			);
		}
		expect(jsonState.execution).toMatchObject({
			kind: 'http',
			request: { method: 'POST', route: '/charges', status: 500 },
		});
		expect(jsonState.input).toEqual({ sku: 'sku_1' });
		assertNoSdkFunctions(jsonState.functions ?? []);
		expect(jsonState.functions?.some((definition) => definition.name === 'handleCharge')).toBe(
			true,
		);
		expect(jsonState.functions?.some((definition) => definition.name === 'priceSku')).toBe(true);
		return state;
	};

	test('gives Fastify the same automatic HTTP execution tree on Node and Bun', async () => {
		const nodeState = await runFastifyCapture('node');
		const bunState = await runFastifyCapture('bun');
		const nodeFunctions = nodeState?.events?.map(({ functionId }) => functionId).filter(Boolean);
		const bunFunctions = bunState?.events?.map(({ functionId }) => functionId).filter(Boolean);
		expect(bunFunctions).toEqual(nodeFunctions);
	}, 60_000);

	const runHonoCapture = async (runtime: 'node' | 'bun') => {
		const receivedBefore = received.length;
		const binary = runtime === 'node' ? nodeBinary : 'bun';
		const preloadFlag = runtime === 'node' ? '--import' : '--preload';
		const adapter = `@rasputin-ai/hono/instrument/${runtime}`;
		const { stdout, stderr } = await runConsumer([
			binary,
			preloadFlag,
			adapter,
			'hono-instrumented.mjs',
		]);

		const event = eventForProbe(receivedBefore, 'HONO_INSTRUMENTATION_PROBE:wallet-1');
		const state = event?.runtime_state;
		if (!state) {
			throw new Error(
				`${runtime}/hono: missing packed runtime state (stdout: ${stdout.slice(0, 500)}, stderr: ${stderr.slice(0, 500)})`,
			);
		}
		expect(state.execution).toMatchObject({
			kind: 'http',
			request: { method: 'GET', route: '/wallets/:id', status: 500 },
		});
		assertNoSdkFunctions(state.functions ?? []);
		expect(state.functions?.some((definition) => definition.name === 'handleWallet')).toBe(true);
		expect(state.functions?.some((definition) => definition.name === 'loadWallet')).toBe(true);
		expect(event && received.find((item) => item.events.includes(event))?.sdk_name).toBe(
			'@rasputin-ai/hono',
		);
		return state;
	};

	test('gives Hono the same automatic HTTP execution tree on Node and Bun', async () => {
		const nodeState = await runHonoCapture('node');
		const bunState = await runHonoCapture('bun');
		const nodeFunctions = nodeState?.events?.map(({ functionId }) => functionId).filter(Boolean);
		const bunFunctions = bunState?.events?.map(({ functionId }) => functionId).filter(Boolean);
		expect(bunFunctions).toEqual(nodeFunctions);
	}, 60_000);

	test('installs from tarball and resolves under bun', async () => {
		const event = await runCapture('bun');

		const body = received.find((item) => item.events.includes(event));
		expect(body).toBeDefined();
		expect(body?.sdk_name).toBe('@rasputin-ai/node');
	}, 60_000);

	test('public packages include only supported instrumentation entry points', () => {
		expect(existsSync(join(nodeDir, 'dist/index.js'))).toBe(true);
		expect(existsSync(join(nodeDir, 'dist/index.d.ts'))).toBe(true);
		expect(existsSync(join(nodeDir, 'dist/instrument/bun.js'))).toBe(true);
		expect(existsSync(join(nodeDir, 'dist/instrument/node.js'))).toBe(true);
		expect(existsSync(join(elysiaDir, 'dist/instrument/bun.js'))).toBe(true);
		expect(existsSync(join(elysiaDir, 'dist/instrument/node.js'))).toBe(true);
		expect(existsSync(join(expressDir, 'dist/instrument/bun.js'))).toBe(true);
		expect(existsSync(join(expressDir, 'dist/instrument/node.js'))).toBe(true);
		expect(existsSync(join(fastifyDir, 'dist/instrument/bun.js'))).toBe(true);
		expect(existsSync(join(fastifyDir, 'dist/instrument/node.js'))).toBe(true);
		expect(existsSync(join(honoDir, 'dist/instrument/bun.js'))).toBe(true);
		expect(existsSync(join(honoDir, 'dist/instrument/node.js'))).toBe(true);

		for (const files of Object.values(packedFiles)) {
			expect(
				files.some((file) => /(?:^|\/)(?:benchmarks?|fixtures?|tests?)(?:\/|$)/.test(file)),
			).toBe(false);
		}

		const pkg = JSON.parse(readFileSync(join(nodeDir, 'package.json'), 'utf8')) as {
			files?: string[];
			exports?: Record<string, Record<string, string>>;
		};
		expect(pkg.files).toEqual(['dist']);
		expect(pkg.exports?.['.']?.import).toBe('./dist/index.js');
		expect(pkg.exports?.['./instrument/bun']?.import).toBe('./dist/instrument/bun.js');
		expect(pkg.exports?.['./instrument/node']?.import).toBe('./dist/instrument/node.js');

		const elysiaFiles = packedFiles[elysiaDir] ?? [];
		expect(elysiaTarball.endsWith('.tgz')).toBe(true);
		expect(elysiaFiles).toContain('dist/instrument/bun.js');
		expect(elysiaFiles).toContain('dist/instrument/node.js');

		const expressFiles = packedFiles[expressDir] ?? [];
		expect(expressTarball.endsWith('.tgz')).toBe(true);
		expect(expressFiles).toContain('dist/instrument/bun.js');
		expect(expressFiles).toContain('dist/instrument/node.js');

		const fastifyFiles = packedFiles[fastifyDir] ?? [];
		expect(fastifyTarball.endsWith('.tgz')).toBe(true);
		expect(fastifyFiles).toContain('dist/instrument/bun.js');
		expect(fastifyFiles).toContain('dist/instrument/node.js');

		const honoFiles = packedFiles[honoDir] ?? [];
		expect(honoTarball.endsWith('.tgz')).toBe(true);
		expect(honoFiles).toContain('dist/instrument/bun.js');
		expect(honoFiles).toContain('dist/instrument/node.js');
	});
});
