// biome-ignore-all lint/suspicious/noSparseArray: these tests distinguish holes from undefined
import { describe, expect, test } from 'bun:test';
import { getBrowserErrorState } from '../src/browser-runtime.ts';
import {
	captureValue,
	MAX_ORDINARY_ARRAY_ELEMENTS,
	tagVerifiedOrdinary,
} from '../src/captured-value.ts';
import { expectFunction, loadBrowserInstrumented, startRuntime, withClick } from './helpers.ts';

const structEntries = (value: unknown): { key: string; value: unknown }[] => {
	if (!value || typeof value !== 'object' || !('kind' in value) || value.kind !== 'struct') {
		throw new Error('expected struct');
	}
	if (!('entries' in value) || !Array.isArray(value.entries)) throw new Error('expected entries');
	return value.entries as { key: string; value: unknown }[];
};

const throwFrom = (source: string, fileName: string, expression: string) => {
	const target = expectFunction(loadBrowserInstrumented(source, fileName, expression));
	try {
		withClick(() => target());
	} catch (error) {
		return error;
	}
	throw new Error('expected throw');
};

const enterArgs = (thrown: unknown, name: string): unknown => {
	const snapshot = getBrowserErrorState(thrown);
	const functionName = (functionId: string) =>
		snapshot?.functions.find((fn) => fn.functionId === functionId)?.name;
	const enter = snapshot?.events.find(
		(event) => event.type === 'function_enter' && functionName(event.functionId) === name,
	);
	return enter && enter.type === 'function_enter' ? enter.args : undefined;
};

describe('sparse array capture', () => {
	test('holes stay holes and explicit undefined stays undefined', () => {
		const sparse = [1, , 3];
		tagVerifiedOrdinary(sparse);
		expect(captureValue(sparse)).toEqual({
			kind: 'struct',
			array: true,
			entries: [
				{ key: '0', value: { kind: 'primitive', value: 1 } },
				{ key: '1', value: { kind: 'hole' } },
				{ key: '2', value: { kind: 'primitive', value: 3 } },
			],
		});

		const denseUndefined = [1, undefined, 3];
		tagVerifiedOrdinary(denseUndefined);
		expect(captureValue(denseUndefined)).toEqual({
			kind: 'struct',
			array: true,
			entries: [
				{ key: '0', value: { kind: 'primitive', value: 1 } },
				{ key: '1', value: { kind: 'undefined' } },
				{ key: '2', value: { kind: 'primitive', value: 3 } },
			],
		});

		const emptySlots = new Array(3);
		tagVerifiedOrdinary(emptySlots);
		expect(captureValue(emptySlots)).toEqual({
			kind: 'struct',
			array: true,
			entries: [
				{ key: '0', value: { kind: 'hole' } },
				{ key: '1', value: { kind: 'hole' } },
				{ key: '2', value: { kind: 'hole' } },
			],
		});
	});

	test('holes mixed with real values stay distinct and do not make the array unavailable', () => {
		const mixed = [1, , 3, undefined, , 6];
		tagVerifiedOrdinary(mixed);
		expect(captureValue(mixed)).toEqual({
			kind: 'struct',
			array: true,
			entries: [
				{ key: '0', value: { kind: 'primitive', value: 1 } },
				{ key: '1', value: { kind: 'hole' } },
				{ key: '2', value: { kind: 'primitive', value: 3 } },
				{ key: '3', value: { kind: 'undefined' } },
				{ key: '4', value: { kind: 'hole' } },
				{ key: '5', value: { kind: 'primitive', value: 6 } },
			],
		});
	});

	test('dense arrays stay unchanged', () => {
		const items = [1, 2, 3];
		tagVerifiedOrdinary(items);
		expect(captureValue(items)).toEqual({
			kind: 'struct',
			array: true,
			entries: [
				{ key: '0', value: { kind: 'primitive', value: 1 } },
				{ key: '1', value: { kind: 'primitive', value: 2 } },
				{ key: '2', value: { kind: 'primitive', value: 3 } },
			],
		});
	});

	test('untagged sparse arrays stay opaque', () => {
		expect(captureValue([1, , 3])).toEqual({ kind: 'opaque', jsType: 'object', array: true });
	});

	test('sparse arrays beyond the capture cap keep the first slots and max_keys', () => {
		const items = new Array(MAX_ORDINARY_ARRAY_ELEMENTS + 5);
		items[0] = 1;
		items[MAX_ORDINARY_ARRAY_ELEMENTS + 4] = 9;
		tagVerifiedOrdinary(items);
		const captured = captureValue(items);
		expect(captured).toMatchObject({
			kind: 'struct',
			array: true,
			truncated: true,
			reason: 'max_keys',
		});
		const entries = structEntries(captured);
		expect(entries).toHaveLength(MAX_ORDINARY_ARRAY_ELEMENTS);
		expect(entries[0]).toEqual({ key: '0', value: { kind: 'primitive', value: 1 } });
		expect(entries[1]).toEqual({ key: '1', value: { kind: 'hole' } });
		expect(entries[MAX_ORDINARY_ARRAY_ELEMENTS - 1]).toEqual({
			key: String(MAX_ORDINARY_ARRAY_ELEMENTS - 1),
			value: { kind: 'hole' },
		});
		expect(entries.some((entry) => entry.key === String(MAX_ORDINARY_ARRAY_ELEMENTS + 4))).toBe(
			false,
		);
	});

	test('extra string and symbol keys still omit extras without collapsing holes', () => {
		const withString = [1, , 3];
		Reflect.set(withString, 'foo', 'extra');
		tagVerifiedOrdinary(withString);
		expect(captureValue(withString)).toEqual({
			kind: 'struct',
			array: true,
			truncated: true,
			reason: 'omitted_extra_keys',
			entries: [
				{ key: '0', value: { kind: 'primitive', value: 1 } },
				{ key: '1', value: { kind: 'hole' } },
				{ key: '2', value: { kind: 'primitive', value: 3 } },
			],
		});

		const withSymbol = [1, , 3];
		Reflect.defineProperty(withSymbol, Symbol('extra'), { value: 1, enumerable: true });
		tagVerifiedOrdinary(withSymbol);
		expect(captureValue(withSymbol)).toEqual({
			kind: 'struct',
			array: true,
			truncated: true,
			reason: 'omitted_extra_keys',
			entries: [
				{ key: '0', value: { kind: 'primitive', value: 1 } },
				{ key: '1', value: { kind: 'hole' } },
				{ key: '2', value: { kind: 'primitive', value: 3 } },
			],
		});
	});

	test('nested sparse arrays keep inner holes', () => {
		const inner = [1, , 3];
		const outer = [inner];
		tagVerifiedOrdinary(inner);
		tagVerifiedOrdinary(outer);
		expect(captureValue(outer)).toEqual({
			kind: 'struct',
			array: true,
			entries: [
				{
					key: '0',
					value: {
						kind: 'struct',
						array: true,
						entries: [
							{ key: '0', value: { kind: 'primitive', value: 1 } },
							{ key: '1', value: { kind: 'hole' } },
							{ key: '2', value: { kind: 'primitive', value: 3 } },
						],
					},
				},
			],
		});
	});

	test('array-index accessors are recorded without reading the index or invoking the getter', () => {
		const items: unknown[] = [1];
		items.length = 3;
		const reads = { count: 0 };
		Reflect.defineProperty(items, '1', {
			configurable: true,
			enumerable: true,
			get() {
				reads.count += 1;
				return 'leaked';
			},
		});
		tagVerifiedOrdinary(items);
		expect(captureValue(items)).toEqual({
			kind: 'struct',
			array: true,
			entries: [
				{ key: '0', value: { kind: 'primitive', value: 1 } },
				{ key: '1', value: { kind: 'accessor' } },
				{ key: '2', value: { kind: 'hole' } },
			],
		});
		expect(reads.count).toBe(0);
	});

	test('compiler-wrapped sparse literals keep holes through ingest args', () => {
		startRuntime();
		const thrown = throwFrom(
			`
function take(items) { throw new Error('boom'); }
function explode() { take([1, , 3]); }
`,
			'sparse-literal.js',
			'explode',
		);
		expect(enterArgs(thrown, 'take')).toEqual([
			{
				kind: 'struct',
				array: true,
				entries: [
					{ key: '0', value: { kind: 'primitive', value: 1 } },
					{ key: '1', value: { kind: 'hole' } },
					{ key: '2', value: { kind: 'primitive', value: 3 } },
				],
			},
		]);
	});

	test('compiler-wrapped nested sparse literals keep inner holes', () => {
		startRuntime();
		const thrown = throwFrom(
			`
function take(items) { throw new Error('boom'); }
function explode() { take([[1, , 3]]); }
`,
			'sparse-nested-literal.js',
			'explode',
		);
		expect(enterArgs(thrown, 'take')).toEqual([
			{
				kind: 'struct',
				array: true,
				entries: [
					{
						key: '0',
						value: {
							kind: 'struct',
							array: true,
							entries: [
								{ key: '0', value: { kind: 'primitive', value: 1 } },
								{ key: '1', value: { kind: 'hole' } },
								{ key: '2', value: { kind: 'primitive', value: 3 } },
							],
						},
					},
				],
			},
		]);
	});
});
