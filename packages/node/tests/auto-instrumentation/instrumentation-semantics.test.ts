import { afterEach, describe, expect, test } from 'bun:test';
import { AsyncLocalStorage } from 'node:async_hooks';
import { spawnSync } from 'node:child_process';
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

const transform = (source: string, fileName: string) => {
	const transformed = transformSource(source, {
		filePath: resolve('packages/node/tests/auto-instrumentation/fixtures', fileName),
	});
	if (!transformed) throw new Error(`transform returned undefined for ${fileName}`);
	return transformed.code;
};

const load = <T>(source: string, fileName: string, exports: string): T =>
	new Function(`${transform(source, fileName)}; return ${exports};`)() as T;

const ticksUntilSettled = async (start: () => Promise<unknown>) => {
	let done = false;
	start().then(
		() => {
			done = true;
		},
		() => {
			done = true;
		},
	);
	let count = 0;
	while (!done && count < 30) {
		await Promise.resolve();
		count += 1;
	}
	return count;
};

describe('instrumentation semantic locks', () => {
	test('unhandledRejection count matches the uninstrumented function', () => {
		const probe = resolve(
			'packages/node/tests/auto-instrumentation/count-unhandled-rejections-probe.ts',
		);
		const result = spawnSync(process.execPath, [probe], {
			encoding: 'utf8',
			cwd: resolve('.'),
		});
		if (result.status !== 0 && !result.stdout) {
			throw new Error(result.stderr || `probe exited ${result.status}`);
		}
		const counts = JSON.parse(result.stdout.slice(result.stdout.lastIndexOf('{'))) as {
			plain: number;
			instrumented: number;
		};
		expect(counts.plain).toBe(1);
		expect(counts.instrumented).toBe(counts.plain);
	});

	test('an async function returns a native Promise that is not a then-derived wrapper', async () => {
		const source = `
async function later(value) {
  await Promise.resolve();
  return value;
}
`;
		const later = load<(value: number) => Promise<number>>(source, 'identity-async.ts', 'later');
		const execution = createExecutionRecorder({ enabled: true, alwaysCaptureValues: true });
		const uninstall = installAutomaticExecutionRuntime(execution);
		try {
			const returned = later(1);
			expect(returned).toBeInstanceOf(Promise);
			expect(Object.prototype.toString.call(returned)).toBe('[object Promise]');
			expect(await returned).toBe(1);
			const instrumentedTicks = await ticksUntilSettled(() => later(2));
			const originalTicks = await ticksUntilSettled(async () => {
				await Promise.resolve();
				return 2;
			});
			expect(instrumentedTicks).toBe(originalTicks);
		} finally {
			uninstall();
		}
	});

	test('a sync function that returns a Promise keeps that Promise identity', async () => {
		const execution = createExecutionRecorder({ enabled: true, alwaysCaptureValues: true });
		const uninstall = installAutomaticExecutionRuntime(execution);
		try {
			const original = Promise.resolve(7);
			const sourceFn = new Function(
				`${transform(
					`
function syncReturnsPromise(value) {
  return value;
}
`,
					'identity-sync-passthrough.ts',
				)}; return syncReturnsPromise;`,
			)() as (value: Promise<number>) => Promise<number>;
			let wrapped: Promise<number> = original;
			await runScoped(execution, { kind: 'custom' }, async () => {
				wrapped = sourceFn(original);
				expect(wrapped).toBe(original);
				await wrapped;
			});
			expect(await wrapped).toBe(7);
		} finally {
			uninstall();
		}
	});

	test('async settlement takes the same number of microtask checkpoints as the original', async () => {
		const source = 'async function f(){ await 0; await 0; return 1; }';
		const instrumented = load<() => Promise<number>>(source, 'ticks.ts', 'f');
		const original = new Function(`${source}; return f;`)() as () => Promise<number>;
		const execution = createExecutionRecorder({ enabled: true, alwaysCaptureValues: true });
		const uninstall = installAutomaticExecutionRuntime(execution);
		try {
			const instrumentedTicks = await ticksUntilSettled(() => instrumented());
			const originalTicks = await ticksUntilSettled(() => original());
			expect(instrumentedTicks).toBe(originalTicks);
		} finally {
			uninstall();
		}
	});

	test('Promise subclass species constructor is not invoked by observation', async () => {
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
function makeTracked() {
  return new TrackedPromise((resolve) => resolve(1));
}
`;
		const loaded = load<{
			makeTracked: () => Promise<number>;
			TrackedPromise: { constructed: number };
		}>(source, 'species.ts', '{ makeTracked, TrackedPromise }');
		const execution = createExecutionRecorder({ enabled: true, alwaysCaptureValues: true });
		const uninstall = installAutomaticExecutionRuntime(execution);
		try {
			loaded.TrackedPromise.constructed = 0;
			let result: Promise<number> | undefined;
			await runScoped(execution, { kind: 'custom' }, async () => {
				result = loaded.makeTracked();
				expect(loaded.TrackedPromise.constructed).toBe(1);
				await result;
			});
			expect(await result).toBe(1);
		} finally {
			uninstall();
		}
	});

	test('rethrows the same exception object and keeps its stack', () => {
		const source = `
function boom() {
  const error = new Error('same-error');
  error.name = 'BoomError';
  throw error;
}
`;
		const boom = load<() => never>(source, 'throw-identity.ts', 'boom');
		const execution = createExecutionRecorder({ enabled: true, alwaysCaptureValues: true });
		const uninstall = installAutomaticExecutionRuntime(execution);
		try {
			let thrown: unknown;
			try {
				runScoped(execution, { kind: 'custom' }, () => boom());
			} catch (error) {
				thrown = error;
			}
			expect(thrown).toBeInstanceOf(Error);
			const error = thrown as Error;
			expect(error.message).toBe('same-error');
			expect(error.name).toBe('BoomError');
			expect(error.stack).toContain('boom');
			expect(errorState(execution, thrown)?.events.at(-1)).toMatchObject({
				type: 'function_throw',
			});
		} finally {
			uninstall();
		}
	});

	test('preserves this for methods and unbound functions', () => {
		const source = `
const service = {
  label: 'svc',
  read() { return this.label; },
};
function unbound() { return this; }
`;
		const loaded = load<{
			service: { label: string; read: () => string };
			unbound: (this: unknown) => unknown;
		}>(source, 'this.ts', '{ service, unbound }');
		const original = new Function(`${source}; return { service, unbound };`)() as {
			service: { label: string; read: () => string };
			unbound: (this: unknown) => unknown;
		};
		expect(loaded.service.read()).toBe(original.service.read());
		expect(loaded.unbound.call({ ok: true })).toEqual(original.unbound.call({ ok: true }));
	});

	test('preserves the arguments object values seen by the original function', () => {
		const source = `
function collect() {
  return arguments;
}
`;
		const collect = load<(first: string, second: number) => IArguments>(
			source,
			'args-object.ts',
			'collect',
		);
		const original = new Function(`${source}; return collect;`)() as (
			first: string,
			second: number,
		) => IArguments;
		const instrumented = collect('a', 2);
		const plain = original('a', 2);
		expect(instrumented.length).toBe(plain.length);
		expect(instrumented[0]).toBe(plain[0]);
		expect(instrumented[1]).toBe(plain[1]);
	});

	test('preserves new.target inside a constructor function', () => {
		const source = `
function Box(value) {
  if (new.target !== Box) throw new Error('not-constructed');
  this.value = value;
}
`;
		const Box = load<new (value: number) => { value: number }>(source, 'new-target.ts', 'Box');
		expect(new Box(4).value).toBe(4);
		expect(() => (Box as unknown as (value: number) => void)(4)).toThrow('not-constructed');
	});

	test('preserves super calls on class methods', () => {
		const source = `
class Base {
  tag() { return 'base'; }
}
class Child extends Base {
  tag() { return super.tag() + '-child'; }
}
`;
		const Child = load<new () => { tag: () => string }>(source, 'super.ts', 'Child');
		expect(new Child().tag()).toBe('base-child');
	});

	test('async-context parentage survives an await in an instrumented callee', async () => {
		const storage = new AsyncLocalStorage<{ parent: string }>();
		const source = `
async function child() {
  await Promise.resolve();
  return store.getStore();
}
async function parent() {
  return child();
}
`;
		const code = transform(source, 'als-parent.ts');
		const loaded = new Function('store', `${code}; return { parent };`)(storage) as {
			parent: () => Promise<{ parent: string } | undefined>;
		};
		const execution = createExecutionRecorder({ enabled: true, alwaysCaptureValues: true });
		const uninstall = installAutomaticExecutionRuntime(execution);
		try {
			const seen = await runScoped(execution, { kind: 'custom' }, () =>
				storage.run({ parent: 'outer' }, () => loaded.parent()),
			);
			expect(seen).toEqual({ parent: 'outer' });
		} finally {
			uninstall();
		}
	});
});
