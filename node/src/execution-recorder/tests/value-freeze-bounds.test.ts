import { describe, expect, test } from 'bun:test';
import { spawnSync } from 'node:child_process';
import { tmpdir } from 'node:os';
import { join, resolve } from 'node:path';
import { safeSerialize } from '../safe-serialize';

const elapsedMs = (work: () => unknown) => {
	const started = performance.now();
	const value = work();
	return { value, ms: performance.now() - started };
};

describe('bounded freeze work', () => {
	test('does not enumerate a 10 MB TypedArray', () => {
		const bytes = new Uint8Array(10 * 1024 * 1024);
		bytes[0] = 7;
		bytes[1] = 9;
		const { value, ms } = elapsedMs(() => safeSerialize(bytes));
		expect(ms).toBeLessThan(250);
		expect(value).toMatchObject({
			__rasputin_type: 'Uint8Array',
			byteLength: 10 * 1024 * 1024,
			truncated: true,
		});
		expect(JSON.stringify(value).length).toBeLessThan(2_000);
	});

	test('records ArrayBuffer metadata instead of enumerating bytes', () => {
		const buffer = new ArrayBuffer(1024 * 1024);
		const { value, ms } = elapsedMs(() => safeSerialize(buffer));
		expect(ms).toBeLessThan(100);
		expect(value).toEqual({
			__rasputin_type: 'ArrayBuffer',
			byteLength: 1024 * 1024,
		});
	});

	test('stops walking a 300k-key object after maxObjectKeys', () => {
		const value: Record<string, number> = {};
		for (let index = 0; index < 300_000; index++) value[`k${index}`] = index;
		const { value: serialized, ms } = elapsedMs(() => safeSerialize(value, { maxObjectKeys: 30 }));
		expect(ms).toBeLessThan(200);
		expect(serialized).toMatchObject({
			__rasputin_truncated: true,
			__reason: 'max_object_keys',
		});
		expect(Object.keys(serialized as object).length).toBeLessThan(40);
	});

	test('truncates a huge string without copying the remainder', () => {
		const text = 'x'.repeat(2_000_000);
		const serialized = safeSerialize(text, { maxStringLength: 32 }) as {
			value: string;
			__original_length: number;
		};
		expect(serialized.value).toHaveLength(32);
		expect(serialized.__original_length).toBe(2_000_000);
	});

	test('does not invoke traps on a pathological Proxy', () => {
		let traps = 0;
		const proxy = new Proxy(
			{ secret: 1 },
			{
				get() {
					traps += 1;
					return 1;
				},
				ownKeys() {
					traps += 1;
					return ['secret'];
				},
				getOwnPropertyDescriptor() {
					traps += 1;
					return { configurable: true, enumerable: true, value: 1 };
				},
				getPrototypeOf() {
					traps += 1;
					return Object.prototype;
				},
			},
		);
		expect(safeSerialize(proxy)).toEqual({ __rasputin_type: 'Proxy' });
		expect(traps).toBe(0);
	});

	test('labels sparse array holes instead of accessors', () => {
		const items: unknown[] = [];
		items[2] = 'kept';
		const serialized = safeSerialize(items, { maxArrayElements: 20 }) as unknown[];
		expect(serialized[0]).toEqual({ __rasputin_type: 'hole' });
		expect(serialized[1]).toEqual({ __rasputin_type: 'hole' });
		expect(serialized[2]).toBe('kept');
	});

	test('does not treat customer marker keys as recorder metadata', () => {
		const serialized = safeSerialize({
			__rasputin_type: 'Error',
			message: 'spoofed',
		}) as {
			__rasputin_type?: string;
			__rasputin_fields?: Array<{ name: string; value: unknown }>;
			message?: string;
		};
		expect(serialized.__rasputin_type).toBeUndefined();
		expect(serialized.message).toBe('spoofed');
		expect(serialized.__rasputin_fields?.some((field) => field.name === '__rasputin_type')).toBe(
			true,
		);
	});

	test('class names cannot spoof recorder markers', () => {
		class ErrorReference {
			callId = 7;
		}
		// biome-ignore lint/suspicious/noShadowRestrictedNames: spoof class named Map
		class Map {
			size = 3;
		}
		expect(safeSerialize(new ErrorReference())).toEqual({
			__rasputin_type: 'instance',
			__rasputin_class: 'ErrorReference',
			callId: 7,
		});
		expect(safeSerialize(new Map())).toMatchObject({
			__rasputin_type: 'instance',
			__rasputin_class: 'Map',
			size: 3,
		});
	});

	test('user arrays shaped like wire tags are not decoder-identical to tags', () => {
		const spoof = ['\u0000rasputin', 'redacted'];
		expect(safeSerialize(spoof)).toEqual({
			__rasputin_type: 'instance',
			__rasputin_class: 'Array',
			items: ['\u0000rasputin', 'redacted'],
		});
	});

	test('does not invoke Error.prepareStackTrace while freezing an Error value', () => {
		let calls = 0;
		const previous = Error.prepareStackTrace;
		Error.prepareStackTrace = (error, frames) => {
			calls += 1;
			return previous ? previous(error, frames) : String(error);
		};
		try {
			const serialized = safeSerialize(new Error('hook')) as { stack?: unknown };
			expect(calls).toBe(0);
			expect(serialized.stack).not.toBe('custom');
		} finally {
			Error.prepareStackTrace = previous;
		}
	});

	test('reports DataView byteLength from the view, not zero', () => {
		const view = new DataView(new ArrayBuffer(64), 8, 16);
		expect(safeSerialize(view)).toEqual({
			__rasputin_type: 'DataView',
			byteLength: 16,
		});
	});

	test('captures DOMException name and message when the runtime provides them', () => {
		if (typeof DOMException === 'undefined') return;
		const serialized = safeSerialize(new DOMException('denied', 'NotAllowedError')) as {
			__rasputin_type?: string;
			name?: string;
			message?: unknown;
		};
		expect(serialized.__rasputin_type).toBe('Error');
		expect(serialized.name).toBe('NotAllowedError');
		expect(serialized.message === 'denied' || serialized.message === 'NotAllowedError').toBe(true);
	});

	test('captures own Error code, cause, and statusCode', () => {
		const error = Object.assign(new Error('boom', { cause: new Error('root') }), {
			code: 'ECONNRESET',
			statusCode: 503,
		});
		const serialized = safeSerialize(error) as {
			code?: string;
			statusCode?: number;
			cause?: { message?: unknown };
		};
		expect(serialized.code).toBe('ECONNRESET');
		expect(serialized.statusCode).toBe(503);
		expect(serialized.cause).toMatchObject({ __rasputin_type: 'Error' });
	});

	test('does not invoke proxy traps on a prototype-chain Proxy', () => {
		const traps: string[] = [];
		const proxy = new Proxy(
			{},
			{
				getPrototypeOf() {
					traps.push('getPrototypeOf');
					return Object.prototype;
				},
				ownKeys() {
					traps.push('ownKeys');
					return [];
				},
				getOwnPropertyDescriptor() {
					traps.push('getOwnPropertyDescriptor');
					return undefined;
				},
			},
		);
		const value = Object.create(Object.create(proxy));
		value.ok = 1;
		expect(safeSerialize(value)).toEqual({ __rasputin_type: 'Proxy' });
		expect(traps).toEqual([]);
	});

	test('Error, DataView, and DOMException capture matches on Node and Bun', async () => {
		const probe = resolve('node/src/execution-recorder/tests/freeze-fidelity-probe.ts');
		const built = await Bun.build({
			entrypoints: [probe],
			target: 'node',
			format: 'esm',
		});
		const artifact = built.outputs[0];
		if (!built.success || !artifact) {
			throw new Error(
				built.logs.map((log) => String(log)).join('\n') || 'freeze probe build failed',
			);
		}
		const outfile = join(tmpdir(), `rasputin-freeze-probe-${process.pid}.mjs`);
		await Bun.write(outfile, artifact);
		const runtimes = [process.execPath, 'node'];
		const scripts = [probe, outfile];
		try {
			for (let index = 0; index < runtimes.length; index++) {
				const runtime = runtimes[index] as string;
				const script = scripts[index] as string;
				const result = spawnSync(runtime, [script], { encoding: 'utf8' });
				if (result.status !== 0) {
					throw new Error(`${runtime} freeze probe failed: ${result.stderr || result.stdout}`);
				}
				const marker = result.stdout.indexOf('RASPUTIN_FREEZE');
				if (marker < 0) {
					throw new Error(
						`${runtime} freeze probe produced no result: ${result.stderr || result.stdout}`,
					);
				}
				const parsed = JSON.parse(result.stdout.slice(marker + 'RASPUTIN_FREEZE'.length)) as {
					prepareCalls: number;
					errorStackIsCustom: boolean;
					dataView: { __rasputin_type?: string; byteLength?: number };
					dom: { skipped?: boolean; __rasputin_type?: string; name?: string };
				};
				expect(parsed.prepareCalls, runtime).toBe(0);
				expect(parsed.errorStackIsCustom, runtime).toBe(false);
				expect(parsed.dataView.__rasputin_type, runtime).toBe('DataView');
				expect(parsed.dataView.byteLength, runtime).toBe(16);
				if (!parsed.dom.skipped) {
					expect(parsed.dom.__rasputin_type, runtime).toBe('Error');
					expect(parsed.dom.name, runtime).toBe('NotAllowedError');
				}
			}
		} finally {
			try {
				await Bun.file(outfile).unlink();
			} catch {
				// Temp probe leftover is harmless.
			}
		}
	});

	test('includes a native Error stack without invoking prepareStackTrace', () => {
		const previous = Error.prepareStackTrace;
		let calls = 0;
		Error.prepareStackTrace = () => {
			calls += 1;
			return 'custom';
		};
		try {
			const serialized = safeSerialize(new Error('plain-stack')) as { stack?: unknown };
			expect(calls).toBe(0);
			expect(typeof serialized.stack).toBe('string');
			expect(String(serialized.stack)).toContain('plain-stack');
		} finally {
			Error.prepareStackTrace = previous;
		}
	});

	test('captures a native Error stack on Node without calling a user stack getter', () => {
		let reads = 0;
		const error = new Error('native-stack');
		Object.defineProperty(error, 'stack', {
			configurable: true,
			get() {
				reads += 1;
				return 'user-stack';
			},
		});
		const serialized = safeSerialize(error) as { stack?: unknown };
		expect(reads).toBe(0);
		expect(typeof serialized.stack === 'string' ? serialized.stack : '').not.toBe('user-stack');
	});
});
