import { describe, expect, test } from 'bun:test';
import { getBrowserErrorState } from '../src/browser-runtime.ts';
import { expectFunction, loadBrowserInstrumented, startRuntime, withClick } from './helpers.ts';

const observedPrimitives = (error: unknown) => {
	const snapshot = getBrowserErrorState(error);
	return (
		snapshot?.events.flatMap((event) => {
			if (event.type !== 'expression_observed' || event.value.kind !== 'primitive') return [];
			return [event.value.value];
		}) ?? []
	);
};

const observedUndefined = (error: unknown) =>
	getBrowserErrorState(error)?.events.some(
		(event) => event.type === 'expression_observed' && event.value.kind === 'undefined',
	) === true;

describe('stage 5 incident evidence', () => {
	test('Incident A keeps stale id and missing settings', () => {
		startRuntime();
		const failOnStaleProject = expectFunction(
			loadBrowserInstrumented(
				`
const failOnStaleProject = (heldProject) => {
  const selectedId = heldProject?.id ?? null;
  const settings = heldProject.settings;
  if (!settings) throw new TypeError('missing settings');
  return settings.channel;
};
`,
				'incident-a.js',
				'failOnStaleProject',
			),
		);
		let thrown: unknown;
		try {
			withClick(() => failOnStaleProject({ id: 'proj_stale', name: 'Acme' }));
		} catch (error) {
			thrown = error;
		}
		expect(observedPrimitives(thrown)).toContain('proj_stale');
		expect(observedUndefined(thrown)).toBe(true);
	});

	test('Incident B keeps presented.status', () => {
		startRuntime();
		const failAfterPresent = expectFunction(
			loadBrowserInstrumented(
				`
const failAfterPresent = (presented) => {
  const status = presented.status;
  throw new TypeError('presented cart was ' + status);
};
`,
				'incident-b.js',
				'failAfterPresent',
			),
		);
		let thrown: unknown;
		try {
			withClick(() => failAfterPresent({ status: 'known' }));
		} catch (error) {
			thrown = error;
		}
		expect(observedPrimitives(thrown)).toContain('known');
	});

	test('Incident C keeps email, message, and fetch error text', () => {
		startRuntime();
		const submitAccessRequest = expectFunction(
			loadBrowserInstrumented(
				`
const submitAccessRequest = (input) => {
  const email = input.email;
  const message = input.message;
  const error = { value: { message: 'Failed to fetch' } };
  const result = { success: false, errorMessage: error.value.message ?? 'Failed' };
  throw new Error(result.errorMessage);
};
`,
				'incident-c.js',
				'submitAccessRequest',
			),
		);
		let thrown: unknown;
		try {
			withClick(() => submitAccessRequest({ email: 'dogfood@example.com', message: 'stage-5' }));
		} catch (error) {
			thrown = error;
		}
		const primitives = observedPrimitives(thrown);
		expect(primitives).toContain('dogfood@example.com');
		expect(primitives).toContain('stage-5');
		expect(primitives).toContain('Failed to fetch');
	});
});
