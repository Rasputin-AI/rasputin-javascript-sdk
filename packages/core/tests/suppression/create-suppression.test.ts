import { describe, expect, test } from 'bun:test';
import type { Frame } from '../../src/normalize-frames/normalize-frames';
import { createSuppression } from '../../src/suppression/create-suppression';
import type { SuppressionDecideInput } from '../../src/suppression/suppression-types';

const frame = (file: string, fn = 'main'): Frame => ({
	generated: { file, line: 10, column: 1 },
	original: { file, line: 10, column: 1, name: fn },
	function: fn,
	in_app: true,
});

const input = (overrides: Partial<SuppressionDecideInput> = {}): SuppressionDecideInput => ({
	errorType: 'TypeError',
	message: 'something broke',
	frames: [frame('src/app.ts'), frame('src/lib.ts'), frame('src/util.ts')],
	origin: 'server' as const,
	environment: 'production',
	release: 'v1',
	route: '/api/orders',
	now: 1_000_000,
	...overrides,
});

describe('createSuppression', () => {
	test('first sighting and under-cap events send full', async () => {
		const suppression = createSuppression({ capPerWindow: 5, windowMs: 60_000 });
		const results = Array.from({ length: 5 }, () => suppression.decide(input()));
		expect(results.map((result) => result.action)).toEqual([
			'send',
			'send',
			'send',
			'send',
			'send',
		]);
		expect(results[0]).toEqual({ action: 'send', priority: 'first' });
		expect(results[1]).toEqual({ action: 'send', priority: 'repeat' });
		expect(await suppression.takeSummaries()).toEqual([]);
	});

	test('over-cap events suppress and flush as an accurate summary count', async () => {
		const suppression = createSuppression({ capPerWindow: 5, windowMs: 60_000 });
		const total = 50_000;
		let sent = 0;
		let suppressed = 0;

		for (let i = 0; i < total; i++) {
			const result = suppression.decide(input({ now: 1_000_000 + i }));
			if (result.action === 'send') sent += 1;
			else suppressed += 1;
		}

		expect(sent).toBe(5);
		expect(suppressed).toBe(total - 5);

		const summaries = await suppression.takeSummaries(1_000_000 + total);
		expect(summaries).toHaveLength(1);
		expect(summaries[0]).toMatchObject({
			type: 'TypeError',
			message: 'something broke',
			count: total - 5,
			environment: 'production',
			release: 'v1',
			origin: 'server',
			stack_frames: [
				{ filename: 'src/app.ts', function: 'main', in_app: true },
				{ filename: 'src/lib.ts', function: 'main', in_app: true },
				{ filename: 'src/util.ts', function: 'main', in_app: true },
			],
		});
		expect(await suppression.takeSummaries()).toEqual([]);
	});

	test('release flip mid-run sends a fresh exemplar and summarizes the prior window', async () => {
		const suppression = createSuppression({ capPerWindow: 5, windowMs: 60_000 });

		for (let i = 0; i < 8; i++) {
			suppression.decide(input({ release: 'v1', now: 1_000_000 + i }));
		}

		const afterFlip = suppression.decide(input({ release: 'v2', now: 1_000_010 }));
		expect(afterFlip).toEqual({ action: 'send', priority: 'first' });

		const summaries = await suppression.takeSummaries(1_000_010);
		expect(summaries).toHaveLength(1);
		expect(summaries[0]).toMatchObject({
			count: 3,
			release: 'v1',
		});
	});

	test('route or environment change resets the window like release', () => {
		const suppression = createSuppression({ capPerWindow: 2, windowMs: 60_000 });

		expect(suppression.decide(input({ route: '/a' })).action).toBe('send');
		expect(suppression.decide(input({ route: '/a' })).action).toBe('send');
		expect(suppression.decide(input({ route: '/a' })).action).toBe('suppress');

		expect(suppression.decide(input({ route: '/b', now: 1_000_001 })).action).toBe('send');
		expect(suppression.decide(input({ environment: 'staging', now: 1_000_002 })).action).toBe(
			'send',
		);
	});

	test('window expiry starts a new send window', () => {
		const suppression = createSuppression({ capPerWindow: 2, windowMs: 60_000 });
		const t0 = 1_000_000;

		expect(suppression.decide(input({ now: t0 })).action).toBe('send');
		expect(suppression.decide(input({ now: t0 + 1 })).action).toBe('send');
		expect(suppression.decide(input({ now: t0 + 2 })).action).toBe('suppress');
		expect(suppression.decide(input({ now: t0 + 60_000 })).action).toBe('send');
	});

	test('LRU is bounded and flushes suppressed counts on eviction', async () => {
		const suppression = createSuppression({ maxBurstBuckets: 3, capPerWindow: 1 });

		for (let i = 0; i < 3; i++) {
			suppression.decide(
				input({
					frames: [frame(`src/file-${i}.ts`)],
					now: 1_000_000 + i,
				}),
			);
			// Force a suppress so eviction has something to flush
			suppression.decide(
				input({
					frames: [frame(`src/file-${i}.ts`)],
					now: 1_000_000 + i,
				}),
			);
		}
		expect(suppression.size()).toBe(3);

		suppression.decide(input({ frames: [frame('src/file-new.ts')], now: 1_000_100 }));
		expect(suppression.size()).toBe(3);

		const summaries = await suppression.takeSummaries(1_000_100);
		const counts = summaries.map((summary) => summary.count);
		// Evicted burst bucket's pending count must survive — not vanish with LRU eviction.
		expect(counts).toContain(1);
		expect(counts.reduce((sum, count) => sum + count, 0)).toBeGreaterThanOrEqual(1);
	});

	test('prepareSummary rewrites stack_frames at takeSummaries', async () => {
		const suppression = createSuppression({ capPerWindow: 1 });
		const raw = { file: '/app/dist/index.js', line: 10, column: 1, function: 'a' };

		suppression.decide(
			input({
				frames: [
					{
						generated: { file: 'dist/index.js', line: 10, column: 1 },
						function: 'a',
						in_app: true,
					},
				],
				rawFrames: [raw],
				now: 1,
			}),
		);
		suppression.decide(
			input({
				frames: [
					{
						generated: { file: 'dist/index.js', line: 10, column: 1 },
						function: 'a',
						in_app: true,
					},
				],
				rawFrames: [raw],
				now: 2,
			}),
		);

		const summaries = await suppression.takeSummaries(3, async (frames) => {
			expect(frames).toEqual([raw]);
			return {
				stack_frames: [
					{
						filename: 'src/checkout.ts',
						function: 'processOrder',
						lineno: 4,
						colno: 2,
						in_app: true,
					},
				],
				resolution: 'exact',
			};
		});

		expect(summaries).toHaveLength(1);
		expect(summaries[0]?.stack_frames).toEqual([
			{
				filename: 'src/checkout.ts',
				function: 'processOrder',
				lineno: 4,
				colno: 2,
				in_app: true,
			},
		]);
		expect(summaries[0]?.resolution).toBe('exact');
	});

	test('vendor-only stacks keep vendor frames with in_app false', async () => {
		const suppression = createSuppression({ capPerWindow: 1 });
		const vendor: Frame = {
			generated: { file: 'node_modules/some-lib/index.js', line: 10, column: 1 },
			function: 'blowUp',
			in_app: false,
		};

		suppression.decide(
			input({
				errorType: 'Error',
				message: 'lib blew up',
				frames: [vendor],
				now: 1,
			}),
		);
		suppression.decide(
			input({
				errorType: 'Error',
				message: 'lib blew up',
				frames: [vendor],
				now: 2,
			}),
		);

		const summaries = await suppression.takeSummaries(3);
		expect(summaries).toHaveLength(1);
		expect(summaries[0]?.stack_frames).toEqual([
			{
				filename: 'node_modules/some-lib/index.js',
				function: 'blowUp',
				lineno: 10,
				colno: 1,
				in_app: false,
			},
		]);
	});

	test('truncates rawFrames stored in burst buckets', async () => {
		const suppression = createSuppression({ capPerWindow: 1 });
		const rawFrames = Array.from({ length: 60 }, (_, i) => ({
			file: `src/file-${i}.ts`,
			line: i + 1,
			function: 'fn',
		}));

		suppression.decide(
			input({
				frames: rawFrames.map((raw) => frame(raw.file)),
				rawFrames,
				now: 1,
			}),
		);
		suppression.decide(
			input({
				frames: rawFrames.map((raw) => frame(raw.file)),
				rawFrames,
				now: 2,
			}),
		);

		await suppression.takeSummaries(3, async (stored) => {
			expect(stored).toHaveLength(50);
			return { stack_frames: [], resolution: 'none' };
		});
	});

	test('unresolved frames at different lines do not share a burst bucket', () => {
		const suppression = createSuppression({ capPerWindow: 1 });

		const a: Frame = {
			generated: { file: 'dist/index.js', line: 10, column: 1 },
			function: 'a',
			in_app: true,
		};
		const b: Frame = {
			generated: { file: 'dist/index.js', line: 99, column: 4 },
			function: 'a',
			in_app: true,
		};

		expect(suppression.decide(input({ frames: [a], now: 1 })).action).toBe('send');
		expect(suppression.decide(input({ frames: [b], now: 2 })).action).toBe('send');
	});

	test('vendor stacks from different files do not share a burst bucket', () => {
		const suppression = createSuppression({ capPerWindow: 1 });
		const lib = (file: string, now: number) =>
			input({
				errorType: 'TypeError',
				frames: [
					{
						generated: { file, line: 1, column: 1 },
						function: 'blowUp',
						in_app: false,
					},
				],
				now,
			});

		expect(suppression.decide(lib('node_modules/lib-a/index.js', 1))).toEqual({
			action: 'send',
			priority: 'first',
		});
		expect(suppression.decide(lib('node_modules/lib-b/index.js', 2))).toEqual({
			action: 'send',
			priority: 'first',
		});
	});

	test('ECONNREFUSED and ETIMEDOUT do not share a burst bucket', () => {
		const suppression = createSuppression({ capPerWindow: 1 });
		const netError = (code: string, now: number) =>
			input({
				errorType: 'Error',
				message: 'connect failed',
				code,
				now,
			});

		expect(suppression.decide(netError('ECONNREFUSED', 1))).toEqual({
			action: 'send',
			priority: 'first',
		});
		expect(suppression.decide(netError('ETIMEDOUT', 2))).toEqual({
			action: 'send',
			priority: 'first',
		});
	});

	test('drainSummaries returns capture rawFrames without remapping', () => {
		const suppression = createSuppression({ capPerWindow: 1 });
		const raw = { file: '/app/dist/index.js', line: 10, column: 1, function: 'a' };
		const frames: Frame[] = [
			{
				generated: { file: 'dist/index.js', line: 10, column: 1 },
				function: 'a',
				in_app: true,
			},
		];

		suppression.decide(input({ frames, rawFrames: [raw], now: 1 }));
		suppression.decide(input({ frames, rawFrames: [raw], now: 2 }));

		const drained = suppression.drainSummaries(3);
		expect(drained).toHaveLength(1);
		expect(drained[0]?.rawFrames).toEqual([raw]);
		expect(drained[0]?.summary.stack_frames[0]?.filename).toBe('dist/index.js');
	});

	test('same unresolved site suppresses after the cap', () => {
		const suppression = createSuppression({ capPerWindow: 1 });
		const site: Frame = {
			generated: { file: 'dist/index.js', line: 10, column: 1 },
			function: 'a',
			in_app: true,
		};

		expect(suppression.decide(input({ frames: [site], now: 1 })).action).toBe('send');
		expect(suppression.decide(input({ frames: [site], now: 2 })).action).toBe('suppress');
	});

	test('mapped throw site ignores generated line churn', () => {
		const suppression = createSuppression({ capPerWindow: 1 });

		const a: Frame = {
			generated: { file: 'dist/index.js', line: 1, column: 1 },
			original: { file: 'src/app.ts', line: 10, column: 1 },
			function: 'run',
			in_app: true,
		};
		const b: Frame = {
			generated: { file: 'dist/index.js', line: 999, column: 50 },
			original: { file: 'src/app.ts', line: 10, column: 1 },
			function: 'run',
			in_app: true,
		};

		expect(suppression.decide(input({ frames: [a], now: 1 })).action).toBe('send');
		expect(suppression.decide(input({ frames: [b], now: 2 })).action).toBe('suppress');
	});

	test('distinct generic Error messages get separate buckets and accurate summaries', async () => {
		const suppression = createSuppression({ capPerWindow: 2, windowMs: 60_000 });
		const validateOrder = [frame('src/orders/process.ts', 'validateOrder')];
		const error = (message: string, now: number) =>
			input({
				errorType: 'Error',
				message,
				frames: validateOrder,
				now,
			});

		// Different messages → different buckets (not repeat in one bucket).
		expect(suppression.decide(error('invalid', 1))).toEqual({ action: 'send', priority: 'first' });
		expect(suppression.decide(error('over limit', 2))).toEqual({
			action: 'send',
			priority: 'first',
		});
		expect(suppression.decide(error('invalid', 3))).toEqual({ action: 'send', priority: 'repeat' });
		expect(suppression.decide(error('over limit', 4))).toEqual({
			action: 'send',
			priority: 'repeat',
		});
		expect(suppression.decide(error('invalid', 5)).action).toBe('suppress');
		expect(suppression.decide(error('over limit', 6)).action).toBe('suppress');
		expect(suppression.size()).toBe(2);

		const summaries = await suppression.takeSummaries(7);
		expect(summaries).toHaveLength(2);
		expect(summaries).toContainEqual(
			expect.objectContaining({ count: 1, message: 'invalid', type: 'Error' }),
		);
		expect(summaries).toContainEqual(
			expect.objectContaining({ count: 1, message: 'over limit', type: 'Error' }),
		);
	});

	test('parameterized-equivalent generic Error messages share a bucket', () => {
		const suppression = createSuppression({ capPerWindow: 2, windowMs: 60_000 });
		const frames = [frame('src/orders/process.ts', 'validateOrder')];
		const orderError = (message: string, now: number) =>
			input({
				errorType: 'Error',
				message,
				frames,
				now,
			});

		expect(suppression.decide(orderError('Order 123 is invalid', 1)).action).toBe('send');
		expect(suppression.decide(orderError('Order 456 is invalid', 2)).action).toBe('send');
		expect(suppression.decide(orderError('Order 789 is invalid', 3)).action).toBe('suppress');
		expect(suppression.size()).toBe(1);
	});

	test('TypeError messages do not split suppression buckets', () => {
		const suppression = createSuppression({ capPerWindow: 2, windowMs: 60_000 });
		const frames = [frame('src/users/get-user.ts', 'getUser')];
		const typeError = (message: string, now: number) => input({ message, frames, now });

		expect(suppression.decide(typeError('User 1 not found', 1)).action).toBe('send');
		expect(suppression.decide(typeError('User 2 not found', 2)).action).toBe('send');
		expect(suppression.decide(typeError('User 3 not found', 3)).action).toBe('suppress');
		expect(suppression.size()).toBe(1);
	});
});
