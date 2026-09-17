import { describe, expect, test } from 'bun:test';
import { instrumentBrowserSource } from '../src/instrument-browser-source';
import { instrumentJsonProducers } from '../src/instrument-json-producers';
import { instrumentProvenanceSource } from '../src/instrument-provenance-source';
import { browserInstrumentationIsSafe } from '../src/verify-browser-source';

const file = 'producer.js';

describe('json producer sites', () => {
	test('does not rewrite generic .call or .apply', () => {
		const source = `
function gather() {
  return Array.prototype.concat.apply([], arguments);
}
function join() {
  return String.fromCharCode.apply(null, new Uint8Array([65, 66]));
}
function bound(fn) {
  return fn.call(this, 1);
}
`;
		const result = instrumentBrowserSource(source, file);
		expect(result.verificationFailed).toBeUndefined();
		expect(result.code).not.toContain('__rasputinM');
		expect(result.code).toContain('.apply(');
		expect(result.code).toContain('.call(');
		expect(browserInstrumentationIsSafe(file, source, result.code)).toBe(true);
	});

	test('looks up JSON.parse before evaluating arguments', () => {
		const source = `const data = JSON.parse(text);`;
		const result = instrumentJsonProducers(source, file);
		expect(result.verificationFailed).toBeUndefined();
		expect(result.code).toContain('__rasputinJ.parse');
		expect(result.code).toMatch(/\(\(__rasputinJ\)=>/);
		expect(result.code).not.toMatch(/__rasputinM\([^)]*"parse"/);
		expect(browserInstrumentationIsSafe(file, source, result.code)).toBe(true);
	});

	test('looks up .json() before evaluating arguments', () => {
		const source = `const data = response.json();`;
		const result = instrumentJsonProducers(source, file);
		expect(result.verificationFailed).toBeUndefined();
		expect(result.code).toContain('__rasputinJ.json');
		expect(browserInstrumentationIsSafe(file, source, result.code)).toBe(true);
	});

	test('does not wrap optional-chain producers', () => {
		const source = `const data = response?.json();`;
		const result = instrumentJsonProducers(source, file);
		expect(result.code).toBe(source);
	});

	test('unrelated helpers avoid adopt machinery', () => {
		const source = `
function add(a, b) { return a + b; }
function formatLabel(value) { return String(value ?? ''); }
function decode(text) { return JSON.parse(text); }
`;
		const provenance = instrumentProvenanceSource(source, 'node_modules/helpers.js');
		expect(provenance.verificationFailed).toBeUndefined();
		expect(provenance.code).toContain('__rasputinN');
		expect(provenance.code).toContain('decode');
		expect(provenance.code).not.toMatch(/__rasputinN\(add\)/);
		expect(provenance.code).not.toMatch(/__rasputinN\(formatLabel\)/);
		const app = instrumentBrowserSource(
			`
function add(a, b) { return a + b; }
function run(text) {
  add(1, 2);
  const label = String(text);
  return decode(text);
}
function decode(text) { return JSON.parse(text); }
`,
			'app.js',
		);
		expect(app.verificationFailed).toBeUndefined();
		expect(app.code).not.toContain('__rasputinP(add');
		expect(app.code).not.toContain('__rasputinP(String');
		expect(app.code).toContain('__rasputinP');
		expect(app.code).toContain('decode');
		expect(app.code).not.toMatch(/__rasputinP\([^)]*,\s*decode\)/);
	});

	test('adopt looks up a method callee once', () => {
		const source = `
let reads = 0;
const client = {
  get post() {
    reads += 1;
    if (reads > 1) throw new Error('second-get');
    return (url) => url;
  }
};
function run() {
  return client.post('/x');
}
`;
		const result = instrumentBrowserSource(source, 'adopt-once.js');
		expect(result.verificationFailed).toBeUndefined();
		expect(result.code).not.toMatch(/__rasputinP\([^)]*client\.post\)/);
		expect(browserInstrumentationIsSafe('adopt-once.js', source, result.code)).toBe(true);
		const run = new Function(`${result.code}; return { run, reads: () => reads };`)() as {
			run: () => string;
			reads: () => number;
		};
		expect(run.run()).toBe('/x');
		expect(run.reads()).toBe(1);
	});

	test('await adopt keeps inner literal edits', () => {
		const source = `
async function createRecipient(input) {
  return await send('/recipients', { method: 'POST', body: input });
}
`;
		const result = instrumentBrowserSource(source, 'await-adopt-literal.js');
		expect(result.verificationFailed).toBeUndefined();
		expect(result.code).toContain('__rasputinK');
		expect(result.code).toContain('__rasputinP');
		expect(result.code).toContain("method: 'POST'");
		expect(browserInstrumentationIsSafe('await-adopt-literal.js', source, result.code)).toBe(true);
	});

	test('skips provenance adopt on complex callees', () => {
		const source = `
function chained() { return foo.bar.baz('/x'); }
function grouped() { return (getClient()).post('/x'); }
function called() { return getClient().post('/x'); }
function parenthesized() { return (client.post)('/x'); }
`;
		const result = instrumentBrowserSource(source, 'complex-adopt.js');
		expect(result.verificationFailed).toBeUndefined();
		expect(result.code).toContain('foo.bar.baz(');
		expect(result.code).toContain('(getClient()).post(');
		expect(result.code).toContain('getClient().post(');
		expect(result.code).toContain('(client.post)(');
		expect(result.code).not.toContain('__rasputinP');
		expect(browserInstrumentationIsSafe('complex-adopt.js', source, result.code)).toBe(true);
	});

	test('await of a complex callee is not adopted', () => {
		const source = `
async function run() {
  return await getClient().post('/x');
}
`;
		const result = instrumentBrowserSource(source, 'await-complex-adopt.js');
		expect(result.verificationFailed).toBeUndefined();
		expect(result.code).toContain('getClient().post(');
		expect(result.code).not.toContain('__rasputinP');
		expect(browserInstrumentationIsSafe('await-complex-adopt.js', source, result.code)).toBe(true);
	});

	test('adopt keeps inner literal and observe edits', () => {
		const source = `
function createRecipient(input) {
  return send('/recipients', { method: 'POST', body: input });
}
`;
		const result = instrumentBrowserSource(source, 'adopt-literal.js');
		expect(result.verificationFailed).toBeUndefined();
		expect(result.code).toContain('__rasputinK');
		expect(result.code).toContain('__rasputinP');
		expect(result.code).toContain("method: 'POST'");
		expect(browserInstrumentationIsSafe('adopt-literal.js', source, result.code)).toBe(true);
	});
});
