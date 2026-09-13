import { describe, expect, test } from 'bun:test';
import { gzipSync } from 'node:zlib';
import { instrumentBrowserSource } from '@rasputin-ai/instrumentation';
import { getBrowserRuntimeState, registerBrowserIdentities } from '../src/browser-runtime.ts';
import { captureValue, tagVerifiedOrdinary } from '../src/captured-value.ts';
import {
	expectFunction,
	loadBrowserInstrumented,
	probePath,
	startRuntime,
	withClick,
} from './helpers.ts';

const timeNs = (run: () => void, iterations: number) => {
	const started = Bun.nanoseconds();
	for (let index = 0; index < iterations; index += 1) run();
	return (Bun.nanoseconds() - started) / iterations;
};

const presenter = `
const isRecord = (value) => typeof value === 'object' && value !== null && !Array.isArray(value);
const typedObjectEntries = (value) =>
  Object.entries(value)
    .filter(([key]) => !String(key).startsWith('__'))
    .map(([key, nested]) => ({ key, value: presentReplayValue(nested) }));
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
`;

describe('provenance capture costs', () => {
	test('measures ordinary walks, huge ownKeys, recipient flow, presentHeavy, and gzip', async () => {
		startRuntime({ profileCosts: true, settlingMs: 5 });
		const small = tagVerifiedOrdinary({ id: 1, name: 'Ada' });
		const midKeys: Record<string, number> = {};
		for (let index = 0; index < 28; index += 1) midKeys[`k${index}`] = index;
		tagVerifiedOrdinary(midKeys);
		const nested = tagVerifiedOrdinary({
			child: tagVerifiedOrdinary({
				inner: tagVerifiedOrdinary({ n: 1, ok: true }),
			}),
		});
		const huge: Record<string, number> = {};
		tagVerifiedOrdinary(huge);
		for (let index = 0; index < 20_000; index += 1) huge[`k${index}`] = index;
		for (let index = 0; index < 200; index += 1) {
			captureValue(small);
			captureValue(midKeys);
			captureValue(nested);
		}
		Reflect.ownKeys(huge);
		captureValue(huge);

		const smallNs = timeNs(() => {
			captureValue(small);
		}, 2_000);
		const midNs = timeNs(() => {
			captureValue(midKeys);
		}, 800);
		const nestedNs = timeNs(() => {
			captureValue(nested);
		}, 800);
		const repeatedNs = timeNs(() => {
			captureValue(small);
		}, 8_000);
		const ownKeysNs = timeNs(() => {
			Reflect.ownKeys(huge);
		}, 20);
		const hugeCaptureNs = timeNs(() => {
			captureValue(huge);
		}, 20);

		const recipientSource = `
const defaultCreateRecipientPayload = (name, type, walletAddress, country) => ({
  name, type, wallet_address: walletAddress, country,
});
const createNewRecipient = async (input) => ({ success: true, recipient: input });
const submit = async (name, type, walletAddress, country) => {
  const response = await createNewRecipient(
    defaultCreateRecipientPayload(name, type, walletAddress, country),
  );
  throw new Error('blocked');
  return response;
};
`;
		const recipientInstrumented = instrumentBrowserSource(
			recipientSource,
			probePath('provenance-cost-recipient.js'),
		);
		if (recipientInstrumented.identities.length > 0) {
			registerBrowserIdentities(recipientInstrumented.identities);
		}
		const submit = expectFunction(new Function(`${recipientInstrumented.code}; return submit;`)());
		const recipientStarted = performance.now();
		try {
			await withClick(() => submit('Pierre Mingels', 'INDIVIDUAL', '0x000000...', 'Hungary'));
		} catch {
			// Expected throw after the dummy create returns.
		}
		const recipientMs = performance.now() - recipientStarted;
		const recipientState = getBrowserRuntimeState();

		const heavy = expectFunction(
			loadBrowserInstrumented(presenter, 'provenance-present-heavy.js', 'presentHeavy'),
		);
		const heavyStarted = performance.now();
		withClick(() => heavy(400));
		const presentHeavyMs = performance.now() - heavyStarted;
		const heavyState = getBrowserRuntimeState();

		const captureModule = await Bun.file(
			new URL('../src/captured-value.ts', import.meta.url),
		).text();
		const captureGzip = gzipSync(Buffer.from(captureModule)).byteLength;
		const recipientGzip = gzipSync(Buffer.from(recipientInstrumented.code)).byteLength;
		const wrapInflation = recipientInstrumented.code.length - recipientSource.length;

		const report = {
			smallObjectNs: smallNs,
			mid28KeyNs: midNs,
			nestedNs,
			repeatedSmallNs: repeatedNs,
			ownKeys20kNs: ownKeysNs,
			huge20kCaptureNs: hugeCaptureNs,
			recipientMs,
			recipientPeakBytes: recipientState.stats.peakActiveEstimatedBytes,
			recipientCaptureMs: recipientState.stats.costs?.captureMs,
			presentHeavyMs,
			presentHeavyPeakBytes: heavyState.stats.peakActiveEstimatedBytes,
			capturedValueTsGzip: captureGzip,
			recipientInstrumentedGzip: recipientGzip,
			recipientWrapInflationBytes: wrapInflation,
		};
		console.log(JSON.stringify(report));
		expect(smallNs).toBeGreaterThan(0);
		expect(ownKeysNs).toBeGreaterThan(hugeCaptureNs * 0.2);
		expect(recipientState.stats.peakActiveEstimatedBytes).toBeGreaterThan(0);
		expect(captureGzip).toBeGreaterThan(0);
	});

	test('ownKeys on a 100k-key identity still costs, then capture stops without walking keys', () => {
		const huge: Record<string, number> = {};
		tagVerifiedOrdinary(huge);
		for (let index = 0; index < 100_000; index += 1) huge[`k${index}`] = index;
		const ownKeysStarted = Bun.nanoseconds();
		const keys = Reflect.ownKeys(huge);
		const ownKeysNs = Bun.nanoseconds() - ownKeysStarted;
		const captureStarted = Bun.nanoseconds();
		const captured = captureValue(huge);
		const captureNs = Bun.nanoseconds() - captureStarted;
		console.log(
			JSON.stringify({
				keysEnumerated: keys.length,
				kept: captured.kind === 'struct' ? captured.entries.length : 0,
				reason: captured.kind === 'struct' ? captured.reason : undefined,
				ownKeysNs,
				captureNs,
			}),
		);
		expect(keys.length).toBe(100_000);
		expect(captured).toEqual({
			kind: 'struct',
			entries: [],
			truncated: true,
			reason: 'wide_object',
		});
		expect(ownKeysNs).toBeGreaterThan(0);
		expect(captureNs).toBeGreaterThan(0);
	});
});
