import { afterEach, describe, expect, test } from 'bun:test';
import { AsyncLocalStorage } from 'node:async_hooks';
import { resolve } from 'node:path';
import { transformSource } from '@rasputin-ai/instrumentation';
import {
	installAutomaticExecutionRuntime,
	resetAutomaticExecutionRuntime,
} from '../../src/execution-recorder/automatic-runtime';
import { createExecutionRecorder } from '../../src/execution-recorder/index';
import { errorState } from '../error-state';
import { runScoped } from '../run-scoped';

afterEach(() => {
	resetAutomaticExecutionRuntime();
});

const load = <T>(source: string, fileName: string, exports: string): T => {
	const transformed = transformSource(source, {
		filePath: resolve('packages/node/tests/auto-instrumentation/fixtures', fileName),
	});
	if (!transformed) throw new Error(`transform failed for ${fileName}`);
	return new Function(`${transformed.code}; return ${exports};`)() as T;
};

const namesFor = (
	state: { functions: Array<{ functionId: string; name: string }> },
	functionId: string,
) => state.functions.find((fn) => fn.functionId === functionId)?.name;

const parentage = (
	state:
		| {
				functions: Array<{ functionId: string; name: string }>;
				events: Array<{
					type: string;
					functionId?: string;
					callId?: number;
					parentCallId?: number;
					args?: unknown[];
				}>;
		  }
		| undefined,
) => {
	if (!state) return [];
	return state.events
		.filter((event) => event.type === 'function_enter' && event.functionId !== undefined)
		.map((event) => ({
			name: namesFor(state, event.functionId ?? ''),
			callId: event.callId,
			parent: event.parentCallId,
			arg: event.args?.[0],
		}));
};

describe('async parentage after await', () => {
	test('sibling calls after an awaited child keep the caller as parent', async () => {
		const source = `
async function child(tag) {
  await Promise.resolve();
  return tag;
}
function sibling(tag) {
  return tag;
}
async function parent() {
  sibling('before');
  await child('child-1');
  sibling('after-1');
  await child('child-2');
  sibling('after-2');
  throw new Error('parentage');
}
`;
		const parent = load<() => Promise<never>>(source, 'parentage-siblings.ts', 'parent');
		const execution = createExecutionRecorder({
			enabled: true,
			alwaysCaptureValues: true,
			maxCapturedCallsPerFunction: 8,
		});
		const uninstall = installAutomaticExecutionRuntime(execution);
		let thrown: unknown;
		try {
			await runScoped(execution, { kind: 'custom' }, () => parent());
		} catch (error) {
			thrown = error;
		}
		uninstall();
		const enters = parentage(errorState(execution, thrown));
		const parentEnter = enters.find((event) => event.name === 'parent');
		expect(parentEnter).toBeDefined();
		const ofParent = enters.filter((event) => event.parent === parentEnter?.callId);
		expect(ofParent.map((event) => [event.name, event.arg])).toEqual([
			['sibling', 'before'],
			['child', 'child-1'],
			['sibling', 'after-1'],
			['child', 'child-2'],
			['sibling', 'after-2'],
		]);
	});

	test('an excluded async callee does not suppress later caller capture', async () => {
		const source = `
async function excludedAsync() {
  await Promise.resolve();
}
function important(tag) {
  return tag;
}
async function parent() {
  important('before');
  await excludedAsync();
  important('after');
  throw new Error('excluded-leak');
}
`;
		const parent = load<() => Promise<never>>(source, 'parentage-excluded.ts', 'parent');
		const execution = createExecutionRecorder({
			enabled: true,
			alwaysCaptureValues: true,
			maxCapturedCallsPerFunction: 8,
			excludeSources: [/excludedAsync/],
		});
		const uninstall = installAutomaticExecutionRuntime(execution);
		let thrown: unknown;
		try {
			await runScoped(execution, { kind: 'custom' }, () => parent());
		} catch (error) {
			thrown = error;
		}
		uninstall();
		const state = errorState(execution, thrown);
		const enters = parentage(state);
		expect(enters.some((event) => event.name === 'excludedAsync')).toBe(false);
		expect(enters.filter((event) => event.name === 'important').map((event) => event.arg)).toEqual([
			'before',
			'after',
		]);
		expect(state?.captureProfile.functionValues).not.toBe('none');
	});

	test('nested awaits, Promise.all fan-out, and overlapping executions keep parentage', async () => {
		const source = `
async function leaf(tag) {
  await Promise.resolve();
  return tag;
}
async function branch(tag) {
  await leaf(tag + ':inner');
  return tag;
}
async function parent() {
  await Promise.all([branch('a'), branch('b')]);
  await leaf('after-all');
  throw new Error('fan-out');
}
`;
		const parent = load<() => Promise<never>>(source, 'parentage-fanout.ts', 'parent');
		const execution = createExecutionRecorder({
			enabled: true,
			alwaysCaptureValues: true,
			maxCapturedCallsPerFunction: 8,
		});
		const uninstall = installAutomaticExecutionRuntime(execution);
		const overlapping = async (label: string) => {
			try {
				await runScoped(execution, { kind: 'custom', name: label }, () => parent());
			} catch (error) {
				return errorState(execution, error);
			}
			return undefined;
		};
		const [left, right] = await Promise.all([overlapping('left'), overlapping('right')]);
		uninstall();
		for (const state of [left, right]) {
			const enters = parentage(state);
			const parentEnter = enters.find((event) => event.name === 'parent');
			const branches = enters.filter((event) => event.name === 'branch');
			const leaves = enters.filter((event) => event.name === 'leaf');
			expect(branches.every((event) => event.parent === parentEnter?.callId)).toBe(true);
			expect(
				leaves.some((event) => event.arg === 'after-all' && event.parent === parentEnter?.callId),
			).toBe(true);
			expect(
				leaves
					.filter((event) => event.arg === 'a:inner' || event.arg === 'b:inner')
					.every((event) => branches.some((branch) => branch.callId === event.parent)),
			).toBe(true);
			expect(state?.execution.name === 'left' || state?.execution.name === 'right').toBe(true);
		}
		expect(left?.execution.name).not.toBe(right?.execution.name);
	});

	test('sibling calls in catch after a rejected await keep the caller as parent', async () => {
		const source = `
async function rejecting() {
  await Promise.resolve();
  throw new Error('rej');
}
function sibling(tag) {
  return tag;
}
async function parentCatch() {
  try {
    await rejecting();
  } catch {
    sibling('after-reject');
  }
  sibling('after-catch');
  throw new Error('rejected-await');
}
async function parentBareReject() {
  try {
    await Promise.reject(new Error('x'));
  } catch {
    sibling('after-bare');
  }
  throw new Error('bare-reject');
}
async function parentFinally() {
  try {
    await rejecting();
  } catch {
    sibling('in-catch');
  } finally {
    sibling('in-finally');
  }
  throw new Error('finally-parent');
}
`;
		const loaded = load<{
			parentCatch: () => Promise<never>;
			parentBareReject: () => Promise<never>;
			parentFinally: () => Promise<never>;
		}>(source, 'parentage-rejected-await.ts', '{ parentCatch, parentBareReject, parentFinally }');
		const execution = createExecutionRecorder({
			enabled: true,
			alwaysCaptureValues: true,
			maxCapturedCallsPerFunction: 8,
		});
		const uninstall = installAutomaticExecutionRuntime(execution);
		const check = async (fn: () => Promise<never>, siblingArgs: string[]) => {
			let thrown: unknown;
			try {
				await runScoped(execution, { kind: 'custom' }, () => fn());
			} catch (error) {
				thrown = error;
			}
			const enters = parentage(errorState(execution, thrown));
			const parentEnter = enters.find((event) => event.name?.startsWith('parent'));
			expect(
				enters
					.filter((event) => event.name === 'sibling')
					.map((event) => [event.arg, event.parent]),
			).toEqual(siblingArgs.map((arg) => [arg, parentEnter?.callId]));
		};
		try {
			await check(loaded.parentCatch, ['after-reject', 'after-catch']);
			await check(loaded.parentBareReject, ['after-bare']);
			await check(loaded.parentFinally, ['in-catch', 'in-finally']);
		} finally {
			uninstall();
		}
	});

	test('recursive async calls keep each frame as parent of its children', async () => {
		const source = `
function mark(tag) {
  return tag;
}
async function walk(n) {
  mark(n);
  if (n <= 0) return n;
  await walk(n - 1);
  mark('after:' + n);
  if (n === 2) throw new Error('recursion');
}
`;
		const walk = load<(n: number) => Promise<never>>(source, 'parentage-recursion.ts', 'walk');
		const execution = createExecutionRecorder({
			enabled: true,
			alwaysCaptureValues: true,
			maxCapturedCallsPerFunction: 8,
		});
		const uninstall = installAutomaticExecutionRuntime(execution);
		let thrown: unknown;
		try {
			await runScoped(execution, { kind: 'custom' }, () => walk(2));
		} catch (error) {
			thrown = error;
		}
		uninstall();
		const enters = parentage(errorState(execution, thrown));
		const walks = enters.filter((event) => event.name === 'walk');
		expect(walks.map((event) => event.arg)).toEqual([2, 1, 0]);
		expect(walks[1]?.parent).toBe(walks[0]?.callId);
		expect(walks[2]?.parent).toBe(walks[1]?.callId);
		const marks = enters.filter((event) => event.name === 'mark');
		expect(marks.map((event) => [event.arg, event.parent])).toEqual([
			[2, walks[0]?.callId],
			[1, walks[1]?.callId],
			[0, walks[2]?.callId],
			['after:1', walks[1]?.callId],
			['after:2', walks[0]?.callId],
		]);
	});

	test('calls in finally after a rejected await stay on the caller', async () => {
		const source = `
async function rejecting() {
  await Promise.resolve();
  throw new Error('rej');
}
function sibling(tag) {
  return tag;
}
async function parent() {
  try {
    await rejecting();
  } finally {
    sibling('finally');
  }
}
`;
		const parent = load<() => Promise<never>>(source, 'parentage-finally-await.ts', 'parent');
		const execution = createExecutionRecorder({
			enabled: true,
			alwaysCaptureValues: true,
			maxCapturedCallsPerFunction: 8,
		});
		const uninstall = installAutomaticExecutionRuntime(execution);
		let thrown: unknown;
		try {
			await runScoped(execution, { kind: 'custom' }, () => parent());
		} catch (error) {
			thrown = error;
		}
		uninstall();
		const enters = parentage(errorState(execution, thrown));
		const parentEnter = enters.find((event) => event.name === 'parent');
		expect(
			enters.filter((event) => event.name === 'sibling').map((event) => [event.arg, event.parent]),
		).toEqual([['finally', parentEnter?.callId]]);
	});

	test('customer ALS and overlapping Rasputin scopes stay isolated across suspend/resume', async () => {
		const userAls = new AsyncLocalStorage<string>();
		const source = `
async function child(read) {
  const before = read();
  await Promise.resolve();
  return [before, read()];
}
async function parent(read) {
  return await child(read);
}
`;
		const parent = load<(read: () => string | undefined) => Promise<[string, string]>>(
			source,
			'parentage-user-als.ts',
			'parent',
		);
		const execution = createExecutionRecorder({
			enabled: true,
			alwaysCaptureValues: true,
			maxCapturedCallsPerFunction: 8,
		});
		const uninstall = installAutomaticExecutionRuntime(execution);
		try {
			const run = (label: string) =>
				userAls.run(label, () =>
					runScoped(execution, { kind: 'custom', name: label }, () =>
						parent(() => userAls.getStore()),
					),
				);
			const [left, right] = await Promise.all([run('left'), run('right')]);
			expect(left).toEqual(['left', 'left']);
			expect(right).toEqual(['right', 'right']);
		} finally {
			uninstall();
		}
	});
});
