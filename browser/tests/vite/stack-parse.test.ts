import { describe, expect, test } from 'bun:test';
import {
	parseStackFrames,
	resolveProductionStack,
} from '../../src/vite/resolve-production-stack.ts';

describe('production stack parsing', () => {
	test('parses Chromium and Firefox frames and matches asset basenames', () => {
		const stack = [
			'TypeError: cannot read code',
			'    at explode (http://127.0.0.1:4173/assets/explode-abc.js:1:40)',
			'explode@http://127.0.0.1:4173/assets/explode-abc.js:1:40',
		].join('\n');
		expect(parseStackFrames(stack)).toEqual([
			{
				name: 'explode',
				url: 'http://127.0.0.1:4173/assets/explode-abc.js',
				line: 1,
				column: 40,
			},
			{
				name: 'explode',
				url: 'http://127.0.0.1:4173/assets/explode-abc.js',
				line: 1,
				column: 40,
			},
		]);
		const resolved = resolveProductionStack(stack, {
			schemaVersion: 1,
			buildId: 'test',
			release: 'test',
			functions: [],
			identities: [],
			callSites: [],
			destructures: [],
			expressionSites: [],
			verificationFailed: [],
			classification: { full: 0, structure: 0, skip: 0, reactiveSparse: 0, expressionSites: 0 },
			debugImages: [
				{
					debugId: '00000000-0000-0000-0000-000000000000',
					fileName: 'assets/explode-abc.js',
					map: {
						version: 3,
						file: 'explode-abc.js',
						sources: ['src/explode.ts'],
						names: [],
						mappings: 'AAAA',
						sourcesContent: ['export const explode = () => 1\n'],
					},
				},
			],
		});
		expect(resolved[0]?.original?.source).toContain('explode.ts');
	});

	test('does not attach a manifest function from a name-only guess', () => {
		const resolved = resolveProductionStack(
			[
				'TypeError: cannot read code',
				'    at explode (http://127.0.0.1:4173/assets/missing-abc.js:1:40)',
			].join('\n'),
			{
				schemaVersion: 1,
				buildId: 'test',
				release: 'test',
				functions: [
					{
						functionId: 'rf_explode',
						name: 'explode',
						packageName: null,
						packageRelativePath: 'src/explode.ts',
						line: 1,
						column: 1,
						endLine: 2,
						endColumn: 1,
						params: [],
						filePath: 'src/explode.ts',
						captureClass: 'full',
						captureReason: 'test',
					},
				],
				identities: [],
				callSites: [],
				destructures: [],
				expressionSites: [],
				verificationFailed: [],
				classification: { full: 0, structure: 0, skip: 0, reactiveSparse: 0, expressionSites: 0 },
				debugImages: [],
			},
		);
		expect(resolved[0]?.function).toBeUndefined();
		expect(resolved[0]?.original).toBeUndefined();
	});
});
