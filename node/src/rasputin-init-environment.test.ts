import { afterAll, describe, expect, test } from 'bun:test';
import { spawn } from 'node:child_process';
import { createServer } from 'node:http';
import { tmpdir } from 'node:os';
import { join, resolve } from 'node:path';

const PROBE = resolve('node/src/rasputin-init-environment-probe.ts');

const listen = async (): Promise<{ url: string; close: () => Promise<void>; hits: string[] }> => {
	const hits: string[] = [];
	const server = createServer((request, response) => {
		hits.push(request.url ?? '');
		response.writeHead(200, { 'content-type': 'application/json' });
		response.end('{"ok":true}');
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
			built.logs.map((log) => String(log)).join('\n') || 'environment probe build failed',
		);
	}
	const outfile = join(tmpdir(), `rasputin-environment-probe-${process.pid}.mjs`);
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

const runProbe = async (
	runtime: 'bun' | 'node',
	scenario: string,
	apiUrl: string,
	envOverrides: Record<string, string | undefined> = {},
) => {
	const env = { ...process.env, ...envOverrides };
	delete env.NODE_OPTIONS;
	env.RASPUTIN_ENV_SCENARIO = scenario;
	env.RASPUTIN_ENV_API_URL = apiUrl;
	env.RASPUTIN_SUPPRESS_ASYNC_CONTEXT_FRAME_WARNING = '1';
	if (scenario === 'node-env') delete env.NODE_ENV;

	const command = runtime === 'bun' ? [process.execPath, PROBE] : ['node', await nodeProbePath()];
	const child = spawn(command[0] as string, command.slice(1), {
		stdio: ['ignore', 'pipe', 'pipe'],
		env,
	});
	return new Promise<{ code: number | null; stdout: string; stderr: string }>((resolvePromise) => {
		let stdout = '';
		let stderr = '';
		child.stdout?.on('data', (chunk) => {
			stdout += String(chunk);
		});
		child.stderr?.on('data', (chunk) => {
			stderr += String(chunk);
		});
		child.on('exit', (code) => resolvePromise({ code, stdout, stderr }));
	});
};

const missingScenarios = ['undefined', 'null', 'empty', 'whitespace', 'node-env'] as const;

describe('RasputinInit missing environment', () => {
	for (const runtime of ['bun', 'node'] as const) {
		for (const scenario of missingScenarios) {
			test(`${runtime} ${scenario} keeps the process alive and does not announce`, async () => {
				const server = await listen();
				try {
					const result = await runProbe(runtime, scenario, server.url);
					expect(result.code).toBe(0);
					expect(result.stdout).toBe('survived');
					expect(result.stderr).not.toContain('unhandledRejection');
					expect(result.stderr).not.toContain('uncaughtException');
					expect(server.hits.some((hit) => hit === '/deploy')).toBe(false);
				} finally {
					await server.close();
				}
			});
		}

		test(`${runtime} valid environment announces deploy`, async () => {
			const server = await listen();
			try {
				const result = await runProbe(runtime, 'valid', server.url);
				expect(result.code).toBe(0);
				expect(result.stdout).toBe('survived');
				expect(server.hits.some((hit) => hit === '/deploy')).toBe(true);
			} finally {
				await server.close();
			}
		});
	}
});
