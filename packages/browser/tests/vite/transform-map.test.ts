import { describe, expect, test } from 'bun:test';
import { readFileSync } from 'node:fs';
import { join } from 'node:path';
import { originalPositionFor, TraceMap } from '@jridgewell/trace-mapping';
import { instrumentBrowserSource } from '@rasputin-ai/instrumentation';

describe('exact edit-model transform source map', () => {
	test('maps the explode body back to the original TypeScript line', () => {
		const filePath = join(import.meta.dir, '../../../../fixtures/browser-prototype/src/explode.ts');
		const original = readFileSync(filePath, 'utf8');
		const transformed = instrumentBrowserSource(original, filePath);
		if (transformed.verificationFailed) throw new Error('explode.ts verification failed');
		if (!transformed.map) throw new Error('exact transform map was not emitted');
		const generatedIndex = transformed.code.indexOf("Function('d'");
		expect(generatedIndex).toBeGreaterThan(0);
		const before = transformed.code.slice(0, generatedIndex);
		const line = before.split('\n').length;
		const lastBreak = before.lastIndexOf('\n');
		const column = generatedIndex - lastBreak - 1;
		const originalPosition = originalPositionFor(
			new TraceMap({
				...transformed.map,
				names: transformed.map.names ?? [],
			}),
			{ line, column },
		);
		expect(originalPosition.source?.replaceAll('\\', '/')).toContain('explode.ts');
		expect(originalPosition.line).toBe(7);
	});

	test('maps a throw statement back to the original line', () => {
		const original = `export const submitCreateRecipientForm = async (name: string) => {
	const ok = name.length > 0;
	if (!ok) return;
	throw new Error('Critical: Function blocked');
};
`;
		const transformed = instrumentBrowserSource(original, 'submit-create-recipient-form.ts');
		if (transformed.verificationFailed) throw new Error('verification failed');
		if (!transformed.map) throw new Error('exact transform map was not emitted');
		const generatedIndex = transformed.code.indexOf(
			"throw new Error('Critical: Function blocked')",
		);
		expect(generatedIndex).toBeGreaterThan(0);
		const before = transformed.code.slice(0, generatedIndex);
		const line = before.split('\n').length;
		const lastBreak = before.lastIndexOf('\n');
		const column = generatedIndex - lastBreak - 1;
		const originalPosition = originalPositionFor(
			new TraceMap({
				...transformed.map,
				names: transformed.map.names ?? [],
			}),
			{ line, column },
		);
		expect(originalPosition.line).toBe(4);
	});

	test('embeds function names in the compact register when includePlans is on', () => {
		const original = `export const submitCreateRecipientForm = async (name: string) => {
	throw new Error('Critical: Function blocked');
};
`;
		const transformed = instrumentBrowserSource(
			original,
			'submit-create-recipient-form.ts',
			undefined,
			undefined,
			172,
			{ includePlans: true },
		);
		expect(transformed.code).toContain('"submitCreateRecipientForm"');
		expect(transformed.code).toContain('register([[');
		expect(transformed.identities[0]?.compactId).toBe('172.0');
	});
});
