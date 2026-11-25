import { afterAll, afterEach, describe, expect, test } from 'bun:test';
import { spawn } from 'node:child_process';
import { tmpdir } from 'node:os';
import { join, resolve } from 'node:path';
import { transformSource } from '@rasputin-ai/instrumentation';
import { buildNodeProbe } from '../../../../scripts/build-node-probe';
import {
	installAutomaticExecutionRuntime,
	resetAutomaticExecutionRuntime,
} from '../../src/execution-recorder/automatic-runtime';
import { createExecutionRecorder } from '../../src/execution-recorder/execution-recorder';
import { observeState } from '../error-state';

afterEach(() => {
	resetAutomaticExecutionRuntime();
});

const load = <T>(source: string, fileName: string, exports: string): T => {
	const transformed = transformSource(source, {
		filePath: resolve('packages/node/tests/execution-recorder/fixtures', fileName),
	});
	if (!transformed) throw new Error('transform failed');
	return new Function(`${transformed.code}; return ${exports};`)() as T;
};

const probe = resolve('packages/node/tests/execution-recorder/scope-run-probe.ts');
let nodeProbe: string | undefined;

const nodeProbePath = (): string => {
	if (nodeProbe) return nodeProbe;
	nodeProbe = buildNodeProbe(probe, join(tmpdir(), `rasputin-scope-probe-${process.pid}.mjs`));
	return nodeProbe;
};

afterAll(async () => {
	if (!nodeProbe) return;
	try {
		await Bun.file(nodeProbe).unlink();
	} catch {
		// Temp probe leftover is harmless.
	}
});

const spawnProbe = async (runtime: 'bun' | 'node', scenario: string) => {
	const command =
		runtime === 'bun' ? [process.execPath, probe, scenario] : ['node', nodeProbePath(), scenario];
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

describe('scope.run Promise semantics', () => {
	test('returns the same already-fulfilled Promise', async () => {
		const execution = createExecutionRecorder({ enabled: true, alwaysCaptureValues: true });
		const scope = execution.createScope({ kind: 'custom' });
		const original = Promise.resolve(123);
		expect(scope.run(() => original)).toBe(original);
		scope.finish();
		expect(await original).toBe(123);
	});

	test('returns the same pending Promise', async () => {
		const execution = createExecutionRecorder({ enabled: true, alwaysCaptureValues: true });
		const scope = execution.createScope({ kind: 'custom' });
		let resolvePending!: (value: number) => void;
		const original = new Promise<number>((resolvePromise) => {
			resolvePending = resolvePromise;
		});
		expect(scope.run(() => original)).toBe(original);
		scope.finish();
		resolvePending(7);
		expect(await original).toBe(7);
	});

	test('returns the same rejected Promise without attaching observers', async () => {
		const execution = createExecutionRecorder({ enabled: true, alwaysCaptureValues: true });
		const scope = execution.createScope({ kind: 'custom' });
		const error = new Error('rejected');
		const original = Promise.reject(error);
		expect(scope.run(() => original)).toBe(original);
		scope.finish();
		await expect(original).rejects.toBe(error);
	});

	test('returns the async callback Promise identity', async () => {
		const execution = createExecutionRecorder({ enabled: true, alwaysCaptureValues: true });
		const scope = execution.createScope({ kind: 'custom' });
		const callback = async () => 9;
		const first = callback();
		const returned = scope.run(() => first);
		expect(returned).toBe(first);
		scope.finish();
		expect(await returned).toBe(9);
	});

	test('Promise.race winner matches a plain callback', async () => {
		const execution = createExecutionRecorder({ enabled: true, alwaysCaptureValues: true });
		const scope = execution.createScope({ kind: 'custom' });
		const other = Promise.resolve('other');
		const scoped = scope.run(async () => 'scoped');
		const winner = await Promise.race([scoped, other]);
		const plain = await Promise.race([Promise.resolve('scoped'), Promise.resolve('other')]);
		expect(winner).toBe(plain);
		scope.finish();
	});

	test('then / queueMicrotask ordering matches a plain callback', async () => {
		const execution = createExecutionRecorder({ enabled: true, alwaysCaptureValues: true });
		const scopedOrder: string[] = [];
		const plainOrder: string[] = [];
		const scope = execution.createScope({ kind: 'custom' });
		const scoped = scope.run(async () => 1);
		scoped.then(() => scopedOrder.push('job'));
		queueMicrotask(() => scopedOrder.push('micro'));
		Promise.resolve().then(() => scopedOrder.push('other'));
		const plain = (async () => 1)();
		plain.then(() => plainOrder.push('job'));
		queueMicrotask(() => plainOrder.push('micro'));
		Promise.resolve().then(() => plainOrder.push('other'));
		await Promise.all([scoped, plain]);
		scope.finish();
		expect(scopedOrder).toEqual(plainOrder);
	});

	test('does not invoke Promise subclass species', async () => {
		const execution = createExecutionRecorder({ enabled: true, alwaysCaptureValues: true });
		const scope = execution.createScope({ kind: 'custom' });
		let species = 0;
		class Tracked extends Promise<number> {
			static get [Symbol.species]() {
				species += 1;
				return Promise;
			}
		}
		const original = Tracked.resolve(4);
		species = 0;
		expect(scope.run(() => original)).toBe(original);
		expect(species).toBe(0);
		scope.finish();
		expect(await original).toBe(4);
	});

	test('returns tag-spoofed thenables unchanged', () => {
		const execution = createExecutionRecorder({ enabled: true, alwaysCaptureValues: true });
		const scope = execution.createScope({ kind: 'custom' });
		const fake = {
			[Symbol.toStringTag]: 'Promise',
			// biome-ignore lint/suspicious/noThenProperty: hostile thenable probe
			then() {
				throw new Error('then-should-not-run');
			},
		};
		expect(scope.run(() => fake)).toBe(fake);
		scope.finish();
	});

	test('does not read a throwing then getter', () => {
		const execution = createExecutionRecorder({ enabled: true, alwaysCaptureValues: true });
		const scope = execution.createScope({ kind: 'custom' });
		const lazy = {
			// biome-ignore lint/suspicious/noThenProperty: throwing then getter probe
			get then(): typeof Promise.prototype.then {
				throw new Error('then-getter');
			},
		};
		expect(scope.run(() => lazy)).toBe(lazy);
		scope.finish();
	});

	test('callback executes exactly once', () => {
		const execution = createExecutionRecorder({ enabled: true, alwaysCaptureValues: true });
		const scope = execution.createScope({ kind: 'custom' });
		let calls = 0;
		expect(
			scope.run(() => {
				calls += 1;
				return 3;
			}),
		).toBe(3);
		scope.finish();
		expect(calls).toBe(1);
	});

	test('preserves error identity', () => {
		const execution = createExecutionRecorder({ enabled: true, alwaysCaptureValues: true });
		const scope = execution.createScope({ kind: 'custom' });
		const error = new Error('identity');
		try {
			scope.run(() => {
				throw error;
			});
		} catch (caught) {
			expect(caught).toBe(error);
			scope.observeError(caught);
		} finally {
			scope.finish();
		}
	});

	test('async context remains correct across await', async () => {
		const execution = createExecutionRecorder({ enabled: true, alwaysCaptureValues: true });
		const scope = execution.createScope({ kind: 'custom', name: 'parent' });
		const seen: string[] = [];
		await scope.run(async () => {
			seen.push('before');
			await Promise.resolve();
			seen.push('after');
		});
		scope.finish();
		expect(seen).toEqual(['before', 'after']);
	});

	test('caller-owned await / observeError / finish keeps the error snapshot', async () => {
		const execution = createExecutionRecorder({ enabled: true, alwaysCaptureValues: true });
		const scope = execution.createScope({ kind: 'job', name: 'owned' });
		const error = new Error('owned');
		try {
			await scope.run(async () => {
				throw error;
			});
		} catch (caught) {
			scope.observeError(caught);
			expect(caught).toBe(error);
		} finally {
			scope.finish();
		}
		expect(observeState(scope, execution, error)?.execution.name).toBe('owned');
	});

	test('trace() does not attach .then to a returned Promise', async () => {
		const execution = createExecutionRecorder({ enabled: true, alwaysCaptureValues: true });
		const original = Promise.resolve(3);
		const traced = execution.trace('src/trace.ts:sync', (value: Promise<number>) => value);
		const scope = execution.createScope({ kind: 'custom' });
		const returned = scope.run(() => traced(original));
		scope.finish();
		expect(returned).toBe(original);
		expect(await returned).toBe(3);
	});

	test('prologue path keeps Promise identity and does not invoke species', async () => {
		const source = `
class TrackedPromise extends Promise {
  static constructed = 0;
  constructor(executor) {
    super(executor);
    TrackedPromise.constructed += 1;
  }
  static get [Symbol.species]() {
    TrackedPromise.constructed += 10;
    return Promise;
  }
}
function syncReturns(value) {
  return value;
}
`;
		const loaded = load<{
			syncReturns: (value: Promise<number>) => Promise<number>;
			TrackedPromise: typeof Promise & { constructed: number };
		}>(source, 'promise-identity.js', '{ syncReturns, TrackedPromise }');
		const execution = createExecutionRecorder({ enabled: true, alwaysCaptureValues: true });
		const uninstall = installAutomaticExecutionRuntime(execution);
		try {
			loaded.TrackedPromise.constructed = 0;
			const original = new loaded.TrackedPromise((resolveValue: (value: number) => void) =>
				resolveValue(1),
			);
			expect(loaded.TrackedPromise.constructed).toBe(1);
			const returned = loaded.syncReturns(original);
			expect(returned).toBe(original);
			expect(loaded.TrackedPromise.constructed).toBe(1);
			expect(await returned).toBe(1);
		} finally {
			uninstall();
		}
	});

	test('sync instrumented functions record a Promise marker instead of settlement', async () => {
		const source = `
function syncReturnsPromise() {
  return Promise.resolve(15);
}
function boom() {
  syncReturnsPromise();
  throw new Error('promise-marker');
}
`;
		const boom = load<() => never>(source, 'promise-marker.js', 'boom');
		const execution = createExecutionRecorder({ enabled: true, alwaysCaptureValues: true });
		const uninstall = installAutomaticExecutionRuntime(execution);
		const scope = execution.createScope({ kind: 'custom' });
		let thrown: unknown;
		try {
			scope.run(() => boom());
		} catch (error) {
			thrown = error;
			scope.observeError(error);
		} finally {
			scope.finish();
		}
		uninstall();
		const state = observeState(scope, execution, thrown);
		const exit = state?.events.find((event) => event.type === 'function_exit');
		expect(exit?.type === 'function_exit' ? exit.returnValue : undefined).toEqual({
			__rasputin_type: 'Promise',
		});
	});

	for (const runtime of ['bun', 'node'] as const) {
		test(`${runtime} fire-and-forget rejected scope.run Promise is unhandled`, async () => {
			const { stdout } = await spawnProbe(runtime, 'forget');
			expect(stdout).toContain('unhandled');
		});

		test(`${runtime} same-tick catch suppresses unhandledRejection`, async () => {
			const { stdout } = await spawnProbe(runtime, 'same-tick');
			expect(stdout).toBe('caught');
		});

		test(`${runtime} late catch emits rejectionHandled`, async () => {
			const { stdout } = await spawnProbe(runtime, 'late');
			expect(stdout).toContain('handled');
		});
	}
});
