import { describe, expect, test } from 'bun:test';
import { classifyFunctions } from '@rasputin-ai/instrumentation';
import { getBrowserErrorState } from '../src/browser-runtime.ts';
import {
	captureValue,
	MAX_OWN_KEYS_ENUMERATION,
	tagVerifiedOrdinary,
} from '../src/captured-value.ts';
import { expectFunction, loadBrowserInstrumented, startRuntime, withClick } from './helpers.ts';

const enterOf = (thrown: unknown, name: string) => {
	const snapshot = getBrowserErrorState(thrown);
	const functionName = (functionId: string) =>
		snapshot?.functions.find((fn) => fn.functionId === functionId)?.name;
	return snapshot?.events.find(
		(event) => event.type === 'function_enter' && functionName(event.functionId) === name,
	);
};

const returnOf = (thrown: unknown, name: string) => {
	const snapshot = getBrowserErrorState(thrown);
	const enter = enterOf(thrown, name);
	const callId = enter && enter.type === 'function_enter' ? enter.callId : undefined;
	const exit = snapshot?.events.find(
		(event) => event.type === 'function_exit' && event.callId === callId,
	);
	return exit && exit.type === 'function_exit' ? exit.returnValue : undefined;
};

const throwFrom = (source: string, fileName: string, expression: string) => {
	const target = expectFunction(loadBrowserInstrumented(source, fileName, expression));
	try {
		withClick(() => target());
	} catch (error) {
		return error;
	}
	throw new Error('expected throw');
};

describe('private-beta value model gates', () => {
	test('renaming a helper does not change capture class', () => {
		const source = `
function isReady(user) {
  const settings = user.profile.settings;
  return settings.enabled && settings.verified;
}
function checkReady(user) {
  const settings = user.profile.settings;
  return settings.enabled && settings.verified;
}
`;
		const classified = Object.fromEntries(
			classifyFunctions(source, 'rename.ts').map((item) => [item.name, item.captureClass]),
		);
		expect(classified.isReady).toBe('full');
		expect(classified.checkReady).toBe('full');
	});

	test('structure helpers keep cheap primitive returns and omit arguments', () => {
		startRuntime();
		const thrown = throwFrom(
			`
const isRecord = (value) => typeof value === 'object' && value !== null && !Array.isArray(value);
function explode() {
  isRecord({ name: 'Required' });
  throw new Error('done');
}
`,
			'value-model-primitive.js',
			'explode',
		);
		const enter = enterOf(thrown, 'isRecord');
		expect(enter && enter.type === 'function_enter' ? enter.args : undefined).toBeUndefined();
		expect(returnOf(thrown, 'isRecord')).toEqual({ kind: 'primitive', value: true });
	});

	test('named helpers that do real work stay full and capture primitive returns', () => {
		startRuntime();
		const thrown = throwFrom(
			`
const hasCreateRecipientErrors = (errors) => Object.values(errors).some(Boolean);
function explode() {
  hasCreateRecipientErrors({ name: 'Required' });
  throw new Error('done');
}
`,
			'value-model-named-full.js',
			'explode',
		);
		expect(returnOf(thrown, 'hasCreateRecipientErrors')).toEqual({
			kind: 'primitive',
			value: true,
		});
	});

	test('native JSON.parse without a reviver is expandable; a reviver is not', () => {
		startRuntime();
		const trusted = throwFrom(
			`
function explode(value) { throw new Error('x'); }
function run() {
  const data = JSON.parse(${JSON.stringify(JSON.stringify({ payload: { id: 'rec_1' } }))});
  explode(data);
}
`,
			'value-model-parse.js',
			'run',
		);
		const trustedArg = enterOf(trusted, 'explode');
		expect(
			trustedArg && trustedArg.type === 'function_enter' ? trustedArg.args?.[0] : undefined,
		).toMatchObject({
			kind: 'struct',
			entries: expect.arrayContaining([
				{
					key: 'payload',
					value: {
						kind: 'struct',
						entries: expect.arrayContaining([
							{ key: 'id', value: { kind: 'primitive', value: 'rec_1' } },
						]),
					},
				},
			]),
		});

		const revived = throwFrom(
			`
function explode(value) { throw new Error('x'); }
function run() {
  const data = JSON.parse(${JSON.stringify(JSON.stringify({ payload: { id: 'rec_1' } }))}, (_key, value) => value);
  explode(data);
}
`,
			'value-model-reviver.js',
			'run',
		);
		const revivedArg = enterOf(revived, 'explode');
		expect(
			revivedArg && revivedArg.type === 'function_enter' ? revivedArg.args?.[0] : undefined,
		).toMatchObject({
			kind: 'opaque',
			jsType: 'object',
		});
	});

	test('wide objects degrade with an explicit reason after ownKeys', () => {
		const object: Record<string, number> = {};
		tagVerifiedOrdinary(object);
		for (let index = 0; index <= MAX_OWN_KEYS_ENUMERATION; index += 1) {
			object[`k${index}`] = index;
		}
		expect(captureValue(object)).toEqual({
			kind: 'struct',
			entries: [],
			truncated: true,
			reason: 'wide_object',
		});
	});
});
