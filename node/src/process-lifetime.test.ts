import { afterAll, describe, expect, test } from 'bun:test';
import { spawn } from 'node:child_process';
import { createServer } from 'node:http';
import { tmpdir } from 'node:os';
import { join, resolve } from 'node:path';

const SHUTDOWN_LIMIT_MS = 5_000;
const PROBE = resolve('node/src/process-lifetime-probe.ts');

const listen = async (): Promise<{ url: string; close: () => Promise<void>; hits: string[] }> => {
	const hits: string[] = [];
	const server = createServer((request, response) => {
		hits.push(request.url ?? '');
		response.writeHead(200, { 'content-type': 'application/json' });
		response.end('{"ok":true,"status":"verified","verified":0,"unresolved":[],"packages":[]}');
	});
	await new Promise<void>((resolveListen) => {
		server.listen(0, '127.0.0.1', resolveListen);
	});
	const address = server.address();
	if (!address || typeof address === 'string') throw new Error('expected tcp address');
	return {
		url: `http://127.0.0.1:${address.port}`,
		hits,
		close: () =>
			new Promise((resolveClose, reject) => {
				server.close((error) => (error ? reject(error) : resolveClose()));
			}),
	};
};

let nodeProbe: string | undefined;

const nodeProbePath = async (): Promise<string> => {
	if (nodeProbe) return nodeProbe;
	const built = await Bun.build({
		entrypoints: [PROBE],
		target: 'node',
		format: 'esm',
	});
	const artifact = built.outputs[0];
	if (!built.success || !artifact) {
		throw new Error(
			built.logs.map((log) => String(log)).join('\n') || 'lifetime probe build failed',
		);
	}
	const outfile = join(tmpdir(), `rasputin-lifetime-probe-${process.pid}.mjs`);
	await Bun.write(outfile, artifact);
	nodeProbe = outfile;
	return outfile;
};

afterAll(async () => {
	if (!nodeProbe) return;
	try {
		await Bun.file(nodeProbe).unlink();
	} catch {
		// Temp probe leftover is harmless.
	}
});

const runChild = async (
	runtime: 'bun' | 'node',
	apiUrl: string,
	scenario: string,
): Promise<{ code: number | null; ms: number; stderr: string }> => {
	const command = runtime === 'bun' ? [process.execPath, PROBE] : ['node', await nodeProbePath()];
	const started = Date.now();
	const child = spawn(command[0] as string, command.slice(1), {
		stdio: ['ignore', 'pipe', 'pipe'],
		env: {
			...process.env,
			RASPUTIN_LIFETIME_SCENARIO: scenario,
			RASPUTIN_LIFETIME_API_URL: apiUrl,
			RASPUTIN_SUPPRESS_ASYNC_CONTEXT_FRAME_WARNING: '1',
		},
	});
	let stderr = '';
	child.stderr.on('data', (chunk) => {
		stderr += String(chunk);
	});
	const exited = await new Promise<{ code: number | null }>((resolveExit) => {
		const timer = setTimeout(() => {
			child.kill('SIGKILL');
			resolveExit({ code: 99 });
		}, SHUTDOWN_LIMIT_MS + 2_000);
		child.on('exit', (code) => {
			clearTimeout(timer);
			resolveExit({ code });
		});
	});
	return { code: exited.code, ms: Date.now() - started, stderr };
};

describe('short-lived process lifetime', () => {
	const runtimes = ['bun', 'node'] as const;

	for (const runtime of runtimes) {
		test(`${runtime} exits quickly with unreachable ingest and reports the drop`, async () => {
			const result = await runChild(runtime, 'http://10.255.255.1:81', 'queued');
			expect(result.code).toBe(0);
			expect(result.ms).toBeLessThan(SHUTDOWN_LIMIT_MS);
			expect(result.stderr).toContain('Dropped');
		}, 15_000);

		test(`${runtime} exits quickly with blackholed ingest`, async () => {
			const server = createServer((request) => {
				void request;
			});
			await new Promise<void>((resolveListen) => {
				server.listen(0, '127.0.0.1', resolveListen);
			});
			const address = server.address();
			if (!address || typeof address === 'string') throw new Error('expected tcp address');
			try {
				const result = await runChild(runtime, `http://127.0.0.1:${address.port}`, 'queued');
				expect(result.code).toBe(0);
				expect(result.ms).toBeLessThan(SHUTDOWN_LIMIT_MS);
				expect(result.stderr).toContain('Dropped');
			} finally {
				await new Promise<void>((resolveClose, reject) => {
					server.close((error) => (error ? reject(error) : resolveClose()));
				});
			}
		}, 15_000);

		test(`${runtime} uncaughtException with refused ingest exits 1`, async () => {
			const result = await runChild(runtime, 'http://127.0.0.1:1', 'uncaught');
			expect(result.code).toBe(1);
			expect(result.ms).toBeLessThan(SHUTDOWN_LIMIT_MS);
		}, 15_000);

		test(`${runtime} two RasputinInit calls still exit 1 on uncaughtException`, async () => {
			const result = await runChild(runtime, 'http://127.0.0.1:1', 'uncaught-twice');
			expect(result.code).toBe(1);
			expect(result.ms).toBeLessThan(SHUTDOWN_LIMIT_MS);
		}, 15_000);

		test(`${runtime} deploy-only failure does not hold the process`, async () => {
			const result = await runChild(runtime, 'http://10.255.255.1:81', 'deploy');
			expect(result.code).toBe(0);
			expect(result.ms).toBeLessThan(SHUTDOWN_LIMIT_MS);
		}, 15_000);

		test(`${runtime} delivers a queued event to reachable ingest`, async () => {
			const sink = await listen();
			try {
				const result = await runChild(runtime, sink.url, 'queued');
				expect(result.code).toBe(0);
				expect(result.ms).toBeLessThan(SHUTDOWN_LIMIT_MS);
				expect(sink.hits.some((path) => path.includes('ingest'))).toBe(true);
			} finally {
				await sink.close();
			}
		}, 15_000);

		test(`${runtime} SIGTERM and SIGINT stay within the shutdown budget`, async () => {
			const sink = await listen();
			try {
				for (const scenario of ['sigterm', 'sigint'] as const) {
					const result = await runChild(runtime, sink.url, scenario);
					expect(result.ms).toBeLessThan(SHUTDOWN_LIMIT_MS);
					expect(result.code === 0 || result.code === 130 || result.code === 143).toBe(true);
				}
			} finally {
				await sink.close();
			}
		}, 20_000);
	}
});
