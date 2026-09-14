import { describe, expect, test } from 'bun:test';
import { getBrowserErrorState } from '../src/browser-runtime.ts';
import { expectFunction, loadInstrumented, startRuntime, withClick } from './helpers.ts';

describe('ancestor-preserving structural truncation', () => {
	test('a throw after budget exhaustion still reconstructs the live call chain', () => {
		startRuntime({
			maxStructuralEvents: 6,
			maxValueEvents: 80,
			maxCapturedCallsPerFunction: 100,
		});
		const source = `
function leaf() { return 1 }
function boom() { throw new Error('chain') }
function child() { boom() }
function parent() { child() }
function root() { parent() }
function filler() {
  for (let index = 0; index < 20; index++) leaf();
  root();
}
`;
		const filler = expectFunction(loadInstrumented(source, 'ancestor-trunc.js', 'filler'));
		let thrown: unknown;
		try {
			withClick(() => filler());
		} catch (error) {
			thrown = error;
		}
		const snapshot = getBrowserErrorState(thrown);
		expect(snapshot).toBeDefined();
		expect(snapshot?.events.some((event) => event.type === 'function_throw')).toBe(true);
		const names = new Map(
			(snapshot?.functions ?? []).map((fn) => [fn.functionId, fn.name] as const),
		);
		const enters = (snapshot?.events ?? []).filter((event) => event.type === 'function_enter');
		const byCall = new Map(
			enters
				.filter((event) => event.type === 'function_enter')
				.map((event) => [event.callId, event] as const),
		);
		const thrownEvent = snapshot?.events.find((event) => event.type === 'function_throw');
		expect(thrownEvent?.type).toBe('function_throw');
		let cursor =
			thrownEvent && thrownEvent.type === 'function_throw'
				? byCall.get(thrownEvent.callId)
				: undefined;
		const chain: string[] = [];
		while (cursor && cursor.type === 'function_enter') {
			chain.push(names.get(cursor.functionId) ?? cursor.functionId);
			cursor = cursor.parentCallId === undefined ? undefined : byCall.get(cursor.parentCallId);
		}
		expect(chain).toEqual(['boom', 'child', 'parent', 'root', 'filler']);
		expect(
			snapshot?.provenanceNotes.includes('throw-time ancestor materialized') ||
				snapshot?.provenanceNotes.includes('structural events truncated'),
		).toBe(true);
		const inferred = enters.filter(
			(event) => event.type === 'function_enter' && event.provenance === 'inferred',
		);
		const observed = enters.filter(
			(event) => event.type === 'function_enter' && event.provenance === 'observed',
		);
		expect(observed.length).toBeGreaterThan(0);
		if (inferred.length > 0) {
			expect(inferred.every((event) => event.materialized === 'throw-time')).toBe(true);
		}
	});
});
