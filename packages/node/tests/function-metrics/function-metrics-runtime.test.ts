import { afterEach, describe, expect, spyOn, test } from 'bun:test';
import { join, resolve } from 'node:path';
import { fileURLToPath } from 'node:url';
import {
	FUNCTION_METRICS_MINUTE_MS,
	functionMetricsTraceDeclaration,
	validateFunctionMetricsBatch,
} from '@rasputin-ai/core';
import {
	transformSource,
	withFunctionMetricDeclarationRegistration,
} from '@rasputin-ai/instrumentation';
import { encodeFunctionPlan } from '@rasputin-ai/recorder';
import { createExecutionMetricsCollector } from '../../src/execution-metrics/execution-metrics-collector';
import {
	installAutomaticExecutionRuntime,
	resetAutomaticExecutionRuntime,
} from '../../src/execution-recorder/automatic-runtime';
import { createExecutionRecorder } from '../../src/execution-recorder/execution-recorder';
import type { PreparedFunctionPlan } from '../../src/execution-recorder/function-plan';
import {
	registerFunctionMetricDeclarations,
	resetFunctionMetricDeclarations,
} from '../../src/function-metrics/function-metric-declaration-registry';
import { createFunctionMetricsCollector } from '../../src/function-metrics/function-metrics-collector';
import { installFunctionMetricDeclarationSink } from '../../src/function-metrics/install-function-metric-declaration-sink';
import { createDynamicDurationSampleBuckets } from '../../src/runtime-timing/dynamic-duration-sampling';
import { observeState } from '../error-state';

const identityRoot = fileURLToPath(
	new URL('../../../instrumentation/fixtures/identity-app/', import.meta.url),
);
const IDENTITY_PATH = join(identityRoot, 'src/billing/create-payment.ts');
const PRODUCER_ID = '00000000-0000-4000-8000-000000000001';

afterEach(() => {
	resetAutomaticExecutionRuntime();
	resetFunctionMetricDeclarations();
});

const collectorFor = (sampledMeasurementFormat = false) =>
	createFunctionMetricsCollector({
		environment: 'local',

		release: 'abcdef1',
		producerId: PRODUCER_ID,
		batchId: () => '00000000-0000-4000-8000-000000000002',
		sampledMeasurementFormat,
	});

const sampling = () => createDynamicDurationSampleBuckets({ nowMs: () => Date.now() });

const prepared = (
	execution: ReturnType<typeof createExecutionRecorder>,
	filePath: string,
	name: string,
): PreparedFunctionPlan => {
	const encoded = encodeFunctionPlan({ filePath, name, line: 1, column: 0 });
	const plan = execution.prepareFunctionPlans([encoded])[0];
	if (!plan) throw new Error('missing plan');
	plan.metricsDeclaration = functionMetricsTraceDeclaration({
		runtimeId: plan.functionId,
	});
	return plan;
};

describe('function metrics runtime', () => {
	test('captured and suppressed async calls share one completion clock with metrics', async () => {
		const collector = collectorFor();
		const execution = createExecutionRecorder(
			{ enabled: true, alwaysCaptureValues: true, maxCapturedCallsPerFunction: 1 },
			{ functionMetrics: collector },
		);
		const plan = prepared(execution, resolve('src/billing/create-payment.ts'), 'getPaymentDetails');
		const scope = execution.createScope({ kind: 'job', name: 'billing' });

		try {
			await scope.run(async () => {
				for (let index = 0; index < 2; index += 1) {
					const handle = execution.enterPreparedFunction(plan, []);
					handle.suspend();
					await Promise.resolve();
					handle.resume();
					expect(handle.leave(index)).toBe(index);
					const clock = spyOn(process.hrtime, 'bigint');
					try {
						handle.end();
						expect(clock).toHaveBeenCalledTimes(1);
					} finally {
						clock.mockRestore();
					}
				}
			});
			expect(execution.getStats()).toMatchObject({
				functionCallsCaptured: 1,
				repeatedCallsSuppressed: 1,
			});
			expect(collector.drain({ flushAll: true })[0]?.minutes[0]).toMatchObject({
				started_calls: 2,
				completed_calls: 2,
				failed_calls: 0,
				duration_sample_count: 2,
				invalid_timing_count: 0,
			});
		} finally {
			scope.finish();
			execution.close();
		}
	});

	test('lightweight sampling omits unselected recorder timings and metric duration samples', () => {
		const collector = collectorFor(true);
		const durationSampler = sampling();
		const execution = createExecutionRecorder(
			{
				enabled: true,
				maxCapturedCallsPerFunction: 100,
			},
			{ functionMetrics: collector, durationSampler },
		);
		const plan = prepared(execution, resolve('src/billing/create-payment.ts'), 'getPaymentDetails');
		const scope = execution.createScope({ kind: 'job', name: 'billing' });
		try {
			scope.run(() => {
				for (let index = 0; index < 30; index += 1) {
					const handle = execution.enterPreparedFunction(plan, []);
					handle.leave(index);
					handle.end();
				}
			});
			const state = observeState(scope, execution, new Error('retain execution'));
			const exits = state?.events.filter((event) => event.type === 'function_exit');
			const measuredExits = exits?.filter((event) => event.durationMs !== undefined) ?? [];
			expect(exits?.length).toBe(30);
			expect(measuredExits.length).toBeGreaterThan(0);
			expect(measuredExits.length).toBeLessThan(30);
			expect(state?.durationSampling).toEqual({ policy: 'progressive' });
			expect(state?.captureProfile.timings).toBe('partial');
			const batch = collector.drain({ flushAll: true })[0];
			expect(batch?.measurement_format).toBe('timing_sampled_v1');
			expect(batch?.minutes[0]).toMatchObject({
				started_calls: 30,
				completed_calls: 30,
				failed_calls: 0,
				invalid_timing_count: 0,
			});
			expect(batch?.minutes[0]?.duration_sample_count).toBe(measuredExits.length);
		} finally {
			scope.finish();
			execution.close();
		}
	});

	test('a completion clock failure still releases the instrumented call', () => {
		const collector = collectorFor();
		const execution = createExecutionRecorder(
			{ enabled: true, alwaysCaptureValues: true },
			{ functionMetrics: collector },
		);
		const plan = prepared(execution, resolve('src/billing/create-payment.ts'), 'getPaymentDetails');
		const scope = execution.createScope({ kind: 'job', name: 'billing' });
		try {
			scope.run(() => {
				const handle = execution.enterPreparedFunction(plan, []);
				expect(handle.leave(42)).toBe(42);
				const clock = spyOn(process.hrtime, 'bigint').mockImplementation(() => {
					throw new Error('clock unavailable');
				});
				try {
					expect(() => handle.end()).not.toThrow();
				} finally {
					clock.mockRestore();
				}
			});
			scope.finish();
			expect(execution.getStats().activeExecutions).toBe(0);
			expect(collector.drain({ flushAll: true })[0]?.minutes[0]).toMatchObject({
				started_calls: 1,
				completed_calls: 1,
				duration_sample_count: 0,
				invalid_timing_count: 1,
			});
		} finally {
			scope.finish();
			execution.close();
		}
	});

	test('counts calls when the journal is exhausted or the history is discarded', () => {
		const collector = collectorFor();
		const execution = createExecutionRecorder(
			{
				enabled: true,
				alwaysCaptureValues: true,
				maxActiveMemoryBytes: 0,
				maxCapturedCallsPerFunction: 1,
				maxEventsPerExecution: 1,
			},
			{ functionMetrics: collector },
		);
		const plan = prepared(execution, resolve('src/billing/create-payment.ts'), 'getPaymentDetails');
		const scope = execution.createScope({ kind: 'job', name: 'billing' });

		const values = scope.run(() => {
			const returned: number[] = [];
			for (let index = 0; index < 4; index += 1) {
				returned.push(execution.runPreparedFunction(plan, [], () => index));
			}
			return returned;
		});
		scope.finish();
		const row = collector.drain({ flushAll: true })[0]?.minutes[0];

		expect(values).toEqual([0, 1, 2, 3]);
		expect(row).toMatchObject({
			started_calls: 4,
			completed_calls: 4,
			failed_calls: 0,
			duration_sample_count: 4,
			invalid_timing_count: 0,
		});
		expect(row?.duration_histogram.length).toBeGreaterThan(0);
		expect(execution.getStats().successfulExecutionsDiscarded).toBeGreaterThan(0);
	});

	test('a skipped route without function calls does not occupy a function-metrics slot', () => {
		for (const enabled of [false, true]) {
			const collector = createFunctionMetricsCollector({
				environment: 'local',
				release: 'abcdef1',
				producerId: PRODUCER_ID,
				batchId: () => '00000000-0000-4000-8000-000000000002',
				limits: { maxExecutionTypes: 1 },
			});
			const execution = createExecutionRecorder({ enabled }, { functionMetrics: collector });
			const skipped = execution.createScope({
				kind: 'http',
				request: { method: 'GET', route: '/skip/fixed' },
			});
			skipped.mergeMetadata({ request: { route: '/orders/:id' } });
			skipped.finish();

			const health = execution.createScope({
				kind: 'http',
				request: { method: 'GET', route: '/health' },
			});
			health.run(() => execution.runFunction('checkHealth', [], () => 'ok'));
			health.finish();

			const batch = collector.drain({ flushAll: true })[0];
			expect(batch?.execution_types).toEqual([{ execution_key: 'http:GET:/health' }]);
			expect(batch?.minutes[0]).toMatchObject({
				started_calls: 1,
				completed_calls: 1,
			});
		}
	});

	test('a disabled recorder still counts metrics when a collector is attached', () => {
		const collector = collectorFor();
		const execution = createExecutionRecorder({ enabled: false }, { functionMetrics: collector });
		const scope = execution.createScope({ kind: 'job', name: 'billing' });
		const value = scope.run(() => execution.runFunction('getPaymentDetails', [], () => 1));
		scope.finish();
		const row = collector.drain({ flushAll: true })[0]?.minutes[0];

		expect(value).toBe(1);
		expect(row).toMatchObject({
			started_calls: 1,
			completed_calls: 1,
			failed_calls: 0,
			duration_sample_count: 1,
		});
		expect(execution.getStats().functionCallsObserved).toBe(0);
	});

	test('a named job records execution start in the original minute', () => {
		for (const enabled of [false, true]) {
			const startMs = Date.parse('2026-11-01T00:00:00.000Z');
			let wall = startMs;
			const executionMetrics = createExecutionMetricsCollector({
				environment: 'local',
				release: 'abcdef1',
				producerId: PRODUCER_ID,
				clock: {
					monotonicNs: () => BigInt(wall - startMs) * 1_000_000n,
					wallTimeMs: () => wall,
				},
				batchId: () => '00000000-0000-4000-8000-000000000003',
			});
			const execution = createExecutionRecorder({ enabled }, { executionMetrics });
			const scope = execution.createScope({ kind: 'job', name: 'billing' });
			const live = executionMetrics.drain({ flushAll: true })[0];
			expect(live?.execution_types).toEqual([{ execution_key: 'job:billing' }]);
			expect(live?.minutes[0]).toMatchObject({
				bucket_start: '2026-11-01T00:00:00.000Z',
				started_executions: 1,
				completed_executions: 0,
			});

			wall += FUNCTION_METRICS_MINUTE_MS;
			scope.finish();
			const finished = executionMetrics.drain({ flushAll: true })[0];
			expect(finished?.execution_types).toEqual([{ execution_key: 'job:billing' }]);
			expect(finished?.minutes[0]).toMatchObject({
				bucket_start: '2026-11-01T00:01:00.000Z',
				started_executions: 0,
				completed_executions: 1,
			});
		}
	});

	test('HTTP credits execution start to the original minute under the final route', () => {
		for (const enabled of [false, true]) {
			const startMs = Date.parse('2026-11-01T00:00:00.000Z');
			let wall = startMs;
			const executionMetrics = createExecutionMetricsCollector({
				environment: 'local',
				release: 'abcdef1',
				producerId: PRODUCER_ID,
				clock: {
					monotonicNs: () => BigInt(wall - startMs) * 1_000_000n,
					wallTimeMs: () => wall,
				},
				batchId: () => '00000000-0000-4000-8000-000000000003',
			});
			const execution = createExecutionRecorder({ enabled }, { executionMetrics });
			const scope = execution.createScope({ kind: 'http', request: { method: 'GET' } });
			scope.mergeMetadata({ request: { route: '/skip/fixed' } });
			scope.mergeMetadata({ request: { route: '/skip/:id' } });
			expect(executionMetrics.drain({ flushAll: true })).toEqual([]);
			wall += FUNCTION_METRICS_MINUTE_MS;
			scope.finish();
			const rows = executionMetrics.drain({ flushAll: true }).flatMap((batch) => {
				const index = batch.execution_types.findIndex(
					(entry) => entry.execution_key === 'http:GET:/skip/:id',
				);
				return batch.minutes.filter((minute) => minute.execution_type_index === index);
			});
			expect(rows).toHaveLength(2);
			expect(rows[0]).toMatchObject({
				bucket_start: '2026-11-01T00:00:00.000Z',
				started_executions: 1,
				completed_executions: 0,
			});
			expect(rows[1]).toMatchObject({
				bucket_start: '2026-11-01T00:01:00.000Z',
				started_executions: 0,
				completed_executions: 1,
			});
		}
	});

	test('a disabled recorder commits execution metrics at finish under the final route', () => {
		const executionMetrics = createExecutionMetricsCollector({
			environment: 'local',
			release: 'abcdef1',
			producerId: PRODUCER_ID,
			batchId: () => '00000000-0000-4000-8000-000000000003',
		});
		const execution = createExecutionRecorder({ enabled: false }, { executionMetrics });
		const scope = execution.createScope({ kind: 'http', request: { method: 'GET' } });
		scope.mergeMetadata({ request: { route: '/skip/fixed' } });
		expect(executionMetrics.drain({ flushAll: true })).toEqual([]);
		scope.mergeMetadata({ request: { route: '/skip/:id' } });
		expect(executionMetrics.drain({ flushAll: true })).toEqual([]);
		scope.finish();
		const batch = executionMetrics.drain({ flushAll: true })[0];
		expect(batch?.execution_types).toEqual([{ execution_key: 'http:GET:/skip/:id' }]);
		expect(batch?.minutes[0]).toMatchObject({
			started_executions: 1,
			completed_executions: 1,
			failed_executions: 0,
		});
	});

	test('an unsupported final key does not count the skipped route when the recorder is off', () => {
		const executionMetrics = createExecutionMetricsCollector({
			environment: 'local',
			release: 'abcdef1',
			producerId: PRODUCER_ID,
			batchId: () => '00000000-0000-4000-8000-000000000003',
		});
		const execution = createExecutionRecorder({ enabled: false }, { executionMetrics });
		const scope = execution.createScope({ kind: 'http', request: { method: 'GET' } });
		scope.mergeMetadata({ request: { route: '/skip/fixed' } });
		scope.mergeMetadata({ request: { route: '/skip/fixed?x=1' } });
		scope.finish();
		const offBatch = executionMetrics.drain({ flushAll: true })[0];
		expect(offBatch?.execution_types).toEqual([]);
		expect(offBatch?.coverage.skipped_unresolved_execution_type).toBe(1);
	});

	test('an unsupported final key does not count the skipped route when the recorder is on', () => {
		const executionMetrics = createExecutionMetricsCollector({
			environment: 'local',
			release: 'abcdef1',
			producerId: PRODUCER_ID,
			batchId: () => '00000000-0000-4000-8000-000000000003',
		});
		const execution = createExecutionRecorder({ enabled: true }, { executionMetrics });
		const scope = execution.createScope({ kind: 'http', request: { method: 'GET' } });
		scope.mergeMetadata({ request: { route: '/skip/fixed' } });
		scope.mergeMetadata({ request: { route: '/skip/fixed?x=1' } });
		scope.finish();
		const onBatch = executionMetrics.drain({ flushAll: true })[0];
		expect(onBatch?.execution_types).toEqual([]);
		expect(onBatch?.coverage.skipped_unresolved_execution_type).toBe(1);
	});

	test('a disabled recorder still samples metrics durations', () => {
		const collector = collectorFor(true);
		const execution = createExecutionRecorder(
			{ enabled: false },
			{ functionMetrics: collector, durationSampler: sampling() },
		);
		const scope = execution.createScope({ kind: 'job', name: 'billing' });
		scope.run(() => {
			const work = execution.trace('getPaymentDetails', (id: number) => id);
			for (let index = 0; index < 16; index += 1) work(index);
		});
		scope.finish();
		const batch = collector.drain({ flushAll: true })[0];
		expect(batch?.measurement_format).toBe('timing_sampled_v1');
		expect(batch?.minutes[0]?.started_calls).toBe(16);
		expect(batch?.minutes[0]?.completed_calls).toBe(16);
		expect(batch?.minutes[0]?.duration_sample_count).toBeLessThan(16);
		expect(batch?.minutes[0]?.duration_sample_count).toBeGreaterThan(0);
		expect(execution.getStats().functionCallsObserved).toBe(0);
	});

	test('an execution type learned after entry does not rewrite the skipped call', () => {
		const collector = collectorFor();
		const execution = createExecutionRecorder(
			{ enabled: true, alwaysCaptureValues: true },
			{ functionMetrics: collector },
		);
		const plan = prepared(execution, resolve('src/billing/create-payment.ts'), 'getPaymentDetails');
		const scope = execution.createScope({ kind: 'http', request: { method: 'GET' } });

		scope.run(() => execution.runPreparedFunction(plan, [], () => 1));
		scope.mergeMetadata({ request: { route: '/payments' } });
		scope.run(() => execution.runPreparedFunction(plan, [], () => 2));
		const batch = collector.drain({ flushAll: true })[0];

		expect(batch?.coverage.skipped_unresolved_execution_type).toBe(1);
		expect(batch?.minutes[0]).toMatchObject({
			started_calls: 1,
			completed_calls: 1,
			duration_sample_count: 1,
		});
		expect(batch?.execution_types).toEqual([{ execution_key: 'http:GET:/payments' }]);
	});

	test('nested scopes keep the execution type captured at entry', () => {
		const collector = collectorFor();
		const execution = createExecutionRecorder(
			{ enabled: true, alwaysCaptureValues: true },
			{ functionMetrics: collector },
		);
		const plan = prepared(execution, resolve('src/billing/create-payment.ts'), 'getPaymentDetails');
		const outer = execution.createScope({ kind: 'job', name: 'billing' });

		outer.run(() => {
			execution.runPreparedFunction(plan, [], () => 1);
			const inner = execution.createScope({ kind: 'job', name: 'refund' });
			inner.run(() => execution.runPreparedFunction(plan, [], () => 2));
			inner.finish();
		});
		const batches = collector.drain({ flushAll: true });
		const rows = batches.flatMap((batch) => batch.minutes);
		const types = batches.flatMap((batch) =>
			batch.execution_types.map((entry) => entry.execution_key),
		);

		expect(rows).toHaveLength(2);
		expect(rows.every((row) => row.started_calls === 1)).toBe(true);
		expect(types.sort()).toEqual(['job:billing', 'job:refund']);
	});

	test('throws, thenables, recursion, and async handles settle once', async () => {
		const collector = collectorFor();
		const execution = createExecutionRecorder(
			{ enabled: true, alwaysCaptureValues: true },
			{ functionMetrics: collector },
		);
		const plan = prepared(execution, resolve('src/billing/create-payment.ts'), 'getPaymentDetails');
		const scope = execution.createScope({ kind: 'job', name: 'billing' });

		await scope.run(async () => {
			expect(() =>
				execution.runPreparedFunction(plan, [], () => {
					throw new Error('nope');
				}),
			).toThrow('nope');

			const recurse = (left: number): number =>
				left === 0 ? 0 : execution.runPreparedFunction(plan, [], () => recurse(left - 1) + 1);
			expect(recurse(2)).toBe(2);

			await expect(execution.runPreparedFunction(plan, [], () => Promise.resolve(5))).resolves.toBe(
				5,
			);
			await expect(
				execution.runPreparedFunction(plan, [], () => Promise.reject(new Error('later'))),
			).rejects.toThrow('later');

			const first = execution.enterPreparedFunction(plan, []);
			const second = execution.enterPreparedFunction(plan, []);
			second.fail(new Error('async'));
			second.end();
			first.end();
		});

		const rows = collector.drain({ flushAll: true }).flatMap((batch) => batch.minutes);
		const started = rows.reduce((sum, row) => sum + row.started_calls, 0);
		const completed = rows.reduce((sum, row) => sum + row.completed_calls, 0);
		const failed = rows.reduce((sum, row) => sum + row.failed_calls, 0);

		const sampled = rows.reduce((sum, row) => sum + row.duration_sample_count, 0);
		expect(started).toBe(1 + 2 + 2 + 2);
		expect(completed).toBe(started);
		expect(failed).toBe(1 + 1 + 1);
		expect(sampled).toBe(completed);
	});

	test('an excluded function runs and is not counted', () => {
		const collector = collectorFor();
		const execution = createExecutionRecorder(
			{ enabled: true, alwaysCaptureValues: true, excludeSources: [/logger/] },
			{ functionMetrics: collector },
		);
		const plan = prepared(execution, resolve('src/excluded.ts'), 'logger');
		const scope = execution.createScope({ kind: 'job', name: 'billing' });
		const value = scope.run(() => execution.runPreparedFunction(plan, [], () => 9));
		const batches = collector.drain({ flushAll: true });

		expect(value).toBe(9);
		expect(plan.excluded).toBe(true);
		expect(batches.flatMap((batch) => batch.minutes)).toEqual([]);
	});

	test('a transformed module produces a valid in-memory batch', async () => {
		const source = `
			function getPaymentDetails() { return 1; }
			function failPayment() { throw new Error('nope'); }
			async function loadPayment() { await Promise.resolve(); return 2; }
		`;
		const filePath = IDENTITY_PATH;
		const transformed = transformSource(source, {
			filePath,
			verifyTransform: false,
			functionMetrics: true,
		});
		if (!transformed?.declarations) throw new Error('missing declarations');
		registerFunctionMetricDeclarations(transformed.declarations);

		const collector = collectorFor();
		const execution = createExecutionRecorder(
			{ enabled: true, alwaysCaptureValues: true },
			{ functionMetrics: collector },
		);
		const uninstall = installAutomaticExecutionRuntime(execution);
		const loaded = new Function(
			`${transformed.code}; return { getPaymentDetails, failPayment, loadPayment };`,
		)() as {
			getPaymentDetails: () => number;
			failPayment: () => never;
			loadPayment: () => Promise<number>;
		};

		const scope = execution.createScope({ kind: 'job', name: 'billing' });
		const payment = scope.run(() => loaded.getPaymentDetails());
		expect(() => scope.run(() => loaded.failPayment())).toThrow('nope');
		await expect(scope.run(() => loaded.loadPayment())).resolves.toBe(2);
		scope.finish();
		uninstall();

		const batches = collector.drain({ flushAll: true });
		const rows = batches.flatMap((batch) => batch.minutes);
		const started = rows.reduce((sum, row) => sum + row.started_calls, 0);
		const completed = rows.reduce((sum, row) => sum + row.completed_calls, 0);
		const failed = rows.reduce((sum, row) => sum + row.failed_calls, 0);
		const stable = batches
			.flatMap((batch) => batch.functions)
			.find((declaration) => declaration.descriptor.identity_kind === 'stable');

		expect(payment).toBe(1);
		const sampled = rows.reduce((sum, row) => sum + row.duration_sample_count, 0);
		expect(started).toBe(3);
		expect(completed).toBe(3);
		expect(failed).toBe(1);
		expect(sampled).toBe(3);
		expect(stable?.descriptor).toMatchObject({
			identity_kind: 'stable',
			source_basis: 'package',
			package_name: '@acme/api',
			binding_name: 'getPaymentDetails',
			path: 'src/billing/create-payment.ts',
		});
		for (const batch of batches) {
			expect(
				validateFunctionMetricsBatch(batch, {
					observedAt: new Date(),
					decodedByteLength: 1024,
				}).ok,
			).toBe(true);
		}
	});

	test('instrumented code without compile-time declarations still counts', () => {
		const source = 'function getPaymentDetails() { return 1; }\n';
		const transformed = transformSource(source, {
			filePath: IDENTITY_PATH,
			verifyTransform: false,
		});
		if (!transformed) throw new Error('expected instrumented module');
		expect(transformed.declarations).toBeUndefined();

		const collector = collectorFor();
		const execution = createExecutionRecorder(
			{ enabled: true, alwaysCaptureValues: true },
			{ functionMetrics: collector },
		);
		const uninstall = installAutomaticExecutionRuntime(execution);
		const loaded = new Function(`${transformed.code}; return { getPaymentDetails };`)() as {
			getPaymentDetails: () => number;
		};

		const scope = execution.createScope({ kind: 'job', name: 'billing' });
		expect(scope.run(() => loaded.getPaymentDetails())).toBe(1);
		scope.finish();
		uninstall();

		const batch = collector.drain({ flushAll: true })[0];
		const row = batch?.minutes[0];
		expect(batch?.measurement_format).toBe('timing_full_v1');
		expect(row).toMatchObject({
			started_calls: 1,
			completed_calls: 1,
			failed_calls: 0,
			duration_sample_count: 1,
		});
		expect((row?.duration_histogram.length ?? 0) > 0).toBe(true);
		expect(batch?.functions[0]?.identity_kind).toBe('release_scoped');
	});

	test('a module that registers declarations after bind still counts', () => {
		const source = 'function getPaymentDetails() { return 1; }\n';
		const filePath = IDENTITY_PATH;
		const transformed = transformSource(source, {
			filePath,
			verifyTransform: false,
			functionMetrics: true,
		});
		if (!transformed?.declarations) throw new Error('missing declarations');
		installFunctionMetricDeclarationSink();
		const collector = collectorFor();
		const execution = createExecutionRecorder(
			{ enabled: true, alwaysCaptureValues: true },
			{ functionMetrics: collector },
		);
		const uninstall = installAutomaticExecutionRuntime(execution);
		const loaded: unknown = new Function(
			`${withFunctionMetricDeclarationRegistration(transformed.code, transformed.declarations)}; return { getPaymentDetails };`,
		)();
		if (typeof loaded !== 'object' || loaded === null) throw new Error('expected module');
		const getPaymentDetails = Reflect.get(loaded, 'getPaymentDetails');
		if (typeof getPaymentDetails !== 'function') throw new Error('expected function');

		const scope = execution.createScope({ kind: 'job', name: 'billing' });
		expect(scope.run(() => getPaymentDetails())).toBe(1);
		scope.finish();
		uninstall();

		const row = collector.drain({ flushAll: true })[0]?.minutes[0];
		expect(row).toMatchObject({ started_calls: 1, completed_calls: 1, duration_sample_count: 1 });
	});

	test('closing the runtime does not seal the collector', () => {
		const collector = collectorFor();
		const execution = createExecutionRecorder(
			{ enabled: true, alwaysCaptureValues: true },
			{ functionMetrics: collector },
		);
		const plan = prepared(execution, resolve('src/billing/create-payment.ts'), 'getPaymentDetails');
		const scope = execution.createScope({ kind: 'job', name: 'billing' });
		scope.run(() => execution.runPreparedFunction(plan, [], () => 1));
		execution.close();
		scope.run(() => execution.runPreparedFunction(plan, [], () => 2));
		const rows = collector.drain({ flushAll: true }).flatMap((batch) => batch.minutes);

		expect(rows[0]).toMatchObject({
			started_calls: 2,
			completed_calls: 2,
			duration_sample_count: 2,
		});
	});
});
