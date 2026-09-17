import { describe, expect, test } from 'bun:test';
import { instrumentBrowserSource, instrumentProvenanceSource } from '@rasputin-ai/instrumentation';
import {
	getBrowserErrorState,
	getBrowserRuntimeState,
	registerBrowserIdentities,
	resetBrowserRuntime,
} from '../src/browser-runtime.ts';
import { isVerifiedOrdinary } from '../src/captured-value.ts';
import { expectFunction, probePath, startRuntime, withClick } from './helpers.ts';
import { createHostileObject } from './hostile.ts';

const RECIPIENT = {
	id: 'rec_1',
	name: 'Pierre Mingels',
	wallet_address: '0x000000...',
	country: 'Hungary',
};
const envelope = { payload: RECIPIENT };

const jsonResponse = (body: unknown) =>
	new Response(JSON.stringify(body), {
		status: 200,
		headers: { 'content-type': 'application/json' },
	});

const badJsonResponse = () =>
	new Response('not-json', {
		status: 200,
		headers: { 'content-type': 'application/json' },
	});

const throwAfter = async (run: () => unknown) => {
	try {
		await withClick(() => run());
	} catch (error) {
		return error;
	}
	throw new Error('expected throw');
};

const explodedArg = (thrown: unknown) => {
	const snapshot = getBrowserErrorState(thrown);
	const functionName = (functionId: string) =>
		snapshot?.functions.find((fn) => fn.functionId === functionId)?.name;
	const enter = snapshot?.events.find(
		(event) => event.type === 'function_enter' && functionName(event.functionId) === 'explode',
	);
	return enter && enter.type === 'function_enter' ? enter.args?.[0] : undefined;
};

const recipientFrom = (value: unknown) => {
	if (!value || typeof value !== 'object' || !('kind' in value) || value.kind !== 'struct') {
		return undefined;
	}
	if (!('entries' in value) || !Array.isArray(value.entries)) return undefined;
	for (const entry of value.entries) {
		if (!entry || typeof entry !== 'object' || !('key' in entry) || entry.key !== 'recipient') {
			continue;
		}
		if (!('value' in entry)) continue;
		return entry.value;
	}
	return undefined;
};

const expectOpaqueRecipient = (thrown: unknown) => {
	const recipient = recipientFrom(explodedArg(thrown));
	expect(recipient).toMatchObject({ kind: 'opaque', jsType: 'object' });
	expect(recipient).not.toMatchObject({ kind: 'struct', entries: [] });
};

const expectExpandableRecipient = (thrown: unknown) => {
	expect(recipientFrom(explodedArg(thrown))).toMatchObject({
		kind: 'struct',
		entries: expect.arrayContaining([{ key: 'id', value: { kind: 'primitive', value: 'rec_1' } }]),
	});
};

const fireAndForgetApp = `
async function prefetch(response) {
  return response.json();
}
function explode(value) { throw new Error('blocked'); }
async function run(response, held) {
  prefetch(response);
  const foreign = await held;
  explode({ recipient: foreign, success: true });
}
`;

const loadApp = (source: string, fileName: string, expression = 'run') => {
	const instrumented = instrumentBrowserSource(source, probePath(fileName));
	expect(instrumented.verificationFailed).toBeUndefined();
	if (instrumented.identities.length > 0) registerBrowserIdentities(instrumented.identities);
	return expectFunction(new Function(`${instrumented.code}; return (${expression});`)());
};

describe('fire-and-forget JSON must not trust later Promises', () => {
	test('unrelated held object stays opaque', async () => {
		startRuntime();
		const run = loadApp(fireAndForgetApp, 'false-trust-held.js');
		const foreign = { id: 'foreign', payload: { id: 'nope' } };
		expectOpaqueRecipient(
			await throwAfter(() => run(jsonResponse(envelope), Promise.resolve(foreign))),
		);
		expect(isVerifiedOrdinary(foreign)).toBe(false);
	});

	test('later Proxy stays opaque and does not trip traps', async () => {
		startRuntime();
		const run = loadApp(fireAndForgetApp, 'false-trust-proxy.js');
		const { proxy, counts } = createHostileObject();
		expectOpaqueRecipient(
			await throwAfter(() => run(jsonResponse(envelope), Promise.resolve(proxy))),
		);
		expect(isVerifiedOrdinary(proxy)).toBe(false);
		expect(counts.ownKeys).toBe(0);
		expect(counts.getOwnPropertyDescriptor).toBe(0);
	});

	test('later fetch Response stays opaque and is not {}', async () => {
		startRuntime();
		const previous = Reflect.get(globalThis, 'fetch');
		const responseB = jsonResponse({ me: true });
		Reflect.set(globalThis, 'fetch', async () => responseB);
		try {
			const run = loadApp(
				`
async function prefetch(response) { return response.json(); }
function explode(value) { throw new Error('blocked'); }
async function run(responseA) {
  prefetch(responseA);
  const responseB = await fetch('/me?token=secret');
  explode({ recipient: responseB, success: true });
}
`,
				'false-trust-response.js',
			);
			const thrown = await throwAfter(() => run(jsonResponse(envelope)));
			expectOpaqueRecipient(thrown);
			expect(isVerifiedOrdinary(responseB)).toBe(false);
		} finally {
			if (previous === undefined) Reflect.deleteProperty(globalThis, 'fetch');
			else Reflect.set(globalThis, 'fetch', previous);
		}
	});

	test('uninstrumented helper after prefetch stays opaque', async () => {
		startRuntime();
		const run = loadApp(
			`
async function prefetch(response) { return response.json(); }
function explode(value) { throw new Error('blocked'); }
async function run(response, helper) {
  prefetch(response);
  const value = await helper();
  explode({ recipient: value, success: true });
}
`,
			'false-trust-helper.js',
		);
		const helper = async () => ({ id: 'gap', payload: { id: 'nope' } });
		expectOpaqueRecipient(await throwAfter(() => run(jsonResponse(envelope), helper)));
	});

	test('concurrent leftover producers do not mix onto a held Promise', async () => {
		startRuntime();
		const run = loadApp(
			`
async function prefetch(response) { return response.json(); }
function explode(value) { throw new Error('blocked'); }
async function run(left, right, held) {
  prefetch(left);
  prefetch(right);
  const foreign = await held;
  explode({ recipient: foreign, success: true });
}
`,
			'false-trust-concurrent.js',
		);
		expectOpaqueRecipient(
			await throwAfter(() =>
				run(
					jsonResponse(envelope),
					jsonResponse({ payload: { id: 'rec_2' } }),
					Promise.resolve({ id: 'held' }),
				),
			),
		);
	});

	test('producer reject does not trust a later held Promise', async () => {
		startRuntime();
		const run = loadApp(
			`
async function prefetch(response) { return response.json(); }
function explode(value) { throw new Error('blocked'); }
async function run(bad, held) {
  prefetch(bad).catch(() => {});
  const foreign = await held;
  explode({ recipient: foreign, success: true });
}
`,
			'false-trust-reject.js',
		);
		expectOpaqueRecipient(
			await throwAfter(() => run(badJsonResponse(), Promise.resolve({ id: 'held' }))),
		);
	});

	test('unbound returned Promise leftover does not attach later', async () => {
		startRuntime();
		const run = loadApp(fireAndForgetApp, 'false-trust-unbound.js');
		const leftover = jsonResponse(envelope);
		void Promise.resolve(withClick(() => run(leftover, new Promise(() => {})))).catch(() => {});
		expect(getBrowserRuntimeState().open.length).toBeGreaterThan(0);
		const later = loadApp(
			`
function explode(value) { throw new Error('blocked'); }
async function later(held) {
  const foreign = await held;
  explode({ recipient: foreign, success: true });
}
`,
			'false-trust-later.js',
			'later',
		);
		expectOpaqueRecipient(await throwAfter(() => later(Promise.resolve({ id: 'late' }))));
	});

	test('reset clears leftover adopt frames before a later await', async () => {
		startRuntime();
		const first = loadApp(fireAndForgetApp, 'false-trust-reset-1.js');
		void Promise.resolve(
			withClick(() => first(jsonResponse(envelope), new Promise(() => {}))),
		).catch(() => {});
		resetBrowserRuntime();
		startRuntime();
		const second = loadApp(
			`
function explode(value) { throw new Error('blocked'); }
async function later(held) {
  const foreign = await held;
  explode({ recipient: foreign, success: true });
}
`,
			'false-trust-reset-2.js',
			'later',
		);
		expectOpaqueRecipient(await throwAfter(() => second(Promise.resolve({ id: 'after-reset' }))));
	});

	test('late await of an unrelated Promise stays opaque', async () => {
		startRuntime();
		const run = loadApp(
			`
async function prefetch(response) { return response.json(); }
function explode(value) { throw new Error('blocked'); }
async function run(response, held) {
  prefetch(response);
  await Promise.resolve();
  const foreign = await held;
  explode({ recipient: foreign, success: true });
}
`,
			'false-trust-late.js',
		);
		expectOpaqueRecipient(
			await throwAfter(() => run(jsonResponse(envelope), Promise.resolve({ id: 'late' }))),
		);
	});
});

describe('supported nested JSON forwarding still propagates', () => {
	const twoLayer = `
async function decode(r) { return r.json(); }
async function client(r) { return decode(r); }
`;
	const app = `
function explode(value) { throw new Error('blocked'); }
async function submit(response) {
  const data = await client(response);
  explode({ recipient: data.payload, success: true });
}
`;

	test('provenance-only two-layer data.payload expands', async () => {
		startRuntime();
		const dep = instrumentProvenanceSource(twoLayer, probePath('node_modules/two/index.js'));
		const compiled = instrumentBrowserSource(app, probePath('app-two.js'));
		expect(dep.verificationFailed).toBeUndefined();
		expect(compiled.verificationFailed).toBeUndefined();
		if (compiled.identities.length > 0) registerBrowserIdentities(compiled.identities);
		const submit = expectFunction(new Function(`${dep.code}; ${compiled.code}; return submit;`)());
		expectExpandableRecipient(await throwAfter(() => submit(jsonResponse(envelope))));
	});

	test('full-app two-layer data.payload expands', async () => {
		startRuntime();
		const submit = loadApp(`${twoLayer}\n${app}`, 'full-two.js', 'submit');
		expectExpandableRecipient(await throwAfter(() => submit(jsonResponse(envelope))));
	});

	test('realistic client.post data.payload expands in both modes', async () => {
		const client = `
async function readJson(response) { return response.json(); }
async function send(url, init) {
  const response = await fetch(url, init);
  return readJson(response);
}
async function post(path, body) {
  const data = await send(path, { method: 'POST', body: JSON.stringify(body) });
  return { data, error: null };
}
const client = { post };
`;
		const appPost = `
function explode(value) { throw new Error('blocked'); }
async function submit() {
  const { data } = await client.post('/recipients', { name: 'Ada' });
  explode({ recipient: data.payload, success: true });
}
`;
		const previous = Reflect.get(globalThis, 'fetch');
		Reflect.set(globalThis, 'fetch', async () => jsonResponse(envelope));
		try {
			startRuntime();
			const dep = instrumentProvenanceSource(client, probePath('node_modules/client/index.js'));
			const compiled = instrumentBrowserSource(appPost, probePath('app-client.js'));
			if (compiled.identities.length > 0) registerBrowserIdentities(compiled.identities);
			const provenance = expectFunction(
				new Function(`${dep.code}; ${compiled.code}; return submit;`)(),
			);
			expectExpandableRecipient(await throwAfter(() => provenance()));
			startRuntime();
			const full = loadApp(`${client}\n${appPost}`, 'full-client.js', 'submit');
			expectExpandableRecipient(await throwAfter(() => full()));
		} finally {
			if (previous === undefined) Reflect.deleteProperty(globalThis, 'fetch');
			else Reflect.set(globalThis, 'fetch', previous);
		}
	});
});

describe('uninstrumented gaps fail opaque', () => {
	test('plain decode between producer and app stays opaque', async () => {
		startRuntime();
		const gap = `async function client(r) { return r.json(); }`;
		const app = `
function explode(value) { throw new Error('blocked'); }
async function submit(response) {
  const data = await client(response);
  explode({ recipient: data.payload, success: true });
}
`;
		const compiled = instrumentBrowserSource(app, probePath('gap-app.js'));
		if (compiled.identities.length > 0) registerBrowserIdentities(compiled.identities);
		const submit = expectFunction(new Function(`${gap}; ${compiled.code}; return submit;`)());
		expectOpaqueRecipient(await throwAfter(() => submit(jsonResponse(envelope))));
	});
});
