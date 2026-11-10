import { mkdirSync, writeFileSync } from 'node:fs';
import { dirname, join } from 'node:path';
import { fileURLToPath } from 'node:url';
import { canonicalJson } from '../../src/derivation/canonical-json';
import {
	type FunctionIdentityDescriptor,
	functionIdentityCanonicalJson,
	functionIdentityKey,
	validateFunctionIdentityDescriptor,
} from '../../src/function-metrics/function-identity';
import {
	encodeFunctionMetricsBatch,
	functionMetricsBatchDigest,
	validateFunctionMetricsBatch,
} from '../../src/function-metrics/function-metrics-batch';
import { durationHistogramBucket } from '../../src/function-metrics/function-metrics-histogram';
import type {
	FunctionMetricsBatch,
	FunctionMetricsDeclaration,
	FunctionMetricsMinute,
} from '../../src/function-metrics/function-metrics-wire';
import { sha256Hex } from '../../src/generic/sha256-hex';

const OBSERVED_AT = '2026-11-01T12:40:00.000Z';
const BUCKET = '2026-11-01T12:34:00.000Z';
const BUCKET_LATER = '2026-11-01T12:35:00.000Z';
const PRODUCER_ID = '11111111-1111-4111-8111-111111111111';
const RUNTIME_METHOD = 'rf_paymentMethod0000000001';
const RUNTIME_METHOD_COPY = 'rf_paymentMethod0000000002';
const RUNTIME_CALLBACK = 'rf_paymentCallback00000001';
const SOURCE_REVISION = 'abcdef1';

export const goldenFixtureDirectory = join(
	dirname(fileURLToPath(import.meta.url)),
	'../../fixtures/function-metrics',
);

type IdentityCase = {
	name: string;
	descriptor: unknown;
	result: 'accept' | 'reject';
	key?: string;
	canonical_json?: string;
	issues?: string[];
};

type BatchCase = {
	name: string;
	result: 'accept' | 'reject';
	observed_at: string;
	digest_sha256: string;
	issues?: string[];
};

type GoldenManifest = {
	source: string;
	copy: string;
	observed_at: string;
	paths: Array<{ input: string; output: string | null }>;
	execution_keys: Array<{ key: string; ok: boolean }>;
	identities: IdentityCase[];
	histogram: Array<{ duration_us: number; bucket: number | null }>;
	coalesce: {
		rows: FunctionMetricsMinute[];
		merged: FunctionMetricsMinute[];
	};
	coalesce_overflow: { rows: FunctionMetricsMinute[] };
	batches: BatchCase[];
};

export type GoldenFixtureSet = {
	manifest: GoldenManifest;
	files: Map<string, Uint8Array>;
};

const observedAt = new Date(OBSERVED_AT);

const paymentMethod = (): FunctionIdentityDescriptor => ({
	identity_version: 1,
	identity_kind: 'stable',
	source_basis: 'repository',
	package_name: null,
	path: 'services/payments/src/billing/create-payment.ts',
	scopes: [{ kind: 'class', name: 'PaymentService' }],
	declaration_kind: 'method',
	binding_name: 'getPaymentDetails',
	is_static: false,
});

const issueCodes = (issues: Array<{ code: string }>): string[] =>
	[...new Set(issues.map((issue) => issue.code))].sort();

const assertCodes = (actual: string[], expected: readonly string[], label: string): void => {
	const got = [...actual].sort().join(',');
	const want = [...expected].sort().join(',');
	if (got !== want) throw new Error(`${label}: expected ${want} but got ${got}`);
};

const identityCase = (
	name: string,
	descriptor: unknown,
	expected: readonly string[],
): IdentityCase => {
	const result = validateFunctionIdentityDescriptor(descriptor);
	if (expected.length === 0) {
		if (!result.ok) throw new Error(`${name} rejected: ${issueCodes(result.issues).join(',')}`);
		return {
			name,
			descriptor,
			result: 'accept',
			key: functionIdentityKey(result.descriptor),
			canonical_json: functionIdentityCanonicalJson(result.descriptor),
		};
	}
	if (result.ok) throw new Error(`${name} accepted`);
	const issues = issueCodes(result.issues);
	assertCodes(issues, expected, name);
	return { name, descriptor, result: 'reject', issues };
};

const emptyTiming = {
	duration_sample_count: 0,
	duration_sample_sum_us: 0,
	duration_sample_min_us: null,
	duration_sample_max_us: null,
	duration_histogram: [] as Array<[number, number]>,
	invalid_timing_count: 0,
};

const timingFrom = (
	durations: readonly number[],
	invalidTiming: number,
): Pick<
	FunctionMetricsMinute,
	| 'duration_sample_count'
	| 'duration_sample_sum_us'
	| 'duration_sample_min_us'
	| 'duration_sample_max_us'
	| 'duration_histogram'
	| 'invalid_timing_count'
> => {
	const counts = new Map<number, number>();
	for (const duration of durations) {
		const bucket = durationHistogramBucket(duration);
		if (bucket === undefined) throw new Error(`duration ${duration} has no bucket`);
		counts.set(bucket, (counts.get(bucket) ?? 0) + 1);
	}
	return {
		duration_sample_count: durations.length,
		duration_sample_sum_us: durations.reduce((total, duration) => total + duration, 0),
		duration_sample_min_us: durations.length === 0 ? null : Math.min(...durations),
		duration_sample_max_us: durations.length === 0 ? null : Math.max(...durations),
		duration_histogram: [...counts.entries()].sort((left, right) => left[0] - right[0]),
		invalid_timing_count: invalidTiming,
	};
};

const declaration = (
	runtimeId: string,
	descriptor: FunctionIdentityDescriptor,
	sourceRange: FunctionMetricsDeclaration['source_range'],
	fingerprint: string | null,
): FunctionMetricsDeclaration => ({
	runtime_id: runtimeId,
	logical_key: functionIdentityKey(descriptor),
	identity_kind: descriptor.identity_kind,
	descriptor,
	source_range: sourceRange,
	implementation_fingerprint: fingerprint,
});

const methodDeclaration = (): FunctionMetricsDeclaration =>
	declaration(
		RUNTIME_METHOD,
		paymentMethod(),
		{ start_line: 152, start_column: 2, end_line: 168, end_column: 1 },
		`fp1_${sha256Hex('function-metrics-contract-fixture')}`,
	);

const callbackDescriptor = (): FunctionIdentityDescriptor => ({
	identity_version: 1,
	identity_kind: 'release_scoped',

	declaration_id: RUNTIME_CALLBACK,
});

const callbackDeclaration = (): FunctionMetricsDeclaration =>
	declaration(RUNTIME_CALLBACK, callbackDescriptor(), null, null);

const coverage = (buckets: string[], skipped = 0): FunctionMetricsBatch['coverage'] => ({
	covered_bucket_starts: buckets,
	skipped_unresolved_execution_type: skipped,
	dropped_active_series: 0,
	dropped_byte_budget: 0,
	dropped_queue_budget: 0,
	dropped_late_completion: 0,
	dropped_unexportable: 0,
});

const batchId = (suffix: string): string => `22222222-2222-4222-8222-${suffix.padStart(12, '0')}`;

const baseBatch = (): FunctionMetricsBatch => ({
	schema_version: 1,
	measurement_format: 'timing_full_v1',
	producer_id: PRODUCER_ID,
	batch_id: batchId('1'),
	environment: 'production',
	release: SOURCE_REVISION,
	functions: [methodDeclaration()],
	execution_types: [{ execution_key: 'http:GET:/payments/:id' }],
	minutes: [
		{
			function_index: 0,
			execution_type_index: 0,
			bucket_start: BUCKET,
			started_calls: 4,
			completed_calls: 5,
			failed_calls: 2,
			...timingFrom([100, 100, 100, 100], 1),
		},
	],
	coverage: coverage([BUCKET], 3),
});

const timingFullBatch = (): FunctionMetricsBatch => ({
	schema_version: 1,
	measurement_format: 'timing_full_v1',
	producer_id: PRODUCER_ID,
	batch_id: batchId('2'),
	environment: 'staging',
	release: SOURCE_REVISION,
	functions: [methodDeclaration(), callbackDeclaration()],
	execution_types: [
		{ execution_key: 'http:GET:/payments/:id' },
		{ execution_key: 'job:billing.charge' },
	],
	minutes: [
		{
			function_index: 0,
			execution_type_index: 0,
			bucket_start: BUCKET,
			started_calls: 10,
			completed_calls: 8,
			failed_calls: 1,
			...timingFrom([100, 100, 100, 100, 1000, 1000, 1000], 1),
		},
		{
			function_index: 1,
			execution_type_index: 1,
			bucket_start: BUCKET_LATER,
			started_calls: 2,
			completed_calls: 2,
			failed_calls: 2,
			...timingFrom([40, 40], 0),
		},
	],
	coverage: coverage([BUCKET, BUCKET_LATER], 1),
});

const duplicateMinuteBatch = (): FunctionMetricsBatch => ({
	schema_version: 1,
	measurement_format: 'timing_full_v1',
	producer_id: PRODUCER_ID,
	batch_id: batchId('4'),
	environment: 'local',
	release: 'abcdef1',
	functions: [
		declaration(
			RUNTIME_METHOD,
			paymentMethod(),
			{ start_line: 10, start_column: 1, end_line: 12, end_column: 2 },
			null,
		),
	],
	execution_types: [{ execution_key: 'scheduled:nightly' }],
	minutes: [
		{
			function_index: 0,
			execution_type_index: 0,
			bucket_start: BUCKET,
			started_calls: 1,
			completed_calls: 1,
			failed_calls: 0,
			...timingFrom([250], 0),
		},
		{
			function_index: 0,
			execution_type_index: 0,
			bucket_start: BUCKET,
			started_calls: 2,
			completed_calls: 0,
			failed_calls: 0,
			...emptyTiming,
		},
	],
	coverage: coverage([BUCKET]),
});

const replaceMinute = (
	batch: FunctionMetricsBatch,
	index: number,
	patch: Partial<FunctionMetricsMinute>,
): FunctionMetricsBatch => {
	const minutes = batch.minutes.map((minute, minuteIndex) =>
		minuteIndex === index ? { ...minute, ...patch } : minute,
	);
	return { ...batch, minutes };
};

const encodePayload = (value: unknown): Uint8Array =>
	new TextEncoder().encode(canonicalJson(value));

const batchCase = (
	name: string,
	value: unknown,
	expected: readonly string[],
	when = OBSERVED_AT,
): { case: BatchCase; bytes: Uint8Array } => {
	const bytes = value === null ? new Uint8Array([91, 93]) : encodePayload(value);
	const payload: unknown = value === null ? [] : value;
	const result = validateFunctionMetricsBatch(payload, {
		observedAt: new Date(when),
		decodedByteLength: bytes.byteLength,
	});
	if (expected.length === 0) {
		if (!result.ok) throw new Error(`${name} rejected: ${issueCodes(result.issues).join(',')}`);
		return {
			case: {
				name,
				result: 'accept',
				observed_at: when,
				digest_sha256: functionMetricsBatchDigest(bytes),
			},
			bytes,
		};
	}
	if (result.ok) throw new Error(`${name} accepted`);
	const issues = issueCodes(result.issues);
	assertCodes(issues, expected, name);
	return {
		case: {
			name,
			result: 'reject',
			observed_at: when,
			digest_sha256: functionMetricsBatchDigest(bytes),
			issues,
		},
		bytes,
	};
};

const roundTripNumber = (value: number): number => {
	const parsed: unknown = JSON.parse(JSON.stringify(value));
	if (typeof parsed !== 'number' || parsed !== value) {
		throw new Error(`duration ${value} does not round-trip through JSON`);
	}
	return parsed;
};

const histogramSamples = (): GoldenManifest['histogram'] => {
	const durations = [
		0,
		-1,
		1,
		roundTripNumber(2 ** (1 / 8)),
		roundTripNumber(2 ** (292 / 8)),
		1000,
		1_000_000_000_000,
	];
	return durations.map((duration) => ({
		duration_us: duration,
		bucket: durationHistogramBucket(duration) ?? null,
	}));
};

const coalesceRows = (): { rows: FunctionMetricsMinute[]; merged: FunctionMetricsMinute[] } => {
	const first: FunctionMetricsMinute = {
		function_index: 0,
		execution_type_index: 1,
		bucket_start: BUCKET_LATER,
		started_calls: 1,
		completed_calls: 2,
		failed_calls: 0,
		...timingFrom([500, 1000], 0),
	};
	const second: FunctionMetricsMinute = {
		function_index: 0,
		execution_type_index: 1,
		bucket_start: BUCKET_LATER,
		started_calls: 3,
		completed_calls: 1,
		failed_calls: 1,
		...timingFrom([100], 0),
	};
	const third: FunctionMetricsMinute = {
		function_index: 1,
		execution_type_index: 0,
		bucket_start: BUCKET,
		started_calls: 4,
		completed_calls: 0,
		failed_calls: 0,
		...emptyTiming,
	};
	return {
		rows: [second, third, first],
		merged: [
			{
				function_index: 0,
				execution_type_index: 1,
				bucket_start: BUCKET_LATER,
				started_calls: 4,
				completed_calls: 3,
				failed_calls: 1,
				duration_sample_count: 3,
				duration_sample_sum_us: 1600,
				duration_sample_min_us: 100,
				duration_sample_max_us: 1000,
				duration_histogram: timingFrom([500, 1000, 100], 0).duration_histogram,
				invalid_timing_count: 0,
			},
			third,
		],
	};
};

const shiftedDeclaration = (): FunctionMetricsBatch => {
	const descriptor: FunctionIdentityDescriptor = {
		identity_version: 1,
		identity_kind: 'release_scoped',

		declaration_id: RUNTIME_METHOD_COPY,
	};
	const batch = timingFullBatch();
	const functions = [...batch.functions];
	functions[1] = declaration(RUNTIME_CALLBACK, descriptor, null, null);
	return { ...batch, functions };
};

const duplicateStable = (): FunctionMetricsBatch => {
	const batch = baseBatch();
	return {
		...batch,
		functions: [
			methodDeclaration(),
			declaration(
				RUNTIME_METHOD_COPY,
				paymentMethod(),
				{ start_line: 152, start_column: 2, end_line: 168, end_column: 1 },
				null,
			),
		],
	};
};

const identityConflict = (): FunctionMetricsBatch => {
	const batch = duplicateStable();
	const functions = batch.functions.map((entry) => ({
		...entry,
		descriptor: { ...entry.descriptor },
	}));
	const second = functions[1];
	const first = functions[0];
	if (!second || !first || second.descriptor.identity_kind !== 'stable') {
		throw new Error('identity conflict fixture was not stable');
	}
	second.descriptor = { ...second.descriptor, binding_name: 'refundPayment' };
	second.logical_key = first.logical_key;
	return { ...batch, functions };
};

export const buildGoldenFixtureSet = (): GoldenFixtureSet => {
	const files = new Map<string, Uint8Array>();
	const batches: BatchCase[] = [];
	const add = (name: string, value: unknown, expected: readonly string[]) => {
		const built = batchCase(name, value, expected);
		batches.push(built.case);
		files.set(`${name}.json`, built.bytes);
	};

	add('valid-timing-production', baseBatch(), []);
	add('valid-timing-full', timingFullBatch(), []);
	add(
		'valid-timing-sampled',
		{
			...timingFullBatch(),
			measurement_format: 'timing_sampled_v1',
			batch_id: batchId('5'),
			minutes: [
				{
					function_index: 0,
					execution_type_index: 0,
					bucket_start: BUCKET,
					started_calls: 10,
					completed_calls: 8,
					failed_calls: 1,
					...timingFrom([100, 1000], 1),
				},
				{
					function_index: 1,
					execution_type_index: 1,
					bucket_start: BUCKET_LATER,
					started_calls: 2,
					completed_calls: 2,
					failed_calls: 2,
					...emptyTiming,
				},
			],
		},
		[],
	);
	add('valid-duplicate-minute', duplicateMinuteBatch(), []);
	add('invalid-fractional-count', replaceMinute(baseBatch(), 0, { started_calls: 1.5 }), [
		'invalid_count',
	]);
	add('invalid-failed-exceeds-completed', replaceMinute(baseBatch(), 0, { failed_calls: 9 }), [
		'failed_exceeds_completed',
	]);
	add('invalid-dictionary-index', replaceMinute(baseBatch(), 0, { function_index: 3 }), [
		'invalid_dictionary_index',
	]);
	add('invalid-histogram-sum', replaceMinute(timingFullBatch(), 0, { duration_sample_count: 6 }), [
		'full_timing_sample_mismatch',
		'histogram_count_mismatch',
	]);
	add(
		'invalid-full-timing-mismatch',
		replaceMinute(timingFullBatch(), 0, { completed_calls: 10, failed_calls: 1 }),
		['full_timing_sample_mismatch'],
	);
	add(
		'invalid-sampled-overcount',
		{
			...replaceMinute(timingFullBatch(), 0, {
				completed_calls: 1,
				failed_calls: 0,
				...timingFrom([100, 100], 0),
			}),
			measurement_format: 'timing_sampled_v1',
			batch_id: batchId('6'),
		},
		['invalid_count'],
	);
	add(
		'invalid-unknown-format',
		Object.assign(timingFullBatch(), { measurement_format: 'counts_only' }),
		['invalid_measurement_format'],
	);
	add(
		'invalid-identity-key',
		{ ...baseBatch(), functions: [{ ...methodDeclaration(), logical_key: '0'.repeat(64) }] },
		['identity_key_mismatch'],
	);
	add('invalid-duplicate-stable-identity', duplicateStable(), ['duplicate_stable_identity']);
	add('invalid-identity-conflict', identityConflict(), [
		'identity_conflict',
		'identity_key_mismatch',
	]);
	add('invalid-release', { ...baseBatch(), release: 'not-a-commit' }, ['invalid_source_revision']);
	add('invalid-declaration-id-mismatch', shiftedDeclaration(), ['declaration_id_mismatch']);
	add(
		'invalid-duplicate-execution-type',
		{
			...baseBatch(),
			execution_types: [
				{ execution_key: 'http:GET:/payments/:id' },
				{ execution_key: 'http:GET:/payments/:id' },
			],
		},
		['duplicate_execution_type'],
	);
	add(
		'invalid-execution-key',
		{ ...baseBatch(), execution_types: [{ execution_key: 'http:GET:/payments?id=1' }] },
		['invalid_execution_key'],
	);
	add('invalid-unknown-field', { ...baseBatch(), project_id: 'proj_123' }, ['unknown_field']);
	const late = '2026-11-01T10:00:00.000Z';
	add(
		'invalid-late-bucket',
		{
			...replaceMinute(baseBatch(), 0, { bucket_start: late }),
			coverage: coverage([late]),
		},
		['bucket_outside_window'],
	);
	const future = '2026-11-01T12:42:00.000Z';
	add(
		'invalid-future-bucket',
		{
			...replaceMinute(baseBatch(), 0, { bucket_start: future }),
			coverage: coverage([future]),
		},
		['bucket_outside_window'],
	);
	add(
		'invalid-counter-overflow',
		{
			...baseBatch(),
			minutes: [
				{
					function_index: 0,
					execution_type_index: 0,
					bucket_start: BUCKET,
					started_calls: Number.MAX_SAFE_INTEGER,
					completed_calls: 0,
					failed_calls: 0,
					...emptyTiming,
				},
				{
					function_index: 0,
					execution_type_index: 0,
					bucket_start: BUCKET,
					started_calls: 1,
					completed_calls: 0,
					failed_calls: 0,
					...emptyTiming,
				},
			],
		},
		['integer_overflow'],
	);
	const notObject = batchCase('invalid-not-object', null, ['invalid_type']);
	batches.push(notObject.case);
	files.set('invalid-not-object.json', notObject.bytes);

	const fullCheck = validateFunctionMetricsBatch(timingFullBatch(), {
		observedAt,
		decodedByteLength: encodeFunctionMetricsBatch(timingFullBatch()).byteLength,
	});
	if (!fullCheck.ok) throw new Error('timing-full encode drifted');

	const manifest: GoldenManifest = {
		source: 'rasputin-javascript-sdk/packages/core/fixtures/function-metrics',
		copy: 'rasputin/packages/~core/lib/function-metrics/fixtures',
		observed_at: OBSERVED_AT,
		paths: [
			{ input: 'services\\payments\\src\\a.ts', output: 'services/payments/src/a.ts' },
			{ input: './src/a.ts', output: 'src/a.ts' },
			{ input: 'src//a.ts', output: 'src/a.ts' },
			{ input: 'Src/A.ts', output: 'Src/A.ts' },
			{ input: '/src/a.ts', output: null },
			{ input: '../a.ts', output: null },
			{ input: 'C:/src/a.ts', output: null },
			{ input: 'src/a.ts?raw=1', output: null },
			{ input: 'node:fs', output: null },
		],
		execution_keys: [
			{ key: 'http:GET:/payments/:id', ok: true },
			{ key: 'job:billing.charge', ok: true },
			{ key: 'scheduled:nightly', ok: true },
			{ key: 'custom:replay', ok: true },
			{ key: 'serverless:render', ok: true },
			{ key: 'http:get:/payments/:id', ok: false },
			{ key: 'http:GET:/payments?id=1', ok: false },
			{ key: 'http://payments', ok: false },
			{ key: 'interaction:click', ok: false },
			{ key: 'job:', ok: false },
		],
		identities: [
			identityCase('repository-method', paymentMethod(), []),
			identityCase(
				'package-basis',
				{
					...paymentMethod(),
					source_basis: 'package',
					package_name: '@acme/payments',
					path: 'src/billing/create-payment.ts',
				},
				[],
			),
			identityCase(
				'static-method',
				{ ...paymentMethod(), is_static: true, binding_name: 'create' },
				[],
			),
			identityCase(
				'getter',
				{ ...paymentMethod(), declaration_kind: 'getter', binding_name: 'id' },
				[],
			),
			identityCase(
				'arrow-binding',
				{
					...paymentMethod(),
					scopes: [],
					declaration_kind: 'arrow',
					binding_name: 'getPaymentDetails',
				},
				[],
			),
			identityCase(
				'nested-scope',
				{
					...paymentMethod(),
					scopes: [
						{ kind: 'function', name: 'createPayment' },
						{ kind: 'object', name: 'handlers' },
					],
				},
				[],
			),
			identityCase('release-scoped-callback', callbackDescriptor(), []),
			identityCase('parent-path', { ...paymentMethod(), path: '../create-payment.ts' }, [
				'invalid_path',
			]),
			identityCase('anonymous-binding', { ...paymentMethod(), binding_name: '(anonymous)' }, [
				'invalid_binding_name',
			]),
			identityCase(
				'repository-with-package',
				{ ...paymentMethod(), package_name: '@acme/payments' },
				['package_basis_mismatch'],
			),
			identityCase(
				'static-constructor',
				{
					...paymentMethod(),
					declaration_kind: 'constructor',
					is_static: true,
					binding_name: 'constructor',
				},
				['invalid_static'],
			),
		],
		histogram: histogramSamples(),
		coalesce: coalesceRows(),
		coalesce_overflow: {
			rows: [
				{
					function_index: 0,
					execution_type_index: 0,
					bucket_start: BUCKET,
					started_calls: Number.MAX_SAFE_INTEGER,
					completed_calls: 0,
					failed_calls: 0,
					...emptyTiming,
				},
				{
					function_index: 0,
					execution_type_index: 0,
					bucket_start: BUCKET,
					started_calls: 1,
					completed_calls: 0,
					failed_calls: 0,
					...emptyTiming,
				},
			],
		},
		batches,
	};

	const differentKeys = new Set(
		manifest.identities.flatMap((entry) => (entry.key ? [entry.key] : [])),
	);
	if (
		differentKeys.size !== manifest.identities.filter((entry) => entry.result === 'accept').length
	) {
		throw new Error('accepted identity fixtures collided');
	}

	files.set('manifest.json', new TextEncoder().encode(`${JSON.stringify(manifest, null, '\t')}\n`));
	return { manifest, files };
};

if (import.meta.main) {
	const { files } = buildGoldenFixtureSet();
	mkdirSync(goldenFixtureDirectory, { recursive: true });
	for (const [name, bytes] of files) {
		writeFileSync(join(goldenFixtureDirectory, name), bytes);
	}
	console.log(`wrote ${files.size} function-metrics fixtures`);
}
