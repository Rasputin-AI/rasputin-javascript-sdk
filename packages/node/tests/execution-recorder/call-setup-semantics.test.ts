import { afterAll, afterEach, describe, expect, test } from 'bun:test';
import { AsyncLocalStorage } from 'node:async_hooks';
import { spawnSync } from 'node:child_process';
import { tmpdir } from 'node:os';
import { join, resolve } from 'node:path';
import { transformSource } from '@rasputin-ai/instrumentation';
import { passthroughHandle } from '@rasputin-ai/recorder';
import { buildNodeProbe } from '../../../../scripts/build-node-probe';
import {
	installAutomaticExecutionRuntime,
	resetAutomaticExecutionRuntime,
} from '../../src/execution-recorder/automatic-runtime';
import { ExecutionJournal } from '../../src/execution-recorder/execution-journal';
import { createExecutionRecorder } from '../../src/execution-recorder/execution-recorder';
import { errorState, observeState } from '../error-state';
import { runScoped } from '../run-scoped';
import { expectCompleteCallTree, normalizeExecutionState } from './normalize-execution-state';

afterEach(() => {
	resetAutomaticExecutionRuntime();
});

const load = <T>(source: string, fileName: string, exports: string): T => {
	const transformed = transformSource(source, {
		filePath: resolve('packages/node/tests/execution-recorder/fixtures', fileName),
	});
	if (!transformed) throw new Error(`transform failed for ${fileName}`);
	return new Function(`${transformed.code}; return ${exports};`)() as T;
};

const recorderStores = (value: unknown): value is { recording: object } =>
	typeof value === 'object' && value !== null && 'recording' in value;

describe('enter-path call setup', () => {
	test('generated hooks capture success, throw, mutation, and suppression', () => {
		const api = load<{
			child: (value: { x: number }) => number;
			parent: () => void;
		}>(
			`
function child(value) {
  value.x += 1;
  if (value.x === 3) throw new Error('child-failed');
  return value.x;
}
function parent() {
  child({ x: 0 });
  child({ x: 0 });
  child({ x: 2 });
}
`,
			'call-setup-capture.js',
			'{ child, parent }',
		);
		const execution = createExecutionRecorder({
			enabled: true,
			alwaysCaptureValues: true,
			maxCapturedCallsPerFunction: 1,
		});
		const uninstall = installAutomaticExecutionRuntime(execution);
		let thrown: unknown;
		try {
			runScoped(execution, { kind: 'job' }, api.parent);
		} catch (error) {
			thrown = error;
		}
		uninstall();
		const state = errorState(execution, thrown);
		const enters = state?.events.filter((event) => event.type === 'function_enter') ?? [];
		const childEnters = enters.filter((event) => event.args?.length === 1);
		expect(childEnters[0]?.args).toEqual([{ x: 0 }]);
		const late = childEnters.find((event) => event.capturedAt === 'throw');
		expect(late?.args).toEqual([{ x: 3 }]);
		expect(state?.events.some((event) => event.type === 'function_calls_suppressed')).toBeTrue();
		expect(execution.getStats().repeatedCallsSuppressed).toBeGreaterThan(0);
		expectCompleteCallTree(state?.events ?? []);
	});

	test('recursion and alternating parents keep distinct groups', () => {
		const api = load<{
			child: (id: number) => number;
			parentA: () => void;
			parentB: () => void;
			rec: (n: number) => number;
			run: () => void;
		}>(
			`
function child(id) { return id; }
function parentA() { for (let id = 1; id <= 5; id++) child(id); }
function parentB() { for (let id = 1; id <= 5; id++) child(id); }
function rec(n) { return n <= 0 ? n : rec(n - 1); }
function run() {
  parentA();
  parentB();
  rec(2);
  throw new Error('grouped');
}
`,
			'call-setup-groups.js',
			'{ child, parentA, parentB, rec, run }',
		);
		const execution = createExecutionRecorder({ enabled: true, alwaysCaptureValues: true });
		const uninstall = installAutomaticExecutionRuntime(execution);
		let thrown: unknown;
		try {
			runScoped(execution, { kind: 'job' }, api.run);
		} catch (error) {
			thrown = error;
		}
		uninstall();
		const state = errorState(execution, thrown);
		const summaries = state?.events.filter((event) => event.type === 'function_calls_suppressed');
		expect(new Set(summaries?.map((event) => event.parentCallId)).size).toBeGreaterThanOrEqual(2);
		const recEnters = state?.events.filter(
			(event) =>
				event.type === 'function_enter' &&
				(event.args?.[0] === 2 || event.args?.[0] === 1 || event.args?.[0] === 0),
		);
		expect((recEnters?.length ?? 0) >= 3).toBeTrue();
		expectCompleteCallTree(state?.events ?? []);
	});

	test('two overlapping recordings using the same generated plans stay isolated', async () => {
		const api = load<{
			child: (id: number) => Promise<number>;
			parent: () => Promise<never>;
		}>(
			`
async function child(id) {
  await Promise.resolve();
  return id;
}
async function parent() {
  for (let id = 1; id <= 5; id++) await child(id);
  throw new Error('overlap');
}
`,
			'call-setup-overlap.js',
			'{ child, parent }',
		);
		const execution = createExecutionRecorder({ enabled: true, alwaysCaptureValues: true });
		const uninstall = installAutomaticExecutionRuntime(execution);
		const invoke = async (name: string) => {
			try {
				await runScoped(execution, { kind: 'job', name }, api.parent);
			} catch (error) {
				return errorState(execution, error);
			}
		};
		const [stateA, stateB] = await Promise.all([invoke('a'), invoke('b')]);
		uninstall();
		expect(stateA?.execution.name).toBe('a');
		expect(stateB?.execution.name).toBe('b');
		expect(stateA?.executionId).not.toBe(stateB?.executionId);
		expect(
			stateA?.events.filter((event) => event.type === 'function_calls_suppressed'),
		).toHaveLength(1);
		expect(
			stateB?.events.filter((event) => event.type === 'function_calls_suppressed'),
		).toHaveLength(1);
		expect(
			stateA?.events.find((event) => event.type === 'function_calls_suppressed'),
		).toMatchObject({ suppressedCallCount: 4 });
		expectCompleteCallTree(stateA?.events ?? []);
		expectCompleteCallTree(stateB?.events ?? []);
	});

	test('awaits, Promise fanout, and suspend/resume keep parentage', async () => {
		const api = load<{
			child: (id: number) => Promise<number>;
			parent: () => Promise<never>;
		}>(
			`
async function child(id) {
  await Promise.resolve();
  return id;
}
async function parent() {
  await Promise.all([child(1), child(2), child(3), child(4)]);
  throw new Error('fanout');
}
`,
			'call-setup-fanout.js',
			'{ child, parent }',
		);
		const execution = createExecutionRecorder({
			enabled: true,
			alwaysCaptureValues: true,
			maxCapturedCallsPerFunction: 3,
		});
		const uninstall = installAutomaticExecutionRuntime(execution);
		let thrown: unknown;
		try {
			await runScoped(execution, { kind: 'job' }, api.parent);
		} catch (error) {
			thrown = error;
		}
		uninstall();
		const state = errorState(execution, thrown);
		expect(state?.events.find((event) => event.type === 'function_calls_suppressed')).toMatchObject(
			{
				suppressedCallCount: 1,
				parentCallId: 1,
			},
		);
		expectCompleteCallTree(state?.events ?? []);
	});

	test('a timer scheduled inside a captured call still runs after success discard', async () => {
		const api = load<{
			work: (payload: string, fire: () => void) => number;
		}>(
			`
function work(payload, fire) {
  setTimeout(fire, 0);
  return payload.length;
}
`,
			'call-setup-timer.js',
			'{ work }',
		);
		const execution = createExecutionRecorder({ enabled: true, alwaysCaptureValues: true });
		const uninstall = installAutomaticExecutionRuntime(execution);
		let fired = 0;
		const payload = 'x'.repeat(4096);
		expect(
			runScoped(execution, { kind: 'job' }, () =>
				api.work(payload, () => {
					fired += 1;
				}),
			),
		).toBe(4096);
		uninstall();
		expect(execution.getStats().successfulExecutionsDiscarded).toBe(1);
		expect(execution.getStats().activeEstimatedBytes).toBe(0);
		await Bun.sleep(20);
		expect(fired).toBe(1);
	});

	test('async-local stores stay minimal and are not the call frame', () => {
		const api = load<{ work: (value: number) => number }>(
			`
function work(value) { return value + 1; }
`,
			'call-setup-store.js',
			'{ work }',
		);
		const stores: object[] = [];
		const originalEnter = AsyncLocalStorage.prototype.enterWith;
		const originalRun = AsyncLocalStorage.prototype.run;
		AsyncLocalStorage.prototype.enterWith = function enterWith(this: unknown, store: unknown) {
			if (recorderStores(store)) stores.push(store);
			return originalEnter.call(this, store);
		};
		AsyncLocalStorage.prototype.run = function run(
			this: unknown,
			store: unknown,
			...rest: unknown[]
		) {
			if (recorderStores(store)) stores.push(store);
			return originalRun.apply(this, [store, ...rest] as never);
		};
		const execution = createExecutionRecorder({ enabled: true, alwaysCaptureValues: true });
		const uninstall = installAutomaticExecutionRuntime(execution);
		try {
			expect(runScoped(execution, { kind: 'custom' }, () => api.work(3))).toBe(4);
		} finally {
			AsyncLocalStorage.prototype.enterWith = originalEnter;
			AsyncLocalStorage.prototype.run = originalRun;
			uninstall();
		}
		expect(stores.length).toBeGreaterThan(0);
		for (const store of stores) {
			expect('mode' in store).toBe(false);
			expect('args' in store).toBe(false);
			expect('captureDroppedThrow' in store).toBe(false);
			expect('plan' in store).toBe(false);
			expect('parentStore' in store).toBe(false);
		}
	});

	test('installing and uninstalling clients keeps generated wrappers isolated', () => {
		const api = load<{ work: (value: string) => never }>(
			`
function work(value) { throw new Error(value); }
`,
			'call-setup-clients.js',
			'{ work }',
		);
		const first = createExecutionRecorder({ enabled: true, alwaysCaptureValues: true });
		const second = createExecutionRecorder({ enabled: true, alwaysCaptureValues: true });
		const uninstallFirst = installAutomaticExecutionRuntime(first);
		const uninstallSecond = installAutomaticExecutionRuntime(second);
		let thrown: unknown;
		try {
			runScoped(second, { kind: 'custom' }, () => api.work('active'));
		} catch (error) {
			thrown = error;
		}
		expect(errorState(second, thrown)?.events[0]).toMatchObject({ args: ['active'] });
		expect(errorState(first, thrown)).toBeUndefined();
		uninstallSecond();
		let restored: unknown;
		try {
			runScoped(first, { kind: 'custom' }, () => api.work('restored'));
		} catch (error) {
			restored = error;
		}
		expect(errorState(first, restored)?.events[0]).toMatchObject({ args: ['restored'] });
		uninstallFirst();
		expect(() => api.work('bare')).toThrow('bare');
	});

	test('excluded, idle, capacity-dropped, and expired enter paths still run the body once', async () => {
		const api = load<{
			hidden: () => string;
			visible: (id: number) => number;
			fail: () => never;
		}>(
			`
function hidden() { return 'skip'; }
function visible(id) { return id; }
function fail() { throw new Error('late'); }
`,
			'call-setup-modes.js',
			'{ hidden, visible, fail }',
		);
		const excluded = createExecutionRecorder({
			enabled: true,
			alwaysCaptureValues: true,
			excludeSources: ['**/call-setup-modes.js'],
		});
		const uninstallExcluded = installAutomaticExecutionRuntime(excluded);
		try {
			runScoped(excluded, { kind: 'job' }, () => {
				expect(api.hidden()).toBe('skip');
				throw new Error('excluded');
			});
		} catch (error) {
			expect(excluded.getStats().functionCallsExcluded).toBeGreaterThan(0);
			expect(errorState(excluded, error)?.events).toEqual([]);
		}
		uninstallExcluded();

		const idle = createExecutionRecorder({
			enabled: true,
			alwaysCaptureValues: true,
			maxActiveMemoryBytes: 0,
		});
		const uninstallIdle = installAutomaticExecutionRuntime(idle);
		const idleError = new Error('idle');
		try {
			runScoped(idle, { kind: 'job' }, () => {
				expect(api.visible(1)).toBe(1);
				throw idleError;
			});
		} catch (error) {
			expect(error).toBe(idleError);
		}
		uninstallIdle();

		const capacity = createExecutionRecorder({
			enabled: true,
			alwaysCaptureValues: true,
			maxEventsPerExecution: 4,
		});
		const uninstallCapacity = installAutomaticExecutionRuntime(capacity);
		let capacityThrown: unknown;
		try {
			runScoped(capacity, { kind: 'job' }, () => {
				for (let id = 0; id < 8; id++) api.visible(id);
				api.fail();
			});
		} catch (error) {
			capacityThrown = error;
		}
		uninstallCapacity();
		const capacityState = errorState(capacity, capacityThrown);
		expect(capacityState?.events.some((event) => event.type === 'function_throw')).toBeTrue();
		expect(
			capacityState?.events.some(
				(event) => event.type === 'function_enter' && event.capturedAt === 'throw',
			),
		).toBeTrue();

		const expired = createExecutionRecorder({
			enabled: true,
			alwaysCaptureValues: true,
			maxExecutionHoldMs: 5,
		});
		const uninstallExpired = installAutomaticExecutionRuntime(expired);
		const scope = expired.createScope({ kind: 'http' });
		scope.run(() => api.visible(1));
		await Bun.sleep(20);
		expired.createScope({ kind: 'job' }).finish();
		const late = new Error('expired');
		try {
			scope.run(() => {
				expect(api.visible(2)).toBe(2);
				throw late;
			});
		} catch (error) {
			expect(error).toBe(late);
		}
		const expiredState = observeState(scope, expired, late);
		expect(expiredState?.capture?.reason).toBe('long_lived_execution_budget');
		scope.finish();
		uninstallExpired();
	});

	test('capacity-dropped throws can late-capture; startCall failures do not', () => {
		const api = load<{
			ok: (id: number) => number;
			boom: (label: string) => never;
		}>(
			`
function ok(id) { return id; }
function boom(label) { throw new Error(label); }
`,
			'call-setup-dropped.js',
			'{ ok, boom }',
		);
		const capacity = createExecutionRecorder({
			enabled: true,
			alwaysCaptureValues: true,
			maxEventsPerExecution: 4,
		});
		const uninstallCapacity = installAutomaticExecutionRuntime(capacity);
		let capacityThrown: unknown;
		try {
			runScoped(capacity, { kind: 'job' }, () => {
				for (let id = 0; id < 6; id++) api.ok(id);
				api.boom('capacity');
			});
		} catch (error) {
			capacityThrown = error;
		}
		uninstallCapacity();
		expect(
			errorState(capacity, capacityThrown)?.events.some(
				(event) => event.type === 'function_enter' && event.capturedAt === 'throw',
			),
		).toBeTrue();

		const startFail = createExecutionRecorder({ enabled: true, alwaysCaptureValues: true });
		const uninstallStart = installAutomaticExecutionRuntime(startFail);
		const original = ExecutionJournal.prototype.startCall;
		ExecutionJournal.prototype.startCall = () => {
			throw new Error('journal-start');
		};
		const appError = new Error('app-start');
		let ran = 0;
		try {
			runScoped(startFail, { kind: 'job' }, () => {
				ran += 1;
				api.boom('app-start');
			});
		} catch (error) {
			expect(error instanceof Error && error.message === 'app-start').toBeTrue();
		}
		let startState = errorState(startFail, appError);
		try {
			runScoped(startFail, { kind: 'job' }, () => {
				ran += 1;
				throw appError;
			});
		} catch (error) {
			expect(error).toBe(appError);
			startState = errorState(startFail, error);
		}
		ExecutionJournal.prototype.startCall = original;
		uninstallStart();
		expect(ran).toBe(2);
		expect(
			startState?.events.some(
				(event) => event.type === 'function_enter' && event.capturedAt === 'throw',
			) ?? false,
		).toBeFalse();
	});

	test('journal startCall faults keep return identity and exactly-once execution', () => {
		const api = load<{ work: (value: number) => number }>(
			`
function work(value) { return value + 1; }
`,
			'call-setup-once.js',
			'{ work }',
		);
		const execution = createExecutionRecorder({ enabled: true, alwaysCaptureValues: true });
		const uninstall = installAutomaticExecutionRuntime(execution);
		const original = ExecutionJournal.prototype.startCall;
		let bodies = 0;
		ExecutionJournal.prototype.startCall = () => {
			throw new Error('journal-start');
		};
		try {
			expect(
				runScoped(execution, { kind: 'custom' }, () => {
					bodies += 1;
					return api.work(6);
				}),
			).toBe(7);
			expect(bodies).toBe(1);
		} finally {
			ExecutionJournal.prototype.startCall = original;
			uninstall();
		}
	});

	test('normalized generated-hook snapshots stay stable across runs', () => {
		const source = `
function add(left, right) { return left + right; }
function fail() {
  add(2, 3);
  throw new Error('stable');
}
`;
		const api = load<{ fail: () => never }>(source, 'call-setup-stable.js', '{ fail }');
		const run = () => {
			const execution = createExecutionRecorder({ enabled: true, alwaysCaptureValues: true });
			const uninstall = installAutomaticExecutionRuntime(execution);
			let thrown: unknown;
			try {
				runScoped(execution, { kind: 'job', name: 'stable' }, api.fail);
			} catch (error) {
				thrown = error;
			}
			uninstall();
			const captured = errorState(execution, thrown);
			return {
				state: normalizeExecutionState(captured),
				events: captured?.events ?? [],
				stats: execution.getStats(),
			};
		};
		const first = run();
		const second = run();
		expect(first.state?.events.map((event) => event.type)).toEqual(
			second.state?.events.map((event) => event.type),
		);
		const addArgs = (state: typeof first.state) =>
			state?.events.find((event) => {
				if (event.type !== 'function_enter') return false;
				const args = event.args;
				return Array.isArray(args) && args.length === 2;
			});
		expect(addArgs(first.state)).toMatchObject({ args: [2, 3], parentCallId: 1 });
		expect(addArgs(second.state)).toMatchObject({ args: [2, 3], parentCallId: 1 });
		expect(first.stats.functionCallsCaptured).toBe(second.stats.functionCallsCaptured);
		expect(first.stats.serializedValues).toBe(second.stats.serializedValues);
		expect(first.stats.serializedValueNodes).toBe(second.stats.serializedValueNodes);
		expectCompleteCallTree(first.events);
		expectCompleteCallTree(second.events);
	});

	test('high interned plan ids do not share groups across overlapping recordings', async () => {
		const execution = createExecutionRecorder({
			enabled: true,
			alwaysCaptureValues: true,
			maxCapturedCallsPerFunction: 3,
		});
		for (let index = 0; index < 200; index++) {
			execution.trace(`src/pad.ts:pad${index}`, (value: number) => value);
		}
		const api = load<{ child: (id: number) => Promise<number>; parent: () => Promise<never> }>(
			`
async function child(id) {
  await Promise.resolve();
  return id;
}
async function parent() {
  for (let id = 1; id <= 5; id++) await child(id);
  throw new Error('high-id');
}
`,
			'call-setup-high-id.js',
			'{ child, parent }',
		);
		const uninstall = installAutomaticExecutionRuntime(execution);
		const invoke = async (name: string) => {
			try {
				await runScoped(execution, { kind: 'job', name }, api.parent);
			} catch (error) {
				return errorState(execution, error);
			}
		};
		const [stateA, stateB] = await Promise.all([invoke('a'), invoke('b')]);
		uninstall();
		expect(stateA?.executionId).not.toBe(stateB?.executionId);
		expect(
			stateA?.events.find((event) => event.type === 'function_calls_suppressed'),
		).toMatchObject({
			suppressedCallCount: 2,
		});
		expect(
			stateB?.events.find((event) => event.type === 'function_calls_suppressed'),
		).toMatchObject({
			suppressedCallCount: 2,
		});
		expectCompleteCallTree(stateA?.events ?? []);
		expectCompleteCallTree(stateB?.events ?? []);
	});

	test('successful discard lets the next recording start groups from zero', () => {
		const api = load<{ child: (id: number) => number }>(
			`
function child(id) { return id; }
`,
			'call-setup-discard.js',
			'{ child }',
		);
		const execution = createExecutionRecorder({
			enabled: true,
			alwaysCaptureValues: true,
			maxCapturedCallsPerFunction: 3,
		});
		const uninstall = installAutomaticExecutionRuntime(execution);
		runScoped(execution, { kind: 'job' }, () => {
			for (let id = 1; id <= 8; id++) api.child(id);
		});
		expect(execution.getStats().repeatedCallsSuppressed).toBe(5);
		expect(execution.getStats().successfulExecutionsDiscarded).toBe(1);
		let thrown: unknown;
		try {
			runScoped(execution, { kind: 'job' }, () => {
				for (let id = 1; id <= 4; id++) api.child(id);
				throw new Error('next');
			});
		} catch (error) {
			thrown = error;
		}
		uninstall();
		const state = errorState(execution, thrown);
		expect(
			state?.events.filter(
				(event) => event.type === 'function_enter' && event.args?.[0] !== undefined,
			),
		).toHaveLength(3);
		expect(state?.events.find((event) => event.type === 'function_calls_suppressed')).toMatchObject(
			{
				suppressedCallCount: 1,
			},
		);
		expect(execution.getStats().repeatedCallsSuppressed).toBe(6);
		expectCompleteCallTree(state?.events ?? []);
	});

	test('in-flight calls after finish still complete and retained errors keep evidence', async () => {
		const api = load<{
			pending: (late: Promise<string>) => Promise<string>;
		}>(
			`
async function pending(late) {
  await late;
  return 'done';
}
`,
			'call-setup-inflight.js',
			'{ pending }',
		);
		const execution = createExecutionRecorder({ enabled: true, alwaysCaptureValues: true });
		const uninstall = installAutomaticExecutionRuntime(execution);
		let resolveLate!: (value: string) => void;
		const late = new Promise<string>((resolve) => {
			resolveLate = resolve;
		});
		const scope = execution.createScope({ kind: 'custom' });
		const result = scope.run(() => api.pending(late));
		scope.finish();
		expect(execution.getStats().activeEstimatedBytes).toBeGreaterThan(0);
		resolveLate('done');
		expect(await result).toBe('done');
		await Bun.sleep(20);
		expect(execution.getStats().activeEstimatedBytes).toBe(0);
		uninstall();
	});

	test('shared passthrough handles stay safe without a recording', () => {
		const shared = passthroughHandle();
		expect(passthroughHandle()).toBe(shared);
		expect(shared.leave(9)).toBe(9);
		shared.fail(new Error('ignored'));
		shared.end();
		expect(shared.suspend(2)).toBe(2);
		expect(shared.resume(3)).toBe(3);
		expect(shared.run(() => 4)).toBe(4);
	});
});

describe('enter-path call setup on Node and Bun', () => {
	const probe = resolve('packages/node/tests/execution-recorder/call-setup-semantics-probe.ts');
	let nodeProbe: string | undefined;

	afterAll(async () => {
		if (!nodeProbe) return;
		try {
			await Bun.file(nodeProbe).unlink();
		} catch {
			// Temp probe leftover is harmless.
		}
	});

	test('generated parentage, suppression, and startCall isolation match on both runtimes', () => {
		nodeProbe = buildNodeProbe(
			probe,
			join(tmpdir(), `rasputin-call-setup-probe-${process.pid}.mjs`),
		);
		const runtimes = [process.execPath, 'node'];
		const scripts = [probe, nodeProbe];
		for (let index = 0; index < runtimes.length; index++) {
			const runtime = runtimes[index] as string;
			const script = scripts[index] as string;
			const result = spawnSync(runtime, [script], { encoding: 'utf8' });
			if (result.status !== 0) {
				throw new Error(`${runtime} call-setup probe failed: ${result.stderr || result.stdout}`);
			}
			const marker = result.stdout.indexOf('RASPUTIN_CALL_SETUP');
			if (marker < 0) {
				throw new Error(
					`${runtime} call-setup probe produced no result: ${result.stderr || result.stdout}`,
				);
			}
			const parsed = JSON.parse(result.stdout.slice(marker + 'RASPUTIN_CALL_SETUP'.length)) as {
				parentMessage: string;
				startCallResult: number;
				captured: number;
				suppressed: number;
				observed: number;
				eventTypes: string[];
				passthroughSame: boolean;
				leave: number;
			};
			expect(parsed.parentMessage, runtime).toBe('probe-boom');
			expect(parsed.startCallResult, runtime).toBe(11);
			expect(parsed.captured, runtime).toBeGreaterThan(0);
			expect(parsed.suppressed, runtime).toBe(2);
			expect(parsed.observed, runtime).toBeGreaterThan(parsed.captured);
			expect(parsed.eventTypes, runtime).toContain('function_calls_suppressed');
			expect(parsed.passthroughSame, runtime).toBe(true);
			expect(parsed.leave, runtime).toBe(4);
		}
	});
});
