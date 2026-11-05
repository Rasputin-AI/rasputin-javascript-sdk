import { describe, expect, test } from 'bun:test';
import { join } from 'node:path';
import { fileURLToPath } from 'node:url';
import {
	encodeFunctionMetricsBatch,
	type FunctionMetricsDeclaration,
	validateFunctionMetricsBatch,
} from '@rasputin-ai/core';
import { transformSource } from '@rasputin-ai/instrumentation';
import { createFunctionMetricsCollector } from '../../src/function-metrics/function-metrics-collector';

const identityRoot = fileURLToPath(
	new URL('../../../instrumentation/fixtures/identity-app/', import.meta.url),
);
const PATH = join(identityRoot, 'src/billing/create-payment.ts');
const SOURCE =
	'export function getPaymentDetails() { return 1; }\nconst one = items.map((item) => item);\nconst two = items.map((item) => item);\n';
const OBSERVED_AT = new Date('2026-11-01T00:00:30.000Z');

const declarationsFor = (source: string, filePath: string) => {
	const transformed = transformSource(source, {
		filePath,
		verifyTransform: false,
		functionMetrics: true,
	});
	const declarations = transformed?.declarations;
	if (!declarations?.length) throw new Error('expected declarations');
	return declarations;
};

const stableOf = (rows: FunctionMetricsDeclaration[], binding = 'getPaymentDetails') => {
	const declaration = rows.find(
		(row) =>
			row.identity_kind === 'stable' &&
			row.descriptor.identity_kind === 'stable' &&
			row.descriptor.binding_name === binding,
	);
	if (!declaration) throw new Error(`missing stable ${binding}`);
	return declaration;
};

const scopedOf = (rows: FunctionMetricsDeclaration[]) => {
	const declaration = rows.find((row) => row.identity_kind === 'release_scoped');
	if (!declaration) throw new Error('missing release-scoped declaration');
	return declaration;
};

const collectorFor = (release: string, producerId: string, batchId: string) =>
	createFunctionMetricsCollector({
		environment: 'local',
		producerId,
		release,
		batchId: () => batchId,
		clock: {
			monotonicNs: () => 0n,
			wallTimeMs: () => OBSERVED_AT.getTime(),
		},
	});

const observe = (
	collector: ReturnType<typeof createFunctionMetricsCollector>,
	declaration: FunctionMetricsDeclaration,
	executionKey: string,
) => {
	collector.completeCall(collector.beginCall({ declaration, executionKey }), false);
};

const encodedBatch = (
	collector: ReturnType<typeof createFunctionMetricsCollector>,
	flushAll = true,
) => {
	const batch = collector.drain({ flushAll })[0];
	if (!batch) throw new Error('expected batch');
	const decoded = encodeFunctionMetricsBatch(batch);
	const validated = validateFunctionMetricsBatch(JSON.parse(new TextDecoder().decode(decoded)), {
		observedAt: OBSERVED_AT,
		decodedByteLength: decoded.byteLength,
	});
	if (!validated.ok) throw new Error('invalid metrics batch');
	return validated.batch;
};

describe('function metrics two-release identity', () => {
	test('line and body edits keep the logical key; renames and moves do not', () => {
		const first = declarationsFor(SOURCE, PATH);
		const shifted = declarationsFor(`\n\n${SOURCE}`, PATH);
		const edited = declarationsFor(SOURCE.replace('return 1', 'return 1 + 2'), PATH);
		const unrelated = declarationsFor(
			`${SOURCE}export function chargePayment() { return 3; }\n`,
			PATH,
		);
		const renamed = declarationsFor(SOURCE.replaceAll('getPaymentDetails', 'fetchPayment'), PATH);
		const moved = declarationsFor(SOURCE, join(identityRoot, 'src/billing/refund-payment.ts'));

		expect(stableOf(first).logical_key).toBe(stableOf(shifted).logical_key);
		expect(stableOf(first).logical_key).toBe(stableOf(edited).logical_key);
		expect(stableOf(first).implementation_fingerprint).not.toBe(
			stableOf(edited).implementation_fingerprint,
		);
		expect(stableOf(first).logical_key).toBe(stableOf(unrelated).logical_key);
		expect(stableOf(unrelated, 'chargePayment').logical_key).not.toBe(stableOf(first).logical_key);
		expect(stableOf(renamed, 'fetchPayment').logical_key).not.toBe(stableOf(first).logical_key);
		expect(stableOf(moved).logical_key).not.toBe(stableOf(first).logical_key);
		expect(scopedOf(first).logical_key).not.toBe(scopedOf(shifted).logical_key);
	});

	test('releases and producers stay separate from the logical function identity', () => {
		const firstDeclarations = declarationsFor(SOURCE, PATH);
		const secondDeclarations = declarationsFor(`\n\n${SOURCE}`, PATH);
		const firstStable = stableOf(firstDeclarations);
		const secondStable = stableOf(secondDeclarations);
		const first = collectorFor(
			'abcdef1',
			'00000000-0000-4000-8000-000000000001',
			'00000000-0000-4000-8000-000000000011',
		);
		const replica = collectorFor(
			'abcdef1',
			'00000000-0000-4000-8000-000000000002',
			'00000000-0000-4000-8000-000000000012',
		);
		const second = collectorFor(
			'abcdef2',
			'00000000-0000-4000-8000-000000000003',
			'00000000-0000-4000-8000-000000000013',
		);

		observe(first, firstStable, 'http:GET:/payments/:id');
		observe(first, firstStable, 'job:billing');
		observe(replica, firstStable, 'http:GET:/payments/:id');
		observe(second, secondStable, 'http:GET:/payments/:id');

		first.seal();
		expect(
			first.beginCall({
				declaration: firstStable,
				executionKey: 'job:billing',
			}),
		).toBeUndefined();

		const restarted = collectorFor(
			'abcdef1',
			'00000000-0000-4000-8000-000000000001',
			'00000000-0000-4000-8000-000000000014',
		);
		observe(restarted, firstStable, 'job:billing');

		const firstBatch = encodedBatch(first);
		const replicaBatch = encodedBatch(replica);
		const secondBatch = encodedBatch(second);
		const restartedBatch = encodedBatch(restarted);

		expect(firstBatch.release).toBe('abcdef1');
		expect(secondBatch.release).toBe('abcdef2');
		expect(firstBatch.producer_id).not.toBe(replicaBatch.producer_id);
		expect(firstBatch.functions[0]?.logical_key).toBe(secondBatch.functions[0]?.logical_key);
		expect(firstBatch.execution_types.map((entry) => entry.execution_key).sort()).toEqual([
			'http:GET:/payments/:id',
			'job:billing',
		]);
		expect(firstBatch.minutes.reduce((sum, row) => sum + row.started_calls, 0)).toBe(2);
		expect(replicaBatch.minutes[0]?.started_calls).toBe(1);
		expect(secondBatch.minutes[0]?.started_calls).toBe(1);
		expect(restartedBatch.minutes[0]?.started_calls).toBe(1);
		expect(firstBatch.batch_id).not.toBe(replicaBatch.batch_id);
	});
});
