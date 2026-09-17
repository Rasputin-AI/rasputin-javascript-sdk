import { describe, expect, test } from 'bun:test';
import type { Frame } from '../../src/normalize-frames/normalize-frames';
import { computeBurstKey } from '../../src/suppression/compute-burst-key';

const inApp = (file: string, fn = 'main', line = 10): Frame => ({
	generated: { file, line, column: 1 },
	original: { file, line, column: 1, name: fn },
	function: fn,
	in_app: true,
});

const vendor = (file: string, fn = 'blowUp', line = 10): Frame => ({
	generated: { file, line, column: 1 },
	function: fn,
	in_app: false,
});

describe('computeBurstKey', () => {
	test('includes code so ECONNREFUSED and ETIMEDOUT do not share a bucket', () => {
		const frames = [inApp('src/net.ts', 'connect')];
		const refused = computeBurstKey('Error', 'connect failed', 'ECONNREFUSED', frames);
		const timedOut = computeBurstKey('Error', 'connect failed', 'ETIMEDOUT', frames);
		expect(refused).not.toBe(timedOut);
	});

	test('vendor stacks keep file:function — they do not collapse to errorType', () => {
		const libA = computeBurstKey('TypeError', 'boom', null, [
			vendor('node_modules/lib-a/index.js'),
		]);
		const libB = computeBurstKey('TypeError', 'boom', null, [
			vendor('node_modules/lib-b/index.js'),
		]);
		expect(libA).not.toBe(libB);
	});

	test('node: frames are distinct by path:function', () => {
		const net = computeBurstKey('Error', 'boom', null, [vendor('node:net', 'Socket.connect')]);
		const tasks = computeBurstKey('Error', 'boom', null, [
			vendor('node:internal/process/task_queues', 'processTicksAndRejections'),
		]);
		expect(net).not.toBe(tasks);
	});

	test('same file:function shares a key even when line:column differs', () => {
		const a = computeBurstKey('TypeError', 'boom', null, [inApp('src/app.ts', 'run', 10)]);
		const b = computeBurstKey('TypeError', 'boom', null, [inApp('src/app.ts', 'run', 99)]);
		expect(a).toBe(b);
	});

	test('uses four frames, matching server selectFrames', () => {
		const four = [inApp('a.ts'), inApp('b.ts'), inApp('c.ts'), inApp('d.ts')];
		const five = [...four, inApp('e.ts')];
		expect(computeBurstKey('TypeError', 'boom', null, four)).toBe(
			computeBurstKey('TypeError', 'boom', null, five),
		);
	});

	test('collapses consecutive path:function dupes before taking four frames', () => {
		const recursive = [
			inApp('src/walk.ts', 'walk'),
			inApp('src/walk.ts', 'walk'),
			inApp('src/walk.ts', 'walk'),
			inApp('src/walk.ts', 'walk'),
			inApp('src/a.ts'),
			inApp('src/b.ts'),
			inApp('src/c.ts'),
		];
		const collapsed = [
			inApp('src/walk.ts', 'walk'),
			inApp('src/a.ts'),
			inApp('src/b.ts'),
			inApp('src/c.ts'),
		];
		expect(computeBurstKey('TypeError', 'boom', null, recursive)).toBe(
			computeBurstKey('TypeError', 'boom', null, collapsed),
		);
	});
});
