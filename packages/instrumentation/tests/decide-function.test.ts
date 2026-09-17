import { describe, expect, test } from 'bun:test';
import { transformSource } from '../src/transform-source';

describe('transformSource decideFunction', () => {
	test('skips selected functions and still instruments nested user work', () => {
		const source = `
export default function Page(renderer) {
  function formatName(name) { return name.toUpperCase(); }
  return formatName('ab');
}
`;
		const transformed = transformSource(source, {
			filePath: 'Page.js',
			decideFunction: ({ name }) => (name === 'Page' ? 'skip' : 'instrument'),
		});
		expect(transformed?.code).toContain('rasputin.instrumented.v3');
		expect(
			transformed?.delta.functions.some((fn) => fn.name === 'formatName' && fn.instrumented),
		).toBe(true);
		expect(transformed?.delta.functions.some((fn) => fn.name === 'Page')).toBe(false);
		expect(transformed?.code).toMatch(/function Page\(renderer\) \{\s*function formatName/);
	});
});
