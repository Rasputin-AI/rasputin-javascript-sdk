import { describe, expect, test } from 'bun:test';
import { instrumentBrowserSource } from '@rasputin-ai/instrumentation';
import { getBrowserErrorState, getBrowserHistory } from '../src/browser-runtime.ts';
import { captureValue, tagVerifiedOrdinary } from '../src/captured-value.ts';
import { mapBrowserRuntimeState } from '../src/map-runtime-state.ts';
import {
	expectFunction,
	loadBrowserInstrumented,
	startRuntime,
	waitForSettling,
	withClick,
} from './helpers.ts';

const throwFrom = (source: string, fileName: string, expression: string, ...args: unknown[]) => {
	const target = expectFunction(loadBrowserInstrumented(source, fileName, expression));
	try {
		withClick(() => target(...args));
	} catch (error) {
		return error;
	}
	throw new Error('expected throw');
};

const enterOf = (thrown: unknown, name: string) => {
	const snapshot = getBrowserErrorState(thrown);
	const functionName = (functionId: string) =>
		snapshot?.functions.find((fn) => fn.functionId === functionId)?.name;
	return snapshot?.events.find(
		(event) => event.type === 'function_enter' && functionName(event.functionId) === name,
	);
};

describe('evidence honesty', () => {
	test('zero args stay [] and omitted args stay omitted', () => {
		startRuntime();
		const zero = throwFrom(
			`
function empty() { throw new Error('empty'); }
function explode() { empty(); }
`,
			'zero-args.js',
			'explode',
		);
		const emptyEnter = enterOf(zero, 'empty');
		expect(
			emptyEnter && emptyEnter.type === 'function_enter' ? emptyEnter.args : undefined,
		).toEqual([]);
		expect(
			emptyEnter && emptyEnter.type === 'function_enter' ? emptyEnter.argsOmitted : undefined,
		).toBeUndefined();

		const omitted = throwFrom(
			`
const isRecord = (value) => typeof value === 'object' && value !== null && !Array.isArray(value);
function explode() {
  isRecord({ ok: true });
  throw new Error('done');
}
`,
			'omitted-args.js',
			'explode',
		);
		const helperEnter = enterOf(omitted, 'isRecord');
		expect(
			helperEnter && helperEnter.type === 'function_enter' ? helperEnter.args : undefined,
		).toBeUndefined();
		expect(
			helperEnter && helperEnter.type === 'function_enter' ? helperEnter.argsOmitted : true,
		).toBe(true);
		const snapshot = getBrowserErrorState(omitted);
		if (!snapshot) throw new Error('missing snapshot');
		const mapped = mapBrowserRuntimeState(snapshot);
		const helperCallId =
			helperEnter && helperEnter.type === 'function_enter' ? helperEnter.callId : -1;
		const mappedHelper = mapped.events.find(
			(event) => event.type === 'function_enter' && event.callId === helperCallId,
		);
		expect(mappedHelper && 'args' in mappedHelper ? mappedHelper.args : undefined).toBeUndefined();
		expect(
			mappedHelper && 'argsOmitted' in mappedHelper ? mappedHelper.argsOmitted : undefined,
		).toBe(true);
	});

	test("a later throw on a suppressed call keeps that invocation's arguments", () => {
		startRuntime({ maxCapturedCallsPerFunction: 1 });
		const thrown = throwFrom(
			`
function check(value) {
  if (value === 'boom') throw new Error('blocked');
  return value;
}
function explode() {
  check('ok');
  check('ok');
  check('boom');
}
`,
			'suppressed-throw.js',
			'explode',
		);
		const snapshot = getBrowserErrorState(thrown);
		const thrownEvent = snapshot?.events.find((event) => event.type === 'function_throw');
		const enter = snapshot?.events.find(
			(event) =>
				event.type === 'function_enter' &&
				thrownEvent &&
				thrownEvent.type === 'function_throw' &&
				event.callId === thrownEvent.callId,
		);
		expect(enter && enter.type === 'function_enter' ? enter.args : undefined).toEqual([
			{ kind: 'primitive', value: 'boom' },
		]);
		const suppressed = snapshot?.events.find((event) => event.type === 'function_calls_suppressed');
		expect(
			suppressed && suppressed.type === 'function_calls_suppressed'
				? suppressed.suppressedCallCount
				: 0,
		).toBe(2);
	});

	test('suppressedCallCount increments for later repeats and survives journal pressure', () => {
		startRuntime({ maxStructuralEvents: 8, maxValueEvents: 80, maxCapturedCallsPerFunction: 1 });
		const thrown = throwFrom(
			`
function tick(n) { return n; }
function explode() {
  for (let index = 0; index < 20; index++) tick(index);
  throw new Error('done');
}
`,
			'suppression-count.js',
			'explode',
		);
		const snapshot = getBrowserErrorState(thrown);
		const suppressed = snapshot?.events.filter(
			(event) => event.type === 'function_calls_suppressed',
		);
		expect(suppressed).toHaveLength(1);
		expect(
			suppressed?.[0] && suppressed[0].type === 'function_calls_suppressed'
				? suppressed[0].suppressedCallCount
				: 0,
		).toBe(19);
		const tickEnters = snapshot?.events.filter((event) => {
			if (event.type !== 'function_enter') return false;
			return snapshot.functions.find((fn) => fn.functionId === event.functionId)?.name === 'tick';
		});
		expect(tickEnters).toHaveLength(1);
	});

	test('a throw after thousands of suppressed calls keeps failing-call args and ancestry', () => {
		startRuntime({ maxStructuralEvents: 12, maxValueEvents: 80, maxCapturedCallsPerFunction: 1 });
		const thrown = throwFrom(
			`
function check(value) {
  if (value === 'boom') throw new Error('blocked');
  return value;
}
function explode() {
  for (let index = 0; index < 3000; index++) check(index);
  check('boom');
}
`,
			'suppressed-throw-many.js',
			'explode',
		);
		const snapshot = getBrowserErrorState(thrown);
		const thrownEvent = snapshot?.events.find((event) => event.type === 'function_throw');
		const enter = snapshot?.events.find(
			(event) =>
				event.type === 'function_enter' &&
				thrownEvent &&
				thrownEvent.type === 'function_throw' &&
				event.callId === thrownEvent.callId,
		);
		expect(enter && enter.type === 'function_enter' ? enter.args : undefined).toEqual([
			{ kind: 'primitive', value: 'boom' },
		]);
		const suppressed = snapshot?.events.find((event) => event.type === 'function_calls_suppressed');
		expect(
			suppressed && suppressed.type === 'function_calls_suppressed'
				? suppressed.suppressedCallCount
				: 0,
		).toBe(3000);
		const names = new Map((snapshot?.functions ?? []).map((fn) => [fn.functionId, fn.name]));
		const byCall = new Map(
			(snapshot?.events ?? []).flatMap((event) =>
				event.type === 'function_enter' ? [[event.callId, event] as const] : [],
			),
		);
		let cursor =
			thrownEvent && thrownEvent.type === 'function_throw'
				? byCall.get(thrownEvent.callId)
				: undefined;
		const chain: string[] = [];
		while (cursor && cursor.type === 'function_enter') {
			chain.push(names.get(cursor.functionId) ?? cursor.functionId);
			cursor = cursor.parentCallId === undefined ? undefined : byCall.get(cursor.parentCallId);
		}
		expect(chain).toEqual(['check', 'explode']);
	});

	test('symbol-only verified objects are partial, not empty complete structs', () => {
		const value: Record<PropertyKey, number> = {};
		value[Symbol('hidden')] = 1;
		tagVerifiedOrdinary(value);
		expect(captureValue(value)).toEqual({
			kind: 'struct',
			entries: [],
			truncated: true,
			reason: 'omitted_symbols',
		});
	});

	test('opaque arrays are not captured as empty arrays', () => {
		expect(captureValue([])).toEqual({ kind: 'opaque', jsType: 'object', array: true });
	});

	test('richer JSON structs still redact sensitive names', () => {
		startRuntime();
		const thrown = throwFrom(
			`
function explode(value) { throw new Error('blocked'); }
function run() {
  explode(JSON.parse(${JSON.stringify(JSON.stringify({ id: 'rec_1', password: 'secret', token: 'tok' }))}));
}
`,
			'json-privacy.js',
			'run',
		);
		const enter = enterOf(thrown, 'explode');
		expect(enter && enter.type === 'function_enter' ? enter.args?.[0] : undefined).toMatchObject({
			kind: 'struct',
			entries: expect.arrayContaining([
				{ key: 'id', value: { kind: 'primitive', value: 'rec_1' } },
				{ key: 'password', value: { kind: 'redacted' } },
				{ key: 'token', value: { kind: 'redacted' } },
			]),
		});
	});

	test('verified JSON expands names and emails while tokens stay redacted', () => {
		startRuntime();
		const thrown = throwFrom(
			`
function explode(value) { throw new Error('blocked'); }
function run() {
  explode(JSON.parse(${JSON.stringify(
		JSON.stringify({
			name: 'Ada',
			email: 'ada@example.com',
			wallet_address: '0xabc',
			token: 'tok',
		}),
	)}));
}
`,
			'json-pii.js',
			'run',
		);
		const enter = enterOf(thrown, 'explode');
		expect(enter && enter.type === 'function_enter' ? enter.args?.[0] : undefined).toMatchObject({
			kind: 'struct',
			entries: expect.arrayContaining([
				{ key: 'name', value: { kind: 'primitive', value: 'Ada' } },
				{ key: 'email', value: { kind: 'primitive', value: 'ada@example.com' } },
				{ key: 'wallet_address', value: { kind: 'primitive', value: '0xabc' } },
				{ key: 'token', value: { kind: 'redacted' } },
			]),
		});
	});

	test('TypeError throw events keep the subclass name', () => {
		startRuntime();
		const thrown = throwFrom(
			`
function explode() { throw new TypeError('bad-type'); }
`,
			'type-error-name.js',
			'explode',
		);
		const snapshot = getBrowserErrorState(thrown);
		if (!snapshot) throw new Error('missing snapshot');
		const throwEvent = snapshot.events.find((event) => event.type === 'function_throw');
		expect(
			throwEvent && throwEvent.type === 'function_throw' ? throwEvent.errorName : undefined,
		).toBe('TypeError');
		expect(
			throwEvent && throwEvent.type === 'function_throw' ? throwEvent.errorMessage : undefined,
		).toBe('bad-type');
		const mapped = mapBrowserRuntimeState(snapshot);
		const mappedThrow = mapped.events.find((event) => event.type === 'function_throw');
		expect(mappedThrow && 'error' in mappedThrow ? mappedThrow.error : undefined).toEqual({
			name: 'TypeError',
			message: 'bad-type',
		});
	});

	test('value-budget omission is mapped as partial, not complete', () => {
		startRuntime({ maxValueEvents: 1 });
		const thrown = throwFrom(
			`
function keep(value) { return value; }
function explode() {
  keep('one');
  keep('two');
  throw new Error('done');
}
`,
			'value-budget.js',
			'explode',
		);
		const snapshot = getBrowserErrorState(thrown);
		expect(snapshot?.partial).toBe(true);
		expect(snapshot?.provenanceNotes).toContain('value observations omitted');
		const mapped = mapBrowserRuntimeState(snapshot as NonNullable<typeof snapshot>);
		expect(mapped.captureProfile.functionValues).toBe('selective');
		expect(mapped.capture?.completeness).toBe('partial');
		expect(mapped.capture?.reason).toBe('value_observations_omitted');
		expect(mapped.truncated).toBeUndefined();
	});

	test('throw-time materialized ancestors stay inferred', () => {
		startRuntime({ maxStructuralEvents: 2, maxCapturedCallsPerFunction: 1 });
		const thrown = throwFrom(
			`
function inner(value) {
  if (value === 'boom') throw new Error('blocked');
  return value;
}
function mid(value) { return inner(value); }
function explode() {
  for (let index = 0; index < 8; index++) mid(index);
  mid('boom');
}
`,
			'throw-time-inferred.js',
			'explode',
		);
		const snapshot = getBrowserErrorState(thrown);
		expect(snapshot?.provenanceNotes).toContain('throw-time ancestor materialized');
		const mapped = mapBrowserRuntimeState(snapshot as NonNullable<typeof snapshot>);
		const inferred = mapped.events.filter(
			(event) =>
				event.type === 'function_enter' && 'provenance' in event && event.provenance === 'inferred',
		);
		expect(inferred.length).toBeGreaterThan(0);
		expect(
			inferred.every((event) => event.type === 'function_enter' && event.capturedAt === 'throw'),
		).toBe(true);
		expect(
			mapped.events.some(
				(event) =>
					event.type === 'function_enter' &&
					event.provenance === 'observed' &&
					event.capturedAt !== 'throw',
			),
		).toBe(true);
	});

	test('hold-budget close is not recorded as a successful execution', async () => {
		startRuntime({ settlingMs: 5, holdMs: 25 });
		const work = expectFunction(
			loadBrowserInstrumented(
				`
async function work(gate) {
  await gate;
  return 1;
}
`,
				'hold-honesty.js',
				'work',
			),
		);
		void withClick(() => work(new Promise(() => {})));
		await waitForSettling(80);
		expect(getBrowserHistory()).toEqual([]);
	});

	test('open-cap close of in-flight work is not recorded as successful', async () => {
		startRuntime({ maxOpenExecutions: 2, settlingMs: 5, holdMs: 2_000 });
		const source = `
async function work(gate) {
  await gate;
  return 1;
}
function other() { return 1 }
`;
		const work = expectFunction(loadBrowserInstrumented(source, 'open-cap-honesty.js', 'work'));
		const other = expectFunction(loadBrowserInstrumented(source, 'open-cap-honesty.js', 'other'));
		void withClick(() => work(new Promise(() => {})));
		void withClick(() => work(new Promise(() => {})));
		withClick(() => other());
		expect(getBrowserHistory().some((record) => record.functionNames.includes('work'))).toBe(false);
	});

	test('mapped throw without name or message does not invent Error', () => {
		startRuntime();
		const thrown = throwFrom(
			`
function explode() { throw Object.create(null); }
`,
			'unknown-throw.js',
			'explode',
		);
		const snapshot = getBrowserErrorState(thrown);
		if (!snapshot) throw new Error('missing snapshot');
		const throwEvent = snapshot.events.find((event) => event.type === 'function_throw');
		expect(throwEvent && throwEvent.type === 'function_throw' ? throwEvent.errorName : 'x').toBe(
			undefined,
		);
		expect(throwEvent && throwEvent.type === 'function_throw' ? throwEvent.errorMessage : 'x').toBe(
			undefined,
		);
		const mapped = mapBrowserRuntimeState(snapshot);
		const mappedThrow = mapped.events.find((event) => event.type === 'function_throw');
		expect(mappedThrow && 'error' in mappedThrow ? mappedThrow.error : undefined).toBeUndefined();
	});

	test('app files still instrument JSON.parse after selective adopt', () => {
		const compiled = instrumentBrowserSource(
			`
function add(a, b) { return a + b; }
function decode(text) { return JSON.parse(text); }
`,
			'selective-json.js',
		);
		expect(compiled.verificationFailed).toBeUndefined();
		expect(compiled.code).toContain('__rasputinM');
		expect(compiled.code).toContain('__rasputinJ.parse');
	});
});
