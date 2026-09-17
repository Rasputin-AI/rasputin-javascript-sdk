import { describe, expect, test } from 'bun:test';
import {
	foldSyntheticFrames,
	isRasputinHandleRunFrame,
	isRasputinShellFrame,
} from '../../src/parse-stack/fold-synthetic-frames';

describe('foldSyntheticFrames', () => {
	test('drops the named shell and ALS internals, keeping customer run and Object.run', () => {
		const folded = foldSyntheticFrames([
			{ function: '__rasputinShell__', file: '/app/orders.js', line: 4, column: 10 },
			{ function: '__rasputinHandleRun__', file: '/app/orders.js', line: 1, column: 80 },
			{ function: 'Object.run', file: '/app/orders.js', line: 12, column: 1 },
			{ function: 'run', file: '/app/orders.js', line: 4, column: 1 },
			{ function: 'AsyncLocalStorage.run', file: 'node:async_hooks', line: 62, column: 22 },
			{ function: 'handler', file: '/app/server.js', line: 20, column: 2 },
		]);
		expect(folded.map((frame) => frame.function)).toEqual(['Object.run', 'run', 'handler']);
	});

	test('does not drop a user Object.run in a file that has no shell frame', () => {
		const folded = foldSyntheticFrames([
			{ function: 'Object.run', file: '/app/job.js', line: 3, column: 1 },
			{ function: 'main', file: '/app/job.js', line: 8, column: 1 },
		]);
		expect(folded.map((frame) => frame.function)).toEqual(['Object.run', 'main']);
	});

	test('does not treat the same filename in a different directory as the shell file', () => {
		const folded = foldSyntheticFrames([
			{ function: '__rasputinShell__', file: '/proj/a.js' },
			{ function: 'Object.run', file: '/other/proj/a.js' },
			{ function: 'handler', file: '/other/proj/a.js' },
		]);
		expect(folded.map((frame) => frame.function)).toEqual(['Object.run', 'handler']);
	});

	test('keeps nested customer frames under multiple shells', () => {
		const folded = foldSyntheticFrames([
			{ function: '__rasputinShell__', file: '/app/app.js' },
			{ function: 'inner', file: '/app/app.js' },
			{ function: '__rasputinShell__', file: '/app/app.js' },
			{ function: 'run', file: '/app/app.js' },
		]);
		expect(folded.map((frame) => frame.function)).toEqual(['inner', 'run']);
	});

	test('keeps the shell when it is the only remaining customer frame', () => {
		const folded = foldSyntheticFrames([
			{ function: '__rasputinShell__', file: '/app/orders.js', line: 4, column: 10 },
			{ function: 'run', file: 'node:async_hooks', line: 62, column: 22 },
		]);
		expect(folded.map((frame) => frame.function)).toEqual(['__rasputinShell__']);
	});

	test('matches uniquified synthetic names only', () => {
		expect(isRasputinShellFrame('__rasputinShell___')).toBe(true);
		expect(isRasputinHandleRunFrame('__rasputinHandleRun__')).toBe(true);
		expect(isRasputinHandleRunFrame('Object.__rasputinHandleRun__')).toBe(true);
		expect(isRasputinHandleRunFrame('run')).toBe(false);
		expect(isRasputinShellFrame('later')).toBe(false);
	});
});
