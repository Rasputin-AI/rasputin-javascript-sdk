import { describe, expect, test } from 'bun:test';
import { instrumentSvelteClient } from './instrument-svelte-client';

describe('svelte compiler calls', () => {
	test('leaves $state / $derived / $effect as the call itself', () => {
		const source = `
export function box(initialValue) {
  let current = $state(initialValue);
  return current;
}
function createDerivedMode() {
  const current = $derived.by(() => box(1));
  $effect(() => { current });
  $effect.pre(() => { current });
  $effect.root(() => { current });
  return current;
}
`;
		const instrumented = instrumentSvelteClient(source, 'box.svelte.js');
		expect(instrumented.verificationFailed).toBeUndefined();
		expect(instrumented.code).toMatch(/let current = \$state\(initialValue\)/);
		expect(instrumented.code).toMatch(/const current = \$derived\.by\(/);
		expect(instrumented.code).toMatch(/^\s*\$effect\(\(\) =>/m);
		expect(instrumented.code).toMatch(/\$effect\.pre\(/);
		expect(instrumented.code).toMatch(/\$effect\.root\(/);
		expect(instrumented.code).not.toMatch(/__rasputinP\(\$state\(/);
		expect(instrumented.code).not.toMatch(/__rasputinP\(\$derived/);
		expect(instrumented.code).not.toMatch(/__rasputinP\(\$effect/);
	});
});
