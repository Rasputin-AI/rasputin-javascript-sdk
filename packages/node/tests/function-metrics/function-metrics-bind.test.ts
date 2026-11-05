import { afterEach, describe, expect, test } from 'bun:test';
import {
	functionMetricsTraceDeclaration,
	type TransportFetch,
	validateFunctionMetricsBatch,
} from '@rasputin-ai/core';
import {
	bindFunctionMetrics,
	type FunctionMetricsBindings,
	releaseFunctionMetricsBindings,
	resetFunctionMetricsBindings,
} from '../../src/function-metrics/bind-function-metrics';
import {
	functionMetricDeclarationFor,
	resetFunctionMetricDeclarations,
} from '../../src/function-metrics/function-metric-declaration-registry';

const recordingFetch = () => {
	const requests: Array<{ authorization: string | undefined; body: string | Uint8Array }> = [];
	const fetchFn: TransportFetch = async (_input, init) => {
		const headers = init?.headers;
		const authorization =
			headers instanceof Headers
				? (headers.get('Authorization') ?? undefined)
				: headers && typeof headers === 'object' && !Array.isArray(headers)
					? headers.Authorization
					: undefined;
		const body = init?.body;
		if (typeof body === 'string' || body instanceof Uint8Array) {
			requests.push({
				authorization: typeof authorization === 'string' ? authorization : undefined,
				body,
			});
		}
		return new Response(null, { status: 204 });
	};
	return { requests, fetchFn };
};

const bind = (input: {
	ingestToken: string;
	environment?: 'local' | 'staging' | 'production';
	apiUrl?: string;
	release?: string;
	fetch: TransportFetch;
}) =>
	bindFunctionMetrics({
		options: { enabled: true },
		clientEnabled: true,
		environment: input.environment ?? 'local',
		release: input.release ?? 'abcdef0',
		ingestToken: input.ingestToken,
		apiUrl: input.apiUrl ?? 'http://rasputin.test',
		fetch: input.fetch,
	});

const observe = (bindings: FunctionMetricsBindings, runtimeId: string) => {
	const call = bindings.collector.beginCall({
		declaration: functionMetricsTraceDeclaration({ runtimeId }),
		executionKey: 'job:billing',
	});
	bindings.collector.completeCall(call, false);
};

const batchOf = (body: string | Uint8Array) => {
	const text = typeof body === 'string' ? body : Buffer.from(body).toString('utf8');
	const validated = validateFunctionMetricsBatch(JSON.parse(text), {
		observedAt: new Date(),
		decodedByteLength: text.length,
	});
	if (!validated.ok) throw new Error('invalid metrics batch');
	return validated.batch;
};

afterEach(async () => {
	await resetFunctionMetricsBindings();
	resetFunctionMetricDeclarations();
});

describe('bindFunctionMetrics ownership', () => {
	test('identical initialization shares a collector and closing one does not seal it', async () => {
		const recorded = recordingFetch();
		const first = bind({ ingestToken: 'rdn_shared', fetch: recorded.fetchFn });
		const second = bind({ ingestToken: 'rdn_shared', fetch: recorded.fetchFn });
		if (!first || !second) throw new Error('expected bindings');
		expect(first.collector).toBe(second.collector);

		observe(first, 'rf_one');
		await first.exporter.flush(1_000);
		await releaseFunctionMetricsBindings(first);
		await releaseFunctionMetricsBindings(first);

		observe(second, 'rf_two');
		await second.exporter.flush(1_000);
		await releaseFunctionMetricsBindings(second);
		await releaseFunctionMetricsBindings(second);

		expect(recorded.requests).toHaveLength(2);
		expect(
			recorded.requests.every((request) => request.authorization === 'Bearer rdn_shared'),
		).toBe(true);
		expect(batchOf(recorded.requests[0]?.body ?? '').measurement_format).toBe('timing_full_v1');
		expect(batchOf(recorded.requests[0]?.body ?? '').minutes[0]).toMatchObject({
			started_calls: 1,
			completed_calls: 1,
			duration_sample_count: 1,
		});
		expect(batchOf(recorded.requests[0]?.body ?? '').functions[0]?.runtime_id).toBe('rf_one');
		expect(batchOf(recorded.requests[1]?.body ?? '').minutes[0]).toMatchObject({
			started_calls: 1,
			completed_calls: 1,
			duration_sample_count: 1,
		});
		expect(batchOf(recorded.requests[1]?.body ?? '').functions[0]?.runtime_id).toBe('rf_two');
		expect(
			second.collector.beginCall({
				declaration: functionMetricsTraceDeclaration({
					runtimeId: 'rf_three',
				}),
				executionKey: 'job:billing',
			}),
		).toBeUndefined();
	});

	test('incompatible initialization is rejected and uploads stay with the first client', async () => {
		const firstRecorded = recordingFetch();
		const secondRecorded = recordingFetch();
		const warnings: string[] = [];
		const original = console.warn;
		console.warn = (...args: unknown[]) => {
			warnings.push(String(args[0]));
		};
		try {
			const first = bind({
				ingestToken: 'rdn_one',

				environment: 'local',
				apiUrl: 'http://one.test',
				fetch: firstRecorded.fetchFn,
			});
			const second = bind({
				ingestToken: 'rdn_two',

				environment: 'production',
				apiUrl: 'http://two.test',
				fetch: secondRecorded.fetchFn,
			});
			if (!first) throw new Error('expected first bindings');
			expect(second).toBeUndefined();
			expect(warnings.some((line) => line.includes('different configuration'))).toBe(true);

			const register = Reflect.get(globalThis, '__rasputinRegisterFunctionMetricDeclarations');
			if (typeof register !== 'function') throw new Error('expected declaration sink');
			Reflect.apply(register, undefined, [
				[functionMetricsTraceDeclaration({ runtimeId: 'rf_from_b' })],
			]);
			const stored = functionMetricDeclarationFor('rf_from_b');
			expect(stored?.descriptor).toMatchObject({
				identity_kind: 'release_scoped',
			});

			const call = first.collector.beginCall({
				declaration: stored,
				executionKey: 'job:billing',
			});
			first.collector.completeCall(call, false);
			await first.exporter.flush(1_000);

			expect(secondRecorded.requests).toEqual([]);
			expect(firstRecorded.requests).toHaveLength(1);
			expect(firstRecorded.requests[0]?.authorization).toBe('Bearer rdn_one');
			expect(batchOf(firstRecorded.requests[0]?.body ?? '').release).toBe('abcdef0');
			expect(batchOf(firstRecorded.requests[0]?.body ?? '').functions[0]?.runtime_id).toBe(
				'rf_from_b',
			);
			expect(batchOf(firstRecorded.requests[0]?.body ?? '').minutes[0]).toMatchObject({
				started_calls: 1,
				completed_calls: 1,
			});

			await releaseFunctionMetricsBindings(first);
		} finally {
			console.warn = original;
		}
	});
});
