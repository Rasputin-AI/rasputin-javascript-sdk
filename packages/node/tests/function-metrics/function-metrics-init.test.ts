import { afterEach, describe, expect, test } from 'bun:test';
import { type TransportFetch, validateFunctionMetricsBatch } from '@rasputin-ai/core';
import { resetExecutionMetricsBindings } from '../../src/execution-metrics/bind-execution-metrics';
import { resetFunctionMetricsBindings } from '../../src/function-metrics/bind-function-metrics';
import { resetFunctionMetricDeclarations } from '../../src/function-metrics/function-metric-declaration-registry';
import { RasputinInit, type RasputinNodeClient } from '../../src/rasputin-init';

const LOCAL_API = 'http://rasputin.test';

const baseOptions = {
	dsn: 'http://rdn_test@localhost/proj_test',
	projectApiKey: 'rp_test',
	environment: 'local' as const,
	release: 'abcdef0',
	apiUrl: LOCAL_API,
	moduleUrl: import.meta.url,
	logSuccess: false,
	installGlobalHandlers: false,
	installTransportSignalHandlers: false,
};

const recordingFetch = () => {
	const requests: Array<{
		url: string;
		body: string | Uint8Array | undefined;
		authorization: string | undefined;
	}> = [];
	const fetchFn: TransportFetch = async (input, init) => {
		const headers = init?.headers;
		const authorization =
			headers instanceof Headers
				? (headers.get('Authorization') ?? undefined)
				: headers && typeof headers === 'object' && !Array.isArray(headers)
					? headers.Authorization
					: undefined;
		requests.push({
			url: String(input),
			authorization: typeof authorization === 'string' ? authorization : undefined,
			body:
				typeof init?.body === 'string' || init?.body instanceof Uint8Array ? init.body : undefined,
		});
		return new Response(null, { status: 204 });
	};
	return { requests, fetchFn };
};

const metricsBatchOf = (body: string | Uint8Array | undefined) => {
	if (body === undefined) throw new Error('missing metrics body');
	const text = typeof body === 'string' ? body : Buffer.from(body).toString('utf8');
	const validated = validateFunctionMetricsBatch(JSON.parse(text), {
		observedAt: new Date(),
		decodedByteLength: text.length,
	});
	if (!validated.ok) throw new Error('invalid metrics batch');
	return validated.batch;
};

const clients: RasputinNodeClient[] = [];

afterEach(async () => {
	while (clients.length) {
		await clients.pop()?.close();
	}
	await resetFunctionMetricsBindings();
	await resetExecutionMetricsBindings();
	resetFunctionMetricDeclarations();
});

describe('RasputinInit function metrics', () => {
	test('exports on valid init and stays off when the client is inert', async () => {
		const recorded = recordingFetch();
		const on = RasputinInit(baseOptions, { fetch: recorded.fetchFn });
		clients.push(on);
		const scope = on.execution.createScope({ kind: 'job', name: 'billing' });
		scope.run(() => on.execution.trace('getPaymentDetails', () => 1)());
		scope.finish();
		await on.flush(200);

		const metricsPosts = recorded.requests.filter((request) =>
			request.url.includes('functionMetrics'),
		);
		expect(metricsPosts.length).toBe(1);
		const batch = metricsBatchOf(metricsPosts[0]?.body);
		expect(batch.measurement_format).toBe('timing_full_v1');
		expect(batch.minutes[0]).toMatchObject({
			started_calls: 1,
			completed_calls: 1,
			duration_sample_count: 1,
		});

		const beforeInert = recorded.requests.length;
		const inert = RasputinInit(
			{ ...baseOptions, enabled: false, functionMetrics: { enabled: true } },
			{ fetch: recorded.fetchFn },
		);
		clients.push(inert);
		await inert.flush(200);
		expect(recorded.requests.length).toBe(beforeInert);
	});

	test('an explicit disable leaves metrics off', async () => {
		const recorded = recordingFetch();
		const client = RasputinInit(
			{ ...baseOptions, functionMetrics: { enabled: false } },
			{ fetch: recorded.fetchFn },
		);
		clients.push(client);
		const scope = client.execution.createScope({ kind: 'job', name: 'billing' });
		scope.run(() => client.execution.trace('getPaymentDetails', () => 1)());
		scope.finish();
		await client.flush(200);
		expect(recorded.requests.some((request) => request.url.includes('functionMetrics'))).toBe(
			false,
		);
	});

	test('exports from a metrics-only runtime and shares one exporter across duplicate init', async () => {
		const recorded = recordingFetch();
		const first = RasputinInit(
			{
				...baseOptions,
				executionRecorder: { enabled: false },
				functionMetrics: { enabled: true },
			},
			{ fetch: recorded.fetchFn },
		);
		const second = RasputinInit(
			{
				...baseOptions,
				executionRecorder: { enabled: false },
				functionMetrics: { enabled: true },
			},
			{ fetch: recorded.fetchFn },
		);
		clients.push(first, second);

		const scope = first.execution.createScope({ kind: 'job', name: 'billing' });
		expect(scope.run(() => first.execution.trace('getPaymentDetails', () => 7)())).toBe(7);
		scope.finish();
		await first.flush(1_000);

		const metricsPosts = recorded.requests.filter((request) =>
			request.url.includes('/ingest/functionMetrics'),
		);
		expect(metricsPosts.length).toBe(1);
		const firstBatch = metricsBatchOf(metricsPosts[0]?.body);
		expect(firstBatch.measurement_format).toBe('timing_full_v1');
		expect(firstBatch.minutes[0]).toMatchObject({
			started_calls: 1,
			completed_calls: 1,
			duration_sample_count: 1,
		});
		expect(first.getStats().recorder.functionCallsObserved).toBe(0);

		await first.close();
		const afterFirst = recorded.requests.filter((request) =>
			request.url.includes('/ingest/functionMetrics'),
		).length;
		const later = second.execution.createScope({ kind: 'job', name: 'billing' });
		later.run(() => second.execution.trace('chargePayment', () => 2)());
		later.finish();
		await second.flush(1_000);
		const afterSecond = recorded.requests.filter((request) =>
			request.url.includes('/ingest/functionMetrics'),
		);
		expect(afterSecond.length).toBeGreaterThan(afterFirst);
		const secondBatch = metricsBatchOf(afterSecond[afterSecond.length - 1]?.body);
		expect(secondBatch.minutes[0]).toMatchObject({
			started_calls: 1,
			completed_calls: 1,
			duration_sample_count: 1,
		});
		expect(secondBatch.batch_id).not.toBe(firstBatch.batch_id);
		expect(secondBatch.functions[0]?.runtime_id).not.toBe(firstBatch.functions[0]?.runtime_id);
	});

	test('mismatched DSN and environment do not collect metrics', async () => {
		const firstRecorded = recordingFetch();
		const secondRecorded = recordingFetch();
		const warnings: string[] = [];
		const original = console.warn;
		console.warn = (...args: unknown[]) => {
			warnings.push(String(args[0]));
		};
		try {
			const first = RasputinInit(
				{
					...baseOptions,
					dsn: 'http://rdn_one@localhost/proj_one',
					executionRecorder: { enabled: false },
					functionMetrics: { enabled: true },
				},
				{ fetch: firstRecorded.fetchFn },
			);
			const second = RasputinInit(
				{
					...baseOptions,
					dsn: 'http://rdn_two@localhost/proj_two',
					environment: 'production',
					executionRecorder: { enabled: false },
					functionMetrics: { enabled: true },
				},
				{ fetch: secondRecorded.fetchFn },
			);
			clients.push(first, second);

			const firstScope = first.execution.createScope({ kind: 'job', name: 'billing' });
			firstScope.run(() => first.execution.trace('getPaymentDetails', () => 1)());
			firstScope.finish();
			const secondScope = second.execution.createScope({ kind: 'job', name: 'refund' });
			expect(secondScope.run(() => second.execution.trace('chargePayment', () => 2)())).toBe(2);
			secondScope.finish();
			await first.flush(1_000);
			await second.flush(1_000);

			const firstPosts = firstRecorded.requests.filter((request) =>
				request.url.includes('/ingest/functionMetrics'),
			);
			const secondPosts = secondRecorded.requests.filter((request) =>
				request.url.includes('/ingest/functionMetrics'),
			);
			expect(warnings.some((line) => line.includes('different configuration'))).toBe(true);
			expect(secondPosts).toEqual([]);
			expect(firstPosts).toHaveLength(1);
			expect(firstPosts[0]?.authorization).toBe('Bearer rdn_one');
			expect(metricsBatchOf(firstPosts[0]?.body).environment).toBe('local');
			expect(metricsBatchOf(firstPosts[0]?.body).release).toBe('abcdef0');
			expect(metricsBatchOf(firstPosts[0]?.body).measurement_format).toBe('timing_full_v1');
			expect(metricsBatchOf(firstPosts[0]?.body).minutes[0]).toMatchObject({
				started_calls: 1,
				completed_calls: 1,
				duration_sample_count: 1,
			});
		} finally {
			console.warn = original;
		}
	});

	test.skipIf(process.env.RASPUTIN_FUNCTION_METRICS_SMOKE !== '1')(
		'smokes a live ingest when RASPUTIN_FUNCTION_METRICS_SMOKE=1',
		async () => {
			const apiUrl = process.env.RASPUTIN_API_URL;
			const dsn = process.env.RASPUTIN_DSN;
			const projectApiKey = process.env.RASPUTIN_PROJECT_API_KEY;
			const release = process.env.RASPUTIN_RELEASE;
			if (!apiUrl || !dsn || !projectApiKey || !release) {
				throw new Error(
					'Set RASPUTIN_API_URL, RASPUTIN_DSN, RASPUTIN_PROJECT_API_KEY, and RASPUTIN_RELEASE',
				);
			}
			const client = RasputinInit({
				dsn,
				projectApiKey,
				apiUrl,
				release,
				environment: 'local',
				logSuccess: false,
				installGlobalHandlers: false,
				installTransportSignalHandlers: false,
				executionRecorder: { enabled: false },
				functionMetrics: { enabled: true },
			});
			clients.push(client);
			const scope = client.execution.createScope({ kind: 'job', name: 'function-metrics-smoke' });
			scope.run(() => client.execution.trace('smokeFunction', () => 1)());
			scope.finish();
			await client.flush(5_000);
		},
	);
});
