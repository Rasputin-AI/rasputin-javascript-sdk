import { afterEach, describe, expect, test } from 'bun:test';
import { resolve } from 'node:path';
import { transformSource } from '@rasputin-ai/instrumentation';
import { formatConfigurationReport } from '../../src/auto-instrumentation/format-configuration-report';
import {
	instrumentationCoverageStats,
	recordInstrumentationManifestDelta,
	resetInstrumentationManifestRegistry,
	snapshotInstrumentationManifest,
} from '../../src/auto-instrumentation/instrumentation-manifest-registry';
import {
	installAutomaticExecutionRuntime,
	resetAutomaticExecutionRuntime,
} from '../../src/execution-recorder/automatic-runtime';
import { createExecutionRecorder } from '../../src/execution-recorder/index';
import { errorState } from '../error-state';
import { runScoped } from '../run-scoped';

afterEach(() => {
	resetAutomaticExecutionRuntime();
	resetInstrumentationManifestRegistry();
});

const fixture = (fileName: string) =>
	resolve('packages/node/tests/auto-instrumentation/fixtures', fileName);

const source = `
class A {
  constructor() {}
}
class B extends A {
  constructor() {
    super();
    this.nested = function nested(){ return 1 };
  }
  init() { return 2 }
}
function* gen(){
  function insideGen(){ return 3 }
  yield insideGen();
}
const obj = {
  *method(){
    yield 1
  }
}
function run(){
  const b = new B();
  return [b.init(), [...gen()], [...obj.method()], b.nested()];
}
`;

describe('unsupported constructor and sync generator coverage', () => {
	test('records skip reasons without wrapping those forms', () => {
		const transformed = transformSource(source, { filePath: fixture('unsupported-skip.ts') });
		expect(transformed).toBeDefined();
		const byName = Object.fromEntries(
			(transformed?.delta.functions ?? []).map((fn) => [fn.name, fn]),
		);
		expect(byName.constructor).toMatchObject({
			instrumented: false,
			skipReason: 'unsupported_constructor',
		});
		expect(
			transformed?.delta.functions.filter((fn) => fn.skipReason === 'unsupported_constructor'),
		).toHaveLength(2);
		expect(byName.gen).toMatchObject({
			instrumented: false,
			skipReason: 'unsupported_sync_generator',
		});
		expect(byName.method).toMatchObject({
			instrumented: false,
			skipReason: 'unsupported_sync_generator',
		});
		expect(byName.nested?.instrumented).not.toBe(false);
		expect(byName.insideGen?.instrumented).not.toBe(false);
		expect(byName.init?.instrumented).not.toBe(false);
		expect(byName.run?.instrumented).not.toBe(false);
		expect(transformed?.code).toContain('class A {\n  constructor() {}');
		expect(transformed?.code).toContain('constructor() {\n    super();');
		expect(transformed?.code).toContain('function* gen(){');
		expect(transformed?.code).toContain('*method(){');
		expect(transformed?.code.includes('constructor(){;const')).toBe(false);
		expect(transformed?.code.includes('function* gen(){;const')).toBe(false);
		expect(transformed?.code.includes('*method(){;const')).toBe(false);
		expect(transformed?.code).toContain('insideGen');
	});

	test('plain and instrumented application results stay identical', () => {
		const transformed = transformSource(source, { filePath: fixture('unsupported-skip-app.ts') });
		const plain = new Function(`${source}; return run;`)() as () => unknown;
		const instrumented = new Function(`${transformed?.code}; return run;`)() as () => unknown;
		expect(instrumented()).toEqual(plain());
	});

	test('manifest and configuration reporting count them as skipped', () => {
		const filePath = fixture('unsupported-skip-manifest.ts');
		const transformed = transformSource(source, { filePath, functionMetrics: true });
		if (!transformed) throw new Error('expected transform');
		recordInstrumentationManifestDelta(filePath, transformed.delta);
		const snapshot = snapshotInstrumentationManifest();
		const skipped = transformed.delta.functions.filter((fn) => fn.instrumented === false);
		expect(skipped.some((fn) => fn.skipReason === 'unsupported_constructor')).toBe(true);
		expect(skipped.some((fn) => fn.skipReason === 'unsupported_sync_generator')).toBe(true);
		expect(
			transformed.delta.functions.some((fn) => fn.name === 'init' && fn.instrumented !== false),
		).toBe(true);
		const coverage = instrumentationCoverageStats();
		expect(coverage.skippedByReason.unsupported_constructor ?? 0).toBe(2);
		expect(coverage.skippedByReason.unsupported_sync_generator ?? 0).toBe(2);
		expect(coverage.instrumented).toBeGreaterThan(0);
		if (!snapshot) throw new Error('expected manifest snapshot');
		expect(snapshot.sources.length).toBeGreaterThan(0);
		const instrumentedCount = transformed.delta.functions.filter(
			(fn) => fn.instrumented !== false,
		).length;
		const skippedCount = skipped.length;
		expect(instrumentedCount + skippedCount).toBe(transformed.delta.functions.length);
		expect(skippedCount).toBeGreaterThan(0);
		const report = formatConfigurationReport({
			release: 'abcdef0',
			runtime: 'Node test',
			modules: 1,
			functions: coverage.instrumented,
			skippedFunctions: skippedCount,
			skippedByReason: coverage.skippedByReason,
			packageNames: ['@rasputin-ai/node'],
			verification: { status: 'verified', verified: 1, unresolved: [] },
			uploaded: true,
		});
		expect(report).toContain('unsupported_constructor: 2');
		expect(report).toContain('unsupported_sync_generator: 2');
		expect(report).toMatch(/! \d+ functions skipped/);
	});

	test('nested instrumented functions still record under a scope', () => {
		const transformed = transformSource(source, {
			filePath: fixture('unsupported-skip-runtime.ts'),
		});
		const run = new Function(`${transformed?.code}; return run;`)() as () => unknown;
		const execution = createExecutionRecorder({ enabled: true, alwaysCaptureValues: true });
		const uninstall = installAutomaticExecutionRuntime(execution);
		let thrown: unknown;
		try {
			runScoped(execution, { kind: 'custom' }, () => {
				run();
				throw new Error('after-run');
			});
		} catch (error) {
			thrown = error;
		}
		uninstall();
		const names = errorState(execution, thrown)?.functions.map((fn) => fn.name) ?? [];
		expect(names).toContain('run');
		expect(names).toContain('init');
		expect(names).toContain('nested');
		expect(names).toContain('insideGen');
		expect(names).not.toContain('constructor');
		expect(names).not.toContain('gen');
		expect(names).not.toContain('method');
	});
});
