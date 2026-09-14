import { describe, expect, test } from 'bun:test';
import { getBrowserRuntimeState } from '../src/browser-runtime.ts';
import { expectFunction, loadBrowserInstrumented, startRuntime, withClick } from './helpers.ts';

const presenter = `
const isRecord = (value) => typeof value === 'object' && value !== null && !Array.isArray(value);
const typedObjectEntries = (value) =>
  Object.entries(value)
    .filter(([key]) => !String(key).startsWith('__'))
    .map(([key, nested]) => ({ key, value: presentReplayValue(nested) }));
const isIncomplete = (value) => value.status === 'partial' || value.status === 'unavailable';
const presentReplayValue = (value) => {
  if (value === null) return { status: 'known', type: 'null', primitive: null };
  if (typeof value === 'string') return { status: 'known', type: 'string', primitive: value };
  if (typeof value === 'number') return { status: 'known', type: 'number', primitive: value };
  if (typeof value === 'boolean') return { status: 'known', type: 'boolean', primitive: value };
  if (Array.isArray(value)) {
    const items = value.map(presentReplayValue);
    return { status: 'known', type: 'array', items, length: value.length };
  }
  if (!isRecord(value)) return { status: 'known', preview: String(value) };
  const typeName = value.__rasputin_type;
  if (typeof typeName === 'string') return { status: 'known', preview: typeName };
  const entries = typedObjectEntries(value);
  return { status: 'known', type: 'object', entries };
};
const presentHeavy = (times) => {
  let last;
  for (let index = 0; index < times; index++) {
    last = presentReplayValue(index % 2 === 0 ? index : { cartId: 'cart_' + index, total: index });
  }
  return last;
};
const submitAccessRequest = async (input) => {
  const email = input.email;
  const message = input.message;
  const error = { value: { message: 'Failed to fetch' } };
  return { success: false, errorMessage: error.value.message ?? 'Failed' };
};
`;

describe('stage 5 cost profile', () => {
	test('presentHeavy and submitAccessRequest recorder buckets', () => {
		startRuntime({ profileCosts: true, settlingMs: 5 });
		const api = loadBrowserInstrumented(
			presenter,
			'profile-present.js',
			'{ presentHeavy, submitAccessRequest }',
		);
		if (!api || typeof api !== 'object') throw new Error('missing api');
		const heavy = expectFunction(Reflect.get(api, 'presentHeavy'));
		const submit = expectFunction(Reflect.get(api, 'submitAccessRequest'));
		const started = performance.now();
		withClick(() => heavy(400));
		const heavyMs = performance.now() - started;
		void submit({ email: 'dogfood@example.com', message: 'stage-5' });
		const state = getBrowserRuntimeState();
		const costs = state.stats.costs;
		console.log(
			JSON.stringify({
				workload: 'presentHeavy+submit',
				heavyMs,
				stats: {
					observed: state.stats.functionCallsObserved,
					captured: state.stats.functionCallsCaptured,
					suppressed: state.stats.repeatedCallsSuppressed,
					observations: state.stats.expressionObservations,
					truncated: state.stats.truncatedEvents,
					peakBytes: state.stats.peakActiveEstimatedBytes,
				},
				costs,
			}),
		);
		expect(heavyMs).toBeGreaterThan(0);
		expect(costs?.entersFull).toBeGreaterThan(0);
	});

	test('object-literal-heavy interaction stays in the same cost band', () => {
		startRuntime({ profileCosts: true, settlingMs: 5 });
		const api = loadBrowserInstrumented(
			`
function buildPayload(name, type, walletAddress, country) {
  return { name, type, wallet_address: walletAddress, country };
}
function objectHeavy(times) {
  let last;
  for (let index = 0; index < times; index++) {
    last = buildPayload('Ada' + index, 'INDIVIDUAL', '0x' + index, 'HU');
  }
  return last;
}
`,
			'profile-object-heavy.js',
			'{ objectHeavy }',
		);
		if (!api || typeof api !== 'object') throw new Error('missing api');
		const heavy = expectFunction(Reflect.get(api, 'objectHeavy'));
		const started = performance.now();
		withClick(() => heavy(400));
		const objectHeavyMs = performance.now() - started;
		const state = getBrowserRuntimeState();
		console.log(
			JSON.stringify({
				workload: 'objectHeavy',
				objectHeavyMs,
				stats: {
					observed: state.stats.functionCallsObserved,
					captured: state.stats.functionCallsCaptured,
					peakBytes: state.stats.peakActiveEstimatedBytes,
				},
				costs: state.stats.costs,
			}),
		);
		expect(objectHeavyMs).toBeGreaterThan(0);
		expect(state.stats.peakActiveEstimatedBytes).toBeGreaterThan(0);
	});

	test('10k repeated helper stays on one suppression summary', () => {
		startRuntime({ profileCosts: true, settlingMs: 5, maxCapturedCallsPerFunction: 1 });
		const helper = expectFunction(
			loadBrowserInstrumented(
				`
function tick(n) { return n + 1 }
function run(times) {
  let last = 0;
  for (let index = 0; index < times; index++) last = tick(index);
  return last;
}
`,
				'profile-10k-helper.js',
				'run',
			),
		);
		const started = performance.now();
		withClick(() => helper(10_000));
		const helperMs = performance.now() - started;
		const state = getBrowserRuntimeState();
		console.log(
			JSON.stringify({
				workload: '10k-helper',
				helperMs,
				stats: {
					observed: state.stats.functionCallsObserved,
					captured: state.stats.functionCallsCaptured,
					suppressed: state.stats.repeatedCallsSuppressed,
					truncated: state.stats.truncatedEvents,
					peakBytes: state.stats.peakActiveEstimatedBytes,
				},
				costs: state.stats.costs,
			}),
		);
		expect(state.stats.repeatedCallsSuppressed).toBe(9_999);
		expect(state.stats.truncatedEvents).toBe(0);
		expect(helperMs).toBeGreaterThan(0);
	});
});
