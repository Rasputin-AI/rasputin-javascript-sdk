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

	test('downgrades leftover generated SvelteKit or adapter output to partial', () => {
		expect(
			finalizeResolution('exact', [
				frame({
					filename: '.svelte-kit/output/server/entries/pages/boom/_page.server.ts.js',
					in_app: true,
					function: 'load',
				}),
			]),
		).toBe('partial');
		expect(
			finalizeResolution('exact', [
				frame({ filename: 'build/server/chunks/5-DgcTMgRk.js', in_app: true }),
				frame({ filename: 'src/exports/internal/event.js', in_app: false }),
			]),
		).toBe('partial');
		expect(
			finalizeResolution('none', [
				frame({ filename: '.svelte-kit/output/server/index.js', in_app: true }),
			]),
		).toBe('none');
	});

	test('keeps exact when frames already point at original application sources', () => {
		expect(
			finalizeResolution('exact', [
				frame({ filename: 'src/routes/boom/+page.server.ts', in_app: true, function: 'load' }),
				frame({ filename: 'src/routes/ssr-error/+page.svelte', in_app: true }),
			]),
		).toBe('exact');
	});
});
