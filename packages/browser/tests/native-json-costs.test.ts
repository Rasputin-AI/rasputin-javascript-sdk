import { describe, expect, test } from 'bun:test';
import { gzipSync } from 'node:zlib';
import { instrumentBrowserSource, instrumentJsonProducers } from '@rasputin-ai/instrumentation';
import { getBrowserRuntimeState, registerBrowserIdentities } from '../src/browser-runtime.ts';
import { captureValue } from '../src/captured-value.ts';
import { expectFunction, probePath, startRuntime, withClick } from './helpers.ts';

const timeNs = (run: () => void, iterations: number) => {
	const started = Bun.nanoseconds();
	for (let index = 0; index < iterations; index += 1) run();
	return (Bun.nanoseconds() - started) / iterations;
};

describe('native JSON producer costs', () => {
	test('measures parse, response.json, huge graphs, and producer-only inflation', async () => {
		startRuntime({ profileCosts: true, settlingMs: 5 });
		const parseSource = `
function decode(text) { return JSON.parse(text); }
`;
		const parseInstrumented = instrumentBrowserSource(parseSource, probePath('json-cost-parse.js'));
		const decode = expectFunction(new Function(`${parseInstrumented.code}; return decode;`)());
		const small = JSON.stringify({ payload: { id: 'rec_1', name: 'Ada' } });
		const mid: Record<string, number> = {};
		for (let index = 0; index < 28; index += 1) mid[`k${index}`] = index;
		const midText = JSON.stringify(mid);
		const huge: Record<string, number> = {};
		for (let index = 0; index < 5_000; index += 1) huge[`k${index}`] = index;
		const hugeText = JSON.stringify(huge);
		decode(small);
		decode(midText);
		const smallNs = timeNs(() => {
			decode(small);
		}, 800);
		const midNs = timeNs(() => {
			decode(midText);
		}, 200);
		const hugeStarted = Bun.nanoseconds();
		const hugeValue = decode(hugeText);
		const hugeNs = Bun.nanoseconds() - hugeStarted;
		const capturedHuge = captureValue(hugeValue);

		const clientSource = `
async function post(url) {
  const response = await fetch(url);
  const data = await response.json();
  return { data, error: null };
}
`;
		const client = instrumentJsonProducers(clientSource, probePath('node_modules/cost-client.js'));
		const full = instrumentBrowserSource(clientSource, probePath('cost-client-full.js'));
		if (full.identities.length > 0) registerBrowserIdentities(full.identities);
		const previous = Reflect.get(globalThis, 'fetch');
		Reflect.set(globalThis, 'fetch', async () => new Response(small, { status: 200 }));
		try {
			const post = expectFunction(new Function(`${full.code}; return post;`)());
			const started = performance.now();
			withClick(() => post('/recipients'));
			await post('/recipients');
			const recipientMs = performance.now() - started;
			const state = getBrowserRuntimeState();
			const report = {
				smallParseNs: smallNs,
				mid28ParseNs: midNs,
				huge5kParseNs: hugeNs,
				hugeKept: capturedHuge.kind === 'struct' ? capturedHuge.entries.length : 0,
				recipientMs,
				recipientPeakBytes: state.stats.peakActiveEstimatedBytes,
				recipientCaptureMs: state.stats.costs?.captureMs,
				producerOnlyInflation: client.code.length - clientSource.length,
				producerOnlyGzip: gzipSync(Buffer.from(client.code)).byteLength,
				fullInflation: full.code.length - clientSource.length,
				verificationFailed: client.verificationFailed ?? full.verificationFailed,
			};
			console.log(JSON.stringify(report));
			expect(smallNs).toBeGreaterThan(0);
			expect(capturedHuge.kind === 'struct' ? capturedHuge.truncated : false).toBe(true);
			expect(client.code.length).toBeGreaterThan(clientSource.length);
		} finally {
			if (previous === undefined) Reflect.deleteProperty(globalThis, 'fetch');
			else Reflect.set(globalThis, 'fetch', previous);
		}
	});
});
