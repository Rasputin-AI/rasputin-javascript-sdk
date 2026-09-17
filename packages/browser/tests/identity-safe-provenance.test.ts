import { describe, expect, test } from 'bun:test';
import { gzipSync } from 'node:zlib';
import { instrumentBrowserSource, instrumentProvenanceSource } from '@rasputin-ai/instrumentation';
import { getBrowserErrorState, registerBrowserIdentities } from '../src/browser-runtime.ts';
import { jsonProducerStats } from '../src/native-json-producer.ts';
import { expectFunction, expectPromise, probePath, startRuntime, withClick } from './helpers.ts';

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

const withFetch = async <T>(body: unknown, run: () => Promise<T>): Promise<T> => {
	const previous = Reflect.get(globalThis, 'fetch');
	Reflect.set(globalThis, 'fetch', async () => jsonResponse(body));
	try {
		return await run();
	} finally {
		if (previous === undefined) Reflect.deleteProperty(globalThis, 'fetch');
		else Reflect.set(globalThis, 'fetch', previous);
	}
};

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

const expectExpandableRecipient = (thrown: unknown) => {
	expect(recipientFrom(explodedArg(thrown))).toMatchObject({
		kind: 'struct',
		entries: expect.arrayContaining([{ key: 'id', value: { kind: 'primitive', value: 'rec_1' } }]),
	});
};

const expectOpaqueRecipient = (thrown: unknown) => {
	expect(recipientFrom(explodedArg(thrown))).toMatchObject({
		kind: 'opaque',
		jsType: 'object',
	});
};

const countToken = (code: string, token: string) => {
	let count = 0;
	let from = 0;
	while (true) {
		const at = code.indexOf(token, from);
		if (at === -1) return count;
		count += 1;
		from = at + token.length;
	}
};

const appFrom = (expression: string) => `
function explode(value) { throw new Error('blocked'); }
async function submit(response) {
  const data = await ${expression};
  explode({ recipient: data.payload, success: true });
}
`;

const appClientPost = `
function explode(value) { throw new Error('blocked'); }
async function submit() {
  const { data } = await client.post('/recipients', { name: 'Ada' });
  explode({ recipient: data.payload, success: true });
}
`;

type Mode = 'full' | 'provenance' | 'none';

const loadSplit = (
	depSource: string,
	depPath: string,
	appSource: string,
	appPath: string,
	mode: Mode,
	expression = 'submit',
) => {
	if (mode === 'full') {
		const combined = instrumentBrowserSource(`${depSource}\n${appSource}`, probePath(appPath));
		expect(combined.verificationFailed).toBeUndefined();
		if (combined.identities.length > 0) registerBrowserIdentities(combined.identities);
		return expectFunction(new Function(`${combined.code}; return (${expression});`)());
	}
	const dep =
		mode === 'none'
			? { code: depSource, verificationFailed: undefined }
			: instrumentProvenanceSource(depSource, probePath(depPath));
	const app = instrumentBrowserSource(appSource, probePath(appPath));
	if ('verificationFailed' in dep) expect(dep.verificationFailed).toBeUndefined();
	expect(app.verificationFailed).toBeUndefined();
	if (app.identities.length > 0) registerBrowserIdentities(app.identities);
	return expectFunction(new Function(`${dep.code}; ${app.code}; return (${expression});`)());
};

const twoLayer = `
async function decode(r) {
  return r.json();
}
async function client(r) {
  return decode(r);
}
`;

const fiveLayer = `
async function a(r) { return r.json(); }
async function b(r) { return a(r); }
async function c(r) { return b(r); }
async function d(r) { return c(r); }
async function e(r) { return d(r); }
`;

const realisticClient = `
function formatLabel(value) { return String(value ?? ''); }
function retryDelay(attempt) { return Math.min(1000 * 2 ** attempt, 8000); }
function sleep(ms) { return new Promise((resolve) => setTimeout(resolve, ms)); }
function joinUrl(base, path) {
  return String(base).replace(/\\/$/, '') + '/' + String(path).replace(/^\\//, '');
}
function encodeQuery(params) {
  return Object.keys(params)
    .map((key) => encodeURIComponent(key) + '=' + encodeURIComponent(String(params[key])))
    .join('&');
}
function parseAuthHeader(header) {
  return typeof header === 'string' && header.startsWith('Bearer ') ? header.slice(7) : '';
}
function bearer(token) { return { Authorization: 'Bearer ' + token }; }
function jsonHeaders() { return { 'content-type': 'application/json', accept: 'application/json' }; }
function mergeHeaders(left, right) { return Object.assign({}, left, right); }
function isRetryable(status) { return status === 408 || status === 429 || status >= 500; }
function formatError(status, body) { return 'http ' + status + (body ? ' ' + body : ''); }
function redactToken(token) { return token.length <= 4 ? '…' : token.slice(0, 4) + '…'; }
function cloneInit(init) { return { method: init.method, headers: mergeHeaders({}, init.headers), body: init.body }; }
function defaultTimeout(ms) { return ms == null ? 10000 : ms; }
function parsePath(url) { const at = url.indexOf('?'); return at === -1 ? url : url.slice(0, at); }
function normalizeStatus(status) { return status | 0; }
function emptyBody() { return undefined; }
function methodOf(verb) { return String(verb || 'GET').toUpperCase(); }
function toClientError(error) {
  return error instanceof Error ? error : new Error(formatLabel(error));
}
async function retry(run, attempts) {
  let last;
  for (let attempt = 0; attempt < attempts; attempt += 1) {
    try { return await run(); } catch (error) {
      last = error;
      if (attempt + 1 >= attempts) break;
      await sleep(retryDelay(attempt));
    }
  }
  throw last;
}
async function readError(response) {
  const text = await response.text();
  throw new Error(formatError(response.status, text));
}
async function readJson(response) { return response.json(); }
async function readEnvelope(response) {
  if (!response.ok) await readError(response);
  return readJson(response);
}
async function send(url, init) {
  const response = await fetch(url, init);
  return readEnvelope(response);
}
async function request(method, path, body) {
  const data = await send(joinUrl('/api', path), {
    method: methodOf(method),
    headers: mergeHeaders(jsonHeaders(), bearer(globalThis.__token ?? '')),
    body: body == null ? emptyBody() : JSON.stringify(body),
  });
  return { data, error: null };
}
async function post(path, body) { return request('POST', path, body); }
const client = { request, post, readJson };
`;

describe('identity-bound two-layer and gaps', () => {
	test('return r.json() through decode and client stays expandable', async () => {
		startRuntime();
		const submit = loadSplit(
			twoLayer,
			'node_modules/two/index.js',
			appFrom('client(response)'),
			'app-two.js',
			'provenance',
		);
		expectExpandableRecipient(await throwAfter(() => submit(jsonResponse(envelope))));
	});

	test('five async forwarding layers stay expandable', async () => {
		startRuntime();
		const submit = loadSplit(
			fiveLayer,
			'node_modules/five/index.js',
			appFrom('e(response)'),
			'app-five.js',
			'provenance',
		);
		expectExpandableRecipient(await throwAfter(() => submit(jsonResponse(envelope))));
	});

	test('await json then return foreign stays opaque', async () => {
		startRuntime();
		const submit = loadSplit(
			`
const foreign = { payload: { id: 'rec_1', name: 'Pierre Mingels', wallet_address: '0x000000...', country: 'Hungary' } };
async function decode(r) {
  await r.json();
  return foreign;
}
`,
			'node_modules/foreign/index.js',
			appFrom('decode(response)'),
			'app-foreign.js',
			'provenance',
		);
		expectOpaqueRecipient(await throwAfter(() => submit(jsonResponse(envelope))));
	});

	test('middle that returns Promise.resolve(unknown) stays opaque', async () => {
		startRuntime();
		const submit = loadSplit(
			`
async function decode(r) { return r.json(); }
async function middle(r) {
  await decode(r);
  return Promise.resolve({ payload: { id: 'rec_1', name: 'Pierre Mingels', wallet_address: '0x000000...', country: 'Hungary' } });
}
`,
			'node_modules/unknown-promise/index.js',
			appFrom('middle(response)'),
			'app-unknown.js',
			'provenance',
		);
		expectOpaqueRecipient(await throwAfter(() => submit(jsonResponse(envelope))));
	});

	test('uninstrumented helper between producer and app stays opaque', async () => {
		startRuntime();
		const decode = instrumentProvenanceSource(
			`async function decode(r) { return r.json(); }`,
			probePath('node_modules/gap-decode/index.js'),
		);
		const gap = `async function client(r) { await decode(r); return { payload: { id: 'rec_1', name: 'Pierre Mingels', wallet_address: '0x000000...', country: 'Hungary' } }; }`;
		const app = instrumentBrowserSource(appFrom('client(response)'), probePath('app-gap.js'));
		expect(decode.verificationFailed).toBeUndefined();
		expect(app.verificationFailed).toBeUndefined();
		if (app.identities.length > 0) registerBrowserIdentities(app.identities);
		const submit = expectFunction(
			new Function(`${decode.code}; ${gap}; ${app.code}; return submit;`)(),
		);
		expectOpaqueRecipient(await throwAfter(() => submit(jsonResponse(envelope))));
	});

	test('uninstrumented dependency fails closed', async () => {
		startRuntime();
		const submit = loadSplit(
			twoLayer,
			'node_modules/plain/index.js',
			appFrom('client(response)'),
			'app-plain.js',
			'none',
		);
		expectOpaqueRecipient(await throwAfter(() => submit(jsonResponse(envelope))));
	});
});

describe('identity-bound shapes', () => {
	test('recursion and delayed await before returning JSON stay expandable', async () => {
		startRuntime();
		const submit = loadSplit(
			`
async function decode(r, n) {
  if (n > 0) return decode(r, n - 1);
  await Promise.resolve();
  return r.json();
}
`,
			'node_modules/recur/index.js',
			appFrom('decode(response, 3)'),
			'app-recur.js',
			'provenance',
		);
		expectExpandableRecipient(await throwAfter(() => submit(jsonResponse(envelope))));
	});

	test('concurrent requests do not mix provenance', async () => {
		startRuntime();
		const submit = loadSplit(
			`
async function decode(r) { return r.json(); }
async function client(r) { return decode(r); }
`,
			'node_modules/conc/index.js',
			`
function explode(value) { throw new Error('blocked'); }
async function submit(left, right) {
  const first = client(left);
  const second = client(right);
  const a = await first;
  const b = await second;
  explode({ recipient: a.payload, other: b.payload });
}
`,
			'app-conc.js',
			'provenance',
		);
		const thrown = await throwAfter(() =>
			submit(jsonResponse(envelope), jsonResponse({ payload: { id: 'rec_2', name: 'Ada' } })),
		);
		expect(recipientFrom(explodedArg(thrown))).toMatchObject({
			kind: 'struct',
			entries: expect.arrayContaining([
				{ key: 'id', value: { kind: 'primitive', value: 'rec_1' } },
			]),
		});
	});

	test('catch/rethrow and rejection keep error identity', async () => {
		startRuntime();
		const source = `
async function decode(r) {
  try { return await r.json(); }
  catch (error) { throw error; }
}
`;
		const plain = expectFunction(new Function(`${source}; return decode;`)());
		const provenance = instrumentProvenanceSource(source, probePath('node_modules/rej/index.js'));
		expect(provenance.verificationFailed).toBeUndefined();
		const instrumented = expectFunction(new Function(`${provenance.code}; return decode;`)());
		const plainError = await expectPromise(plain(badJsonResponse())).then(
			() => undefined,
			(error: unknown) => error,
		);
		const instrumentedError = await expectPromise(instrumented(badJsonResponse())).then(
			() => undefined,
			(error: unknown) => error,
		);
		expect(instrumentedError).toBeInstanceOf(SyntaxError);
		expect(plainError).toBeInstanceOf(SyntaxError);
		expect(instrumentedError instanceof Error ? instrumentedError.message : '').toBe(
			plainError instanceof Error ? plainError.message : 'missing',
		);
	});

	test('custom json() stays untrusted', async () => {
		startRuntime();
		const custom = loadSplit(
			`
async function decode(r) { return r.json(); }
`,
			'node_modules/custom/index.js',
			appFrom('decode(response)'),
			'app-custom.js',
			'provenance',
		);
		const fake = {
			json() {
				return Promise.resolve(envelope);
			},
		};
		expectOpaqueRecipient(await throwAfter(() => custom(fake)));
	});

	test('Proxy returned after trusted JSON is not itself trusted', async () => {
		startRuntime();
		const proxied = loadSplit(
			`
async function decode(r) {
  const data = await r.json();
  return new Proxy(data, {});
}
`,
			'node_modules/proxy/index.js',
			`
function explode(value) { throw new Error('blocked'); }
async function submit(response) {
  const data = await decode(response);
  explode({ recipient: data, success: true });
}
`,
			'app-proxy.js',
			'provenance',
		);
		expectOpaqueRecipient(await throwAfter(() => proxied(jsonResponse(envelope))));
	});

	test('trusted parent whose child is replaced by a Proxy stays expandable at the parent', async () => {
		startRuntime();
		const submit = loadSplit(
			`
async function decode(r) { return r.json(); }
`,
			'node_modules/child-proxy/index.js',
			`
function explode(value) { throw new Error('blocked'); }
async function submit(response) {
  const data = await decode(response);
  data.payload = new Proxy({ id: 'rec_1' }, {});
  explode({ recipient: data, success: true });
}
`,
			'app-child-proxy.js',
			'provenance',
		);
		const thrown = await throwAfter(() => submit(jsonResponse(envelope)));
		const wrapper = explodedArg(thrown);
		expect(wrapper).toMatchObject({ kind: 'struct' });
		const recipient = recipientFrom(wrapper);
		expect(recipient).toMatchObject({ kind: 'struct' });
		if (!recipient || typeof recipient !== 'object' || !('entries' in recipient)) {
			throw new Error('missing parent');
		}
		const entries = recipient.entries;
		if (!Array.isArray(entries)) throw new Error('missing entries');
		const payload = entries.find(
			(entry) => entry && typeof entry === 'object' && 'key' in entry && entry.key === 'payload',
		);
		expect(payload && 'value' in payload ? payload.value : undefined).toMatchObject({
			kind: 'opaque',
			jsType: 'object',
		});
	});

	test('realistic client.post makes data.payload expandable', async () => {
		startRuntime();
		const submit = loadSplit(
			realisticClient,
			'node_modules/client/index.js',
			appClientPost,
			'app-client.js',
			'provenance',
		);
		expectExpandableRecipient(await withFetch(envelope, () => throwAfter(() => submit())));
		startRuntime();
		const full = loadSplit(
			realisticClient,
			'node_modules/client-full/index.js',
			appClientPost,
			'app-client-full.js',
			'full',
		);
		expectExpandableRecipient(await withFetch(envelope, () => throwAfter(() => full())));
	});
});

describe('identity-bound invariants', () => {
	test('does not add then, wrap Promise, or patch platform APIs', async () => {
		startRuntime();
		const then = Promise.prototype.then;
		const json = Reflect.get(Response.prototype, 'json');
		const fetchFn = Reflect.get(globalThis, 'fetch');
		const provenance = instrumentProvenanceSource(
			twoLayer,
			probePath('node_modules/ident/index.js'),
		);
		expect(provenance.verificationFailed).toBeUndefined();
		expect(provenance.code).not.toContain('.then(');
		expect(provenance.code).not.toContain('.enter(');
		expect(Promise.prototype.then).toBe(then);
		expect(Reflect.get(Response.prototype, 'json')).toBe(json);
		expect(Reflect.get(globalThis, 'fetch')).toBe(fetchFn);
		const source = `
async function wrap(response) {
  const inner = response.json();
  globalThis.__seenInner = inner;
  return inner;
}
`;
		const plain = expectFunction(new Function(`${source}; return wrap;`)());
		const sliced = instrumentProvenanceSource(source, probePath('node_modules/p-id/index.js'));
		const instrumented = expectFunction(new Function(`${sliced.code}; return wrap;`)());
		const plainOuter = plain(jsonResponse(envelope));
		const seenPlain = Reflect.get(globalThis, '__seenInner');
		const instrumentedOuter = instrumented(jsonResponse(envelope));
		const seenInstrumented = Reflect.get(globalThis, '__seenInner');
		expect(plainOuter).not.toBe(seenPlain);
		expect(instrumentedOuter).not.toBe(seenInstrumented);
		const order: string[] = [];
		void Promise.resolve().then(() => order.push('microtask'));
		void expectPromise(instrumentedOuter).then(() => order.push('json'));
		await Promise.all([expectPromise(plainOuter), expectPromise(instrumentedOuter)]);
		expect(order[0]).toBe('microtask');
		Reflect.deleteProperty(globalThis, '__seenInner');
	});
});

describe('broad provenance-only cost', () => {
	test('compares none, provenance-only, and full tracing', () => {
		const none = realisticClient;
		const provenance = instrumentProvenanceSource(
			realisticClient,
			probePath('node_modules/cost-prov.js'),
		);
		const full = instrumentBrowserSource(realisticClient, probePath('cost-full.js'));
		expect(provenance.verificationFailed).toBeUndefined();
		expect(full.verificationFailed).toBeUndefined();
		const report = {
			sourceBytes: none.length,
			sourceGzip: gzipSync(Buffer.from(none)).byteLength,
			provenanceBytes: provenance.code.length,
			provenanceGzip: gzipSync(Buffer.from(provenance.code)).byteLength,
			fullBytes: full.code.length,
			fullGzip: gzipSync(Buffer.from(full.code)).byteLength,
			functionWraps: provenance.functionWraps,
			callWraps: provenance.callWraps,
			awaitWraps: provenance.awaitWraps,
			n: countToken(provenance.code, '__rasputinN('),
			p: countToken(provenance.code, '__rasputinP('),
			a: countToken(provenance.code, '__rasputinA('),
			fullEnter: countToken(full.code, '.enter('),
		};
		console.log(JSON.stringify(report));
		expect(provenance.code.length).toBeLessThan(full.code.length);
		expect(provenance.functionWraps).toBeGreaterThan(0);
		expect(countToken(provenance.code, '.enter(')).toBe(0);
	});

	test('measures build time, runtime, and helper counts', async () => {
		const iterations = 40;
		const time = (run: () => void) => {
			const started = Bun.nanoseconds();
			for (let index = 0; index < iterations; index += 1) run();
			return (Bun.nanoseconds() - started) / iterations;
		};
		const noneBuildNs = time(() => {
			void realisticClient.length;
		});
		const provenanceBuildNs = time(() => {
			instrumentProvenanceSource(realisticClient, probePath('build-prov.js'));
		});
		const fullBuildNs = time(() => {
			instrumentBrowserSource(realisticClient, probePath('build-full.js'));
		});
		startRuntime();
		const full = instrumentBrowserSource(
			`${realisticClient}\n${appClientPost}`,
			probePath('run-full.js'),
		);
		const provenance = instrumentProvenanceSource(
			realisticClient,
			probePath('node_modules/run-prov.js'),
		);
		const app = instrumentBrowserSource(appClientPost, probePath('run-app.js'));
		if (full.identities.length > 0) registerBrowserIdentities(full.identities);
		if (app.identities.length > 0) registerBrowserIdentities(app.identities);
		const fullSubmit = expectFunction(new Function(`${full.code}; return submit;`)());
		const provenanceSubmit = expectFunction(
			new Function(`${provenance.code}; ${app.code}; return submit;`)(),
		);
		const noneSubmit = expectFunction(
			new Function(`${realisticClient}; ${app.code}; return submit;`)(),
		);
		const run = async (fn: () => unknown) => {
			const started = performance.now();
			const before = process.memoryUsage();
			await withFetch(envelope, () => throwAfter(fn));
			const after = process.memoryUsage();
			return {
				ms: performance.now() - started,
				heapDelta: after.heapUsed - before.heapUsed,
				rss: after.rss,
			};
		};
		const fullRun = await run(() => fullSubmit());
		startRuntime();
		if (app.identities.length > 0) registerBrowserIdentities(app.identities);
		const provenanceRun = await run(() => provenanceSubmit());
		const helpers = { ...jsonProducerStats };
		startRuntime();
		if (app.identities.length > 0) registerBrowserIdentities(app.identities);
		const noneRun = await run(() => noneSubmit());
		const report = {
			noneBuildNs,
			provenanceBuildNs,
			fullBuildNs,
			fullRun,
			provenanceRun,
			noneRun,
			helpers,
		};
		console.log(JSON.stringify(report));
		expect(provenanceBuildNs).toBeGreaterThan(0);
		expect(helpers.handle + helpers.adopt + helpers.await + helpers.method).toBeGreaterThan(0);
	});
});
