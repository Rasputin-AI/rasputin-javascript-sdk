import { describe, expect, test } from 'bun:test';
import { classifyFunctions } from '@rasputin-ai/instrumentation';

const names = (source: string, fileName: string) =>
	Object.fromEntries(
		classifyFunctions(source, fileName).map((item) => [
			item.name,
			{ captureClass: item.captureClass, captureReason: item.captureReason },
		]),
	);

describe('selective instrumentation classification', () => {
	test('keeps application functions full and downgrades only obvious helpers', () => {
		const classified = names(
			`
const isRecord = (value) => typeof value === 'object' && value !== null && !Array.isArray(value);
const isIncomplete = (value) => value.status === 'partial' || value.status === 'unavailable';
const typedObjectEntries = (value) =>
  Object.entries(value)
    .filter(([key]) => !markerKeys.has(key))
    .map(([key, nested]) => ({ key, value: presentReplayValue(nested) }));
const hold = (value) => value;
const always = () => true;
const empty = () => {};
const dummyFunctionNumberTwo = () => {
  return 10000
};
const dummyFunctionNumberThree = () => {
  return 18
};
export const presentReplayValue = (value) => {
  if (!isRecord(value)) return { status: 'known' };
  const entries = typedObjectEntries(value);
  return { status: 'known', type: 'object', entries };
};
`,
			'present-helpers.ts',
		);
		expect(classified.isRecord).toEqual({
			captureClass: 'structure',
			captureReason: 'tiny predicate',
		});
		expect(classified.isIncomplete).toEqual({
			captureClass: 'structure',
			captureReason: 'tiny predicate',
		});
		expect(classified.typedObjectEntries).toEqual({
			captureClass: 'structure',
			captureReason: 'object-entries wrapper',
		});
		expect(classified.hold).toEqual({
			captureClass: 'structure',
			captureReason: 'identity wrapper',
		});
		expect(classified.always).toEqual({
			captureClass: 'full',
			captureReason: 'application function',
		});
		expect(classified.empty).toEqual({
			captureClass: 'full',
			captureReason: 'application function',
		});
		expect(classified.dummyFunctionNumberTwo).toEqual({
			captureClass: 'full',
			captureReason: 'application function',
		});
		expect(classified.dummyFunctionNumberThree).toEqual({
			captureClass: 'full',
			captureReason: 'application function',
		});
		expect(classified.presentReplayValue).toEqual({
			captureClass: 'full',
			captureReason: 'application function',
		});
		expect(classified.anonymous?.captureClass).toBe('structure');
	});

	test('does not classify by is/has/can/should name prefixes', () => {
		const source = `
export const hasCreateRecipientErrors = (errors) => {
  return Object.values(errors).some(Boolean);
};
function isReady(user) {
  const settings = user.profile.settings;
  return settings.enabled && settings.verified;
}
function checkReady(user) {
  const settings = user.profile.settings;
  return settings.enabled && settings.verified;
}
`;
		const classified = names(source, 'named-helpers.ts');
		expect(classified.hasCreateRecipientErrors).toEqual({
			captureClass: 'full',
			captureReason: 'application function',
		});
		expect(classified.isReady).toEqual(classified.checkReady);
		expect(classified.isReady?.captureClass).toBe('full');
	});

	test('does not skip functions that do real work', () => {
		const classified = names(
			`
export async function submitAccessRequest(input) {
  const { data, error } = await api.post({ email: input.email });
  if (error) return { success: false, errorMessage: error.value.message ?? 'Failed' };
  return { success: true, data: data.payload };
}
`,
			'submit.ts',
		);
		expect(classified.submitAccessRequest?.captureClass).toBe('full');
	});

	test('does not treat property-returning getters as predicates', () => {
		const classified = names(
			`
const obj = {
  read() { return this.n },
};
`,
			'getter.ts',
		);
		expect(classified.read?.captureClass).toBe('full');
	});
});
