import { describe, expect, test } from 'bun:test';
import { classifyFunctions, wrapExpressionSites } from '@rasputin-ai/instrumentation';

describe('already-evaluated expression wrapping', () => {
	test('wraps assigned property reads, optional chains, and object-literal reads', () => {
		const source = `
export const submitAccessRequest = async (input) => {
  const { data, error } = await api.post({
    email: input.email,
    message: input.message || undefined,
  });
  if (error) {
    return { success: false, errorMessage: error.value.message ?? 'Failed' };
  }
  return { success: true, data: data.payload };
};
const failOnStaleProject = (heldProject) => {
  const selectedId = heldProject?.id ?? null;
  const settings = heldProject.settings;
  return settings.channel;
};
`;
		const wrapped = wrapExpressionSites(source, 'submit.ts');
		expect(wrapped.code).toContain('__rasputinO');
		expect(wrapped.sites.some((site) => site.sourceText === 'input.email')).toBe(true);
		expect(wrapped.sites.some((site) => site.sourceText === 'input.message')).toBe(true);
		expect(wrapped.sites.some((site) => site.sourceText === 'error.value.message')).toBe(true);
		expect(wrapped.sites.some((site) => site.sourceText === 'data.payload')).toBe(true);
		expect(wrapped.sites.some((site) => site.sourceText === 'heldProject?.id')).toBe(true);
		expect(wrapped.sites.some((site) => site.sourceText === 'heldProject.settings')).toBe(true);
		expect(wrapped.sites.some((site) => site.sourceText === 'settings.channel')).toBe(true);
		expect(wrapped.code).toContain('input.email');
		expect(wrapped.code.match(/input\.email/g)?.length).toBe(1);
	});

	test('wraps reactive-sparse arrow-body reads without wrapping ordinary arrows', () => {
		const source = `const total = () => cart.total + discount.amount;\n`;
		const ordinary = wrapExpressionSites(source, 'derived.ts');
		expect(ordinary.sites).toEqual([]);
		const classifications = classifyFunctions(
			`import * as $ from 'svelte/internal/client';\nconst total = $.derived(() => cart.total + discount.amount);\n`,
			'Cart.svelte',
		);
		const wrapped = wrapExpressionSites(
			`import * as $ from 'svelte/internal/client';\nconst total = $.derived(() => cart.total + discount.amount);\n`,
			'Cart.svelte',
			{ classifications },
		);
		expect(wrapped.sites.some((site) => site.sourceText === 'cart.total')).toBe(true);
		expect(wrapped.sites.some((site) => site.sourceText === 'discount.amount')).toBe(true);
	});

	test('does not wrap assignment-pattern targets or computed keys', () => {
		const source = `
function assign(obj, out, list, computed) {
  ({ x: out.b } = obj);
  for ({ x: out.b } of list) {}
  ({ [computed()]: out.b } = obj);
  const { email } = obj;
  const nested = { x: { y: out.c } };
  ({ x: { y: out.c } } = obj);
  return { email: input.email, password: input.password };
}
`;
		const wrapped = wrapExpressionSites(source, 'assign.ts');
		expect(wrapped.code).toContain('({ x: out.b } = obj)');
		expect(wrapped.code).toContain('for ({ x: out.b } of list)');
		expect(wrapped.code).toContain('({ [computed()]: out.b } = obj)');
		expect(wrapped.code).toContain('({ x: { y: out.c } } = obj)');
		expect(wrapped.sites.some((site) => site.sourceText === 'input.email')).toBe(true);
		expect(wrapped.sites.some((site) => site.sourceText === 'input.password')).toBe(false);
		expect(wrapped.code).toContain('input.password');
		expect(wrapped.code).toContain('__rasputinO');
	});

	test('does not wrap DOM values or query-bearing URL surfaces', () => {
		const source = `
function read(input, location, document, user) {
  const typed = input.value;
  const text = input.textContent;
  const inner = input.innerText;
  const html = input.innerHTML;
  const href = location.href;
  const search = location.search;
  const url = document.URL;
  const email = user.email;
  return email;
}
`;
		const wrapped = wrapExpressionSites(source, 'surfaces.ts');
		expect(wrapped.sites.some((site) => site.sourceText === 'user.email')).toBe(true);
		expect(wrapped.sites.some((site) => site.sourceText === 'input.value')).toBe(false);
		expect(wrapped.sites.some((site) => site.sourceText === 'input.textContent')).toBe(false);
		expect(wrapped.sites.some((site) => site.sourceText === 'input.innerText')).toBe(false);
		expect(wrapped.sites.some((site) => site.sourceText === 'input.innerHTML')).toBe(false);
		expect(wrapped.sites.some((site) => site.sourceText === 'location.href')).toBe(false);
		expect(wrapped.sites.some((site) => site.sourceText === 'location.search')).toBe(false);
		expect(wrapped.sites.some((site) => site.sourceText === 'document.URL')).toBe(false);
		expect(wrapped.code).toContain('input.value');
		expect(wrapped.code).toContain('location.href');
		expect(wrapped.code.match(/input\.value/g)?.length).toBe(1);
		expect(wrapped.code.match(/location\.href/g)?.length).toBe(1);
	});

	test('does not wrap method receivers, assignments, or increments', () => {
		const source = `
function work(obj) {
  obj.n = 1;
  obj.n++;
  ++obj.n;
  return obj.method();
}
`;
		const wrapped = wrapExpressionSites(source, 'unsafe.ts');
		expect(wrapped.sites).toEqual([]);
		expect(wrapped.code).toBe(source);
	});

	test('skips structure/skip bodies, __ properties, and emits compact numeric ids', () => {
		const source = `
const isRecord = (value) => typeof value === 'object' && value !== null && !Array.isArray(value);
const presentReplayValue = (value) => {
  const typeName = value.__rasputin_type;
  const status = value.status;
  return { typeName, status };
};
`;
		const classifications = classifyFunctions(source, 'present.ts');
		const wrapped = wrapExpressionSites(source, 'present.ts', {
			classifications,
			emitIds: { value: 7 },
		});
		expect(wrapped.sites.some((site) => site.sourceText === 'value.status')).toBe(true);
		expect(wrapped.sites.some((site) => site.sourceText.includes('__rasputin_type'))).toBe(false);
		expect(wrapped.sites.some((site) => site.sourceText.includes('isRecord'))).toBe(false);
		expect(wrapped.code).toContain('__rasputinO(7,');
		expect(wrapped.sites[0]?.emitId).toBe(7);
	});
});
