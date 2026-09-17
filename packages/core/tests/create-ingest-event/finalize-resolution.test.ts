import { describe, expect, test } from 'bun:test';
import type { IngestStackFrame } from '../../src/create-ingest-event/create-ingest-event-types';
import { finalizeResolution } from '../../src/create-ingest-event/finalize-resolution';

const frame = (
	partial: Partial<IngestStackFrame> & Pick<IngestStackFrame, 'filename'>,
): IngestStackFrame => ({
	in_app: false,
	...partial,
});

describe('finalizeResolution', () => {
	test('leaves none and exact unchanged when paths are repo-relative', () => {
		expect(finalizeResolution('none', [frame({ filename: 'dist/index.js', in_app: true })])).toBe(
			'none',
		);
		expect(
			finalizeResolution('exact', [
				frame({ filename: 'src/thrower.ts', in_app: true, function: 'throwProbe' }),
			]),
		).toBe('exact');
	});

	test('downgrades absolute mapped paths to partial', () => {
		expect(
			finalizeResolution('exact', [frame({ filename: '/app/src/thrower.ts', in_app: false })]),
		).toBe('partial');
	});

	test('downgrades parent-segment mapped paths to partial', () => {
		expect(
			finalizeResolution('exact', [
				frame({ filename: '../packages/shared/src/util.ts', in_app: false }),
			]),
		).toBe('partial');
	});

	test('downgrades exact .ts resolution with zero in_app frames to partial', () => {
		expect(
			finalizeResolution('exact', [
				frame({ filename: 'src/thrower.ts', in_app: false }),
				frame({ filename: 'node:internal/main', in_app: false }),
			]),
		).toBe('partial');
	});
});
