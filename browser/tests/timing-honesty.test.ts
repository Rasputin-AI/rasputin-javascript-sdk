import { describe, expect, test } from 'bun:test';
import { getBrowserErrorState } from '../src/browser-runtime.ts';
import { mapBrowserRuntimeState } from '../src/map-runtime-state.ts';
import { expectFunction, loadBrowserInstrumented, startRuntime, withClick } from './helpers.ts';

const throwFrom = (source: string, fileName: string, expression: string) => {
	const target = expectFunction(loadBrowserInstrumented(source, fileName, expression));
	try {
		withClick(() => target());
	} catch (error) {
		return error;
	}
	throw new Error('expected throw');
};

const mappedThrow = (error: unknown) => {
	const snapshot = getBrowserErrorState(error);
	if (!snapshot) throw new Error('missing snapshot');
	return { snapshot, mapped: mapBrowserRuntimeState(snapshot) };
};

describe('timing honesty', () => {
	test('measurable synchronous work before throw keeps duration and wall start', () => {
		startRuntime();
		const { snapshot, mapped } = mappedThrow(
			throwFrom(
				`
function explode() {
  const end = Date.now() + 5;
  while (Date.now() < end) {}
  throw new Error('sync');
}
`,
				'timing-sync.js',
				'explode',
			),
		);
		expect(snapshot.durationMs).toBeGreaterThan(2);
		expect(mapped.durationMs).toBeGreaterThan(2);
		expect(mapped.startedAt).toBe(snapshot.startedAtIso);
		expect(mapped.startedAt && Number.isNaN(Date.parse(mapped.startedAt))).toBe(false);
		expect(mapped.captureProfile.timings).toBe('partial');
		const thrown = mapped.events.find((event) => event.type === 'function_throw');
		expect(thrown && 'durationMs' in thrown ? thrown.durationMs : undefined).toBeGreaterThan(2);
	});

	test('async work before throw keeps a measured duration', async () => {
		startRuntime();
		const explode = expectFunction(
			loadBrowserInstrumented(
				`
async function explode() {
  await new Promise((resolve) => setTimeout(resolve, 15));
  throw new Error('async');
}
`,
				'timing-async.js',
				'explode',
			),
		);
		let error: unknown;
		try {
			await withClick(() => explode());
		} catch (thrown) {
			error = thrown;
		}
		if (!error) throw new Error('expected throw');
		const { mapped } = mappedThrow(error);
		expect(mapped.durationMs).toBeGreaterThan(10);
		expect(mapped.startedAt).toBeDefined();
		const thrown = mapped.events.find((event) => event.type === 'function_throw');
		expect(thrown && 'durationMs' in thrown ? thrown.durationMs : undefined).toBeGreaterThan(10);
	});
});
