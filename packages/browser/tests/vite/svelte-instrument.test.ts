import { describe, expect, test } from 'bun:test';
import { classifyFunctions, instrumentBrowserSource } from '@rasputin-ai/instrumentation';

describe('browser svelte without compiler policy', () => {
	test('leaves compiled svelte unchanged and unclassified', () => {
		const source = `
import * as $ from 'svelte/internal/client';
export default function Probe($$anchor, $$props) {
  function submit() { return 1; }
}
`;
		const instrumented = instrumentBrowserSource(source, 'Probe.svelte');
		expect(instrumented.code).toBe(source);
		expect(instrumented.classifications).toEqual([]);
		expect(instrumented.identities).toEqual([]);
		expect(classifyFunctions(source, 'Probe.svelte').find((item) => item.name === 'Probe')).toEqual(
			expect.objectContaining({
				captureClass: 'full',
				captureReason: 'application function',
			}),
		);
	});
});
