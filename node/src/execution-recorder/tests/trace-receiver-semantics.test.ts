import { afterAll, describe, expect, test } from 'bun:test';
import { spawn } from 'node:child_process';
import { tmpdir } from 'node:os';
import { join, resolve } from 'node:path';
import { createExecutionRecorder } from '../execution-recorder';

const probe = resolve('node/src/execution-recorder/tests/trace-receiver-probe.ts');
let nodeProbe: string | undefined;

const nodeProbePath = async (): Promise<string> => {
	if (nodeProbe) return nodeProbe;
	const built = await Bun.build({
		entrypoints: [probe],
		target: 'node',
		format: 'esm',
	});
	const artifact = built.outputs[0];
	if (!built.success || !artifact) {
		throw new Error(built.logs.map((log) => String(log)).join('\n') || 'trace probe build failed');
	}
	const outfile = join(tmpdir(), `rasputin-trace-receiver-${process.pid}.mjs`);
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

const spawnProbe = async (runtime: 'bun' | 'node') => {
	const command = runtime === 'bun' ? [process.execPath, probe] : ['node', await nodeProbePath()];
	const child = spawn(command[0] as string, command.slice(1), {
		stdio: ['ignore', 'pipe', 'pipe'],
	});
	return new Promise<{ stdout: string; code: number | null }>((resolvePromise) => {
		let stdout = '';
		child.stdout?.on('data', (chunk) => {
			stdout += String(chunk);
		});
		child.on('exit', (code) => resolvePromise({ stdout, code }));
	});
};

const expected = {
	methodThis: 1,
	classMethodThis: 2,
	callThis: 'call-recv',
	applyThis: 'apply-recv',
	bindThis: 'bind-recv',
	strictThis: undefined,
	returnIdentity: true,
	errorIdentity: true,
	bodyRuns: 1,
	constructError: 'execution.trace() wraps function calls, not constructors',
};

describe('execution.trace() receiver semantics', () => {
	test('preserves method, call, apply, bind, and strict receivers', () => {
		const execution = createExecutionRecorder({ enabled: true });
		const object = {
			value: 1,
			get() {
				return this.value;
			},
		};
		object.get = execution.trace('src/local.ts:get', object.get);
		expect(object.get()).toBe(1);

		class Box {
			constructor(private readonly value: string) {}
			read() {
				return this.value;
			}
		}
		const box = new Box('boxed');
		const read = execution.trace('src/local.ts:read', Box.prototype.read);
		expect(read.call(box)).toBe('boxed');

		const identity = execution.trace('src/local.ts:id', function (this: { n: number }) {
			return this.n;
		});
		expect(identity.call({ n: 3 })).toBe(3);
		expect(identity.apply({ n: 4 })).toBe(4);
		expect(identity.bind({ n: 5 })()).toBe(5);

		const strict = execution.trace('src/local.ts:strict', function (this: unknown) {
			return this;
		});
		expect(strict()).toBeUndefined();

		const token = {};
		const error = new Error('same');
		let runs = 0;
		const work = execution.trace('src/local.ts:work', function (this: unknown, mode: string) {
			runs += 1;
			if (mode === 'throw') throw error;
			return token;
		});
		expect(work('ok')).toBe(token);
		try {
			work('throw');
		} catch (caught) {
			expect(caught).toBe(error);
		}
		expect(runs).toBe(2);
	});

	test('rejects construction instead of approximating new.target', () => {
		const execution = createExecutionRecorder({ enabled: true });
		function User(this: { name: string }, name: string) {
			this.name = name;
		}
		const TracedUser = execution.trace('src/local.ts:User', User);
		expect(() => {
			// @ts-expect-error trace() is not a constructor
			new TracedUser('Ada');
		}).toThrow(TypeError);
		expect(() => {
			// @ts-expect-error trace() is not a constructor
			new TracedUser('Ada');
		}).toThrow('execution.trace() wraps function calls, not constructors');
	});

	for (const runtime of ['bun', 'node'] as const) {
		test(`${runtime} probe matches the call-wrapper contract`, async () => {
			const result = await spawnProbe(runtime);
			expect(result.code).toBe(0);
			expect(JSON.parse(result.stdout)).toEqual(expected);
		});
	}
});
