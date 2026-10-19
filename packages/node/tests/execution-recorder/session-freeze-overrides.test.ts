import { describe, expect, test } from 'bun:test';
import {
	createSerializerCache,
	parseSessionSettings,
} from '../../src/execution-recorder/session-freeze-overrides';

const nested = { a: { b: { c: { d: { e: { f: 1 } } } } } };

describe('session freeze overrides', () => {
	test('a session can capture deeper or shallower than the process default', () => {
		const cache = createSerializerCache({ maxDepth: 3 });
		expect(cache.serializerFor(undefined)).toBeUndefined();
		expect(cache.serializerFor({ maxDepth: 3 })).toBeUndefined();

		const raised = cache.serializerFor({ maxDepth: 6 });
		expect(raised?.serialize(nested)).toEqual({ a: { b: { c: { d: { e: { f: 1 } } } } } });

		const lowered = cache.serializerFor({ maxDepth: 1 });
		expect(lowered?.serialize(nested)).toEqual({
			a: { __rasputin_truncated: true, __reason: 'max_depth' },
		});
	});

	test('session numbers stay inside the capture-session bounds', () => {
		expect(parseSessionSettings({ maxDepth: 6 })).toEqual({ maxDepth: 6 });
		expect(parseSessionSettings({ maxDepth: 99 })?.maxDepth).toBe(8);
		expect(parseSessionSettings({ maxCapturedCallsPerFunction: 6 })).toEqual({
			maxCapturedCallsPerFunction: 6,
		});
		expect(parseSessionSettings({ maxExecutionHoldMs: 10 })?.maxExecutionHoldMs).toBe(1_000);
	});
});
