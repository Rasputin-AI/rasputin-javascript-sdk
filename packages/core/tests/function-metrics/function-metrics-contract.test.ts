import { describe, expect, test } from 'bun:test';
import { readdirSync, readFileSync } from 'node:fs';
import { join } from 'node:path';
import { canonicalJson } from '../../src/derivation/canonical-json';
import {
	canonicalizeFunctionIdentityPath,
	functionIdentityCanonicalJson,
	functionIdentityKey,
	validateFunctionIdentityDescriptor,
} from '../../src/function-metrics/function-identity';
import {
	encodeFunctionMetricsBatch,
	functionMetricsBatchDigest,
	validateFunctionMetricsBatch,
} from '../../src/function-metrics/function-metrics-batch';
import {
	isFunctionMetricsBucketInWindow,
	parseFunctionMetricsBucketStart,
} from '../../src/function-metrics/function-metrics-bucket';
import { coalesceFunctionMetricMinutes } from '../../src/function-metrics/function-metrics-coalesce';
import { isCanonicalFunctionMetricsExecutionKey } from '../../src/function-metrics/function-metrics-execution-key';
import {
	durationHistogramBucket,
	functionMetricsHistogramUpperBoundUs,
} from '../../src/function-metrics/function-metrics-histogram';
import {
	FUNCTION_METRICS_HISTOGRAM_BUCKET_COUNT,
	FUNCTION_METRICS_MAX_DECODED_BYTES,
	FUNCTION_METRICS_SCHEMA_VERSION,
} from '../../src/function-metrics/function-metrics-limits';
import { buildGoldenFixtureSet, goldenFixtureDirectory } from './golden-fixtures';

const readBytes = (name: string): Uint8Array =>
	new Uint8Array(readFileSync(join(goldenFixtureDirectory, name)));

const codes = (issues: Array<{ code: string }>): string[] =>
	[...new Set(issues.map((issue) => issue.code))].sort();

const nextPositiveFloat = (value: number): number => {
	const view = new DataView(new ArrayBuffer(8));
	view.setFloat64(0, value);
	view.setBigUint64(0, view.getBigUint64(0) + 1n);
	return view.getFloat64(0);
};

describe('function metrics golden fixtures', () => {
	test('checked-in bytes match the fixture builder', () => {
		const built = buildGoldenFixtureSet();
		const names = [...built.files.keys()].sort();
		expect(readdirSync(goldenFixtureDirectory).sort()).toEqual(names);
		for (const name of names) {
			const expected = built.files.get(name);
			expect(expected).toBeDefined();
			expect(Buffer.from(readBytes(name)).equals(Buffer.from(expected ?? new Uint8Array()))).toBe(
				true,
			);
		}
	});

	test('paths, execution keys, identities, and histogram buckets', () => {
		const golden = buildGoldenFixtureSet().manifest;
		for (const pathCase of golden.paths) {
			expect(canonicalizeFunctionIdentityPath(pathCase.input) ?? null).toBe(pathCase.output);
		}
		for (const keyCase of golden.execution_keys) {
			expect(isCanonicalFunctionMetricsExecutionKey(keyCase.key)).toBe(keyCase.ok);
		}
		const keys = new Set<string>();
		for (const identity of golden.identities) {
			const result = validateFunctionIdentityDescriptor(identity.descriptor);
			if (identity.result === 'accept') {
				expect(result.ok).toBe(true);
				if (!result.ok) continue;
				if (identity.key === undefined || identity.canonical_json === undefined) {
					throw new Error('accepted identity is missing its key');
				}
				expect(functionIdentityKey(result.descriptor)).toBe(identity.key);
				expect(functionIdentityCanonicalJson(result.descriptor)).toBe(identity.canonical_json);
				expect(keys.has(identity.key)).toBe(false);
				keys.add(identity.key);
			} else {
				expect(result.ok).toBe(false);
				if (result.ok) continue;
				if (identity.issues === undefined)
					throw new Error('rejected identity is missing issue codes');
				expect(codes(result.issues)).toEqual(identity.issues);
			}
		}
		expect(functionMetricsHistogramUpperBoundUs(0)).toBe(1);
		expect(FUNCTION_METRICS_HISTOGRAM_BUCKET_COUNT).toBe(295);
		for (const sample of golden.histogram) {
			expect(durationHistogramBucket(sample.duration_us) ?? null).toBe(sample.bucket);
		}
	});

	test('batches accept, reject, and digest the checked-in bytes', () => {
		const golden = buildGoldenFixtureSet().manifest;
		expect(golden.observed_at).toBe('2026-11-01T12:40:00.000Z');
		for (const entry of golden.batches) {
			const bytes = readBytes(`${entry.name}.json`);
			expect(functionMetricsBatchDigest(bytes)).toBe(entry.digest_sha256);
			const payload: unknown = JSON.parse(new TextDecoder().decode(bytes));
			expect(canonicalJson(payload)).toBe(new TextDecoder().decode(bytes));
			const result = validateFunctionMetricsBatch(payload, {
				observedAt: new Date(entry.observed_at),
				decodedByteLength: bytes.byteLength,
			});
			if (entry.result === 'accept') {
				expect(result.ok).toBe(true);
				if (!result.ok) continue;
				expect(result.batch.schema_version).toBe(FUNCTION_METRICS_SCHEMA_VERSION);
				const encoded = encodeFunctionMetricsBatch(result.batch);
				const roundTrip = validateFunctionMetricsBatch(
					JSON.parse(new TextDecoder().decode(encoded)),
					{
						observedAt: new Date(entry.observed_at),
						decodedByteLength: encoded.byteLength,
					},
				);
				expect(roundTrip.ok).toBe(true);
			} else {
				expect(result.ok).toBe(false);
				if (result.ok) continue;
				if (entry.issues === undefined) throw new Error(`${entry.name} is missing issue codes`);
				expect(codes(result.issues)).toEqual(entry.issues);
			}
		}
	});

	test('coalesce sums counters, widens min and max, and refuses unsafe integers', () => {
		const golden = buildGoldenFixtureSet().manifest;
		const merged = coalesceFunctionMetricMinutes(golden.coalesce.rows);
		expect(merged).toEqual({ ok: true, rows: golden.coalesce.merged });
		const overflow = coalesceFunctionMetricMinutes(golden.coalesce_overflow.rows);
		expect(overflow).toEqual({ ok: false, code: 'integer_overflow' });
	});
});

describe('function metrics contract edges', () => {
	test('identity key ignores object key order and excludes coordinates', () => {
		const descriptor = {
			binding_name: 'getPaymentDetails',
			is_static: false,
			declaration_kind: 'method' as const,
			scopes: [{ name: 'PaymentService', kind: 'class' as const }],
			path: 'services/payments/src/billing/create-payment.ts',
			package_name: null,
			source_basis: 'repository' as const,
			identity_kind: 'stable' as const,
			identity_version: 1 as const,
		};
		const reversed = {
			identity_version: 1 as const,
			identity_kind: 'stable' as const,
			source_basis: 'repository' as const,
			package_name: null,
			path: descriptor.path,
			scopes: [{ kind: 'class' as const, name: 'PaymentService' }],
			declaration_kind: 'method' as const,
			binding_name: descriptor.binding_name,
			is_static: false,
		};
		expect(functionIdentityKey(descriptor)).toBe(functionIdentityKey(reversed));
		expect(functionIdentityKey({ ...descriptor, is_static: true })).not.toBe(
			functionIdentityKey(descriptor),
		);
	});

	test('histogram edges are inclusive and non-finite durations are not buckets', () => {
		expect(durationHistogramBucket(0)).toBe(0);
		expect(durationHistogramBucket(-0)).toBe(0);
		expect(durationHistogramBucket(Number.MIN_VALUE)).toBe(1);
		const upper = functionMetricsHistogramUpperBoundUs(1);
		expect(upper).toBeDefined();
		if (upper === undefined) return;
		expect(durationHistogramBucket(upper)).toBe(2);
		expect(durationHistogramBucket(nextPositiveFloat(upper))).toBe(3);
		const last = functionMetricsHistogramUpperBoundUs(292);
		expect(last).toBeDefined();
		if (last === undefined) return;
		expect(durationHistogramBucket(last)).toBe(293);
		expect(durationHistogramBucket(nextPositiveFloat(last))).toBe(294);
		expect(durationHistogramBucket(Number.NaN)).toBeUndefined();
		expect(durationHistogramBucket(Number.POSITIVE_INFINITY)).toBeUndefined();
		expect(durationHistogramBucket(-1)).toBeUndefined();
	});

	test('bucket window includes the oldest open minute and one minute of future skew', () => {
		const observed = Date.parse('2026-11-01T12:40:00.000Z');
		const at = (value: string) => {
			const start = parseFunctionMetricsBucketStart(value);
			expect(start).toBeDefined();
			return isFunctionMetricsBucketInWindow(start ?? 0, observed);
		};
		expect(at('2026-11-01T12:29:00.000Z')).toBe(true);
		expect(at('2026-11-01T12:28:00.000Z')).toBe(false);
		expect(at('2026-11-01T12:41:00.000Z')).toBe(true);
		expect(at('2026-11-01T12:42:00.000Z')).toBe(false);
	});

	test('reordered batch keys still validate and do not keep the original digest', () => {
		const bytes = readBytes('valid-timing-full.json');
		const payload: unknown = JSON.parse(new TextDecoder().decode(bytes));
		expect(payload && typeof payload === 'object' && !Array.isArray(payload)).toBe(true);
		if (!payload || typeof payload !== 'object' || Array.isArray(payload)) return;
		const reversed: Record<string, unknown> = {};
		for (const key of Object.keys(payload).reverse()) reversed[key] = Reflect.get(payload, key);
		const result = validateFunctionMetricsBatch(reversed, {
			observedAt: new Date('2026-11-01T12:40:00.000Z'),
			decodedByteLength: bytes.byteLength,
		});
		expect(result.ok).toBe(true);
		const reorderedBytes = new TextEncoder().encode(JSON.stringify(reversed));
		expect(functionMetricsBatchDigest(reorderedBytes)).not.toBe(functionMetricsBatchDigest(bytes));
	});

	test('a decoded chunk over the byte cap is rejected whole', () => {
		const bytes = readBytes('valid-timing-full.json');
		const payload: unknown = JSON.parse(new TextDecoder().decode(bytes));
		const result = validateFunctionMetricsBatch(payload, {
			observedAt: new Date('2026-11-01T12:40:00.000Z'),
			decodedByteLength: FUNCTION_METRICS_MAX_DECODED_BYTES + 1,
		});
		expect(result.ok).toBe(false);
		if (result.ok) return;
		expect(codes(result.issues)).toEqual(['decoded_payload_too_large']);
	});
});
