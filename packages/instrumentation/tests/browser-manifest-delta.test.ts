import { describe, expect, test } from 'bun:test';
import { instrumentBrowserSource } from '../src/instrument-browser-source';
import { transformSource } from '../src/transform-source';

const dummySource = `
export const hasCreateRecipientErrors = (errors) => Object.values(errors).some(Boolean);

export const validateCreateRecipient = (name, type, walletAddress, country) => {
	return { errors: { name: name ? null : 'required' } };
};

export const defaultCreateRecipientPayload = (name, type, walletAddress, country) => ({
	name,
	type,
	wallet_address: walletAddress,
	country,
});

export const createNewRecipient = async (input) => ({ success: true, recipient: input });

export const submitCreateRecipientForm = async (
	name,
	type,
	walletAddress,
	country,
	onCreated,
) => {
	const { errors } = validateCreateRecipient(name, type, walletAddress, country);
	if (hasCreateRecipientErrors(errors) || !type) {
		return { fieldErrors: errors, success: false };
	}
	const response = await createNewRecipient(
		defaultCreateRecipientPayload(name, type, walletAddress, country),
	);
	throw new Error('Critical: Function blocked');
	return response;
};
`;

describe('browser manifest delta', () => {
	test('records params, ranges, call sites, and Node-equivalent resultBinding', () => {
		const instrumented = instrumentBrowserSource(
			dummySource,
			'src/submit-create-recipient-form.ts',
		);
		expect(instrumented.delta).toBeDefined();
		const functions = Object.fromEntries(
			(instrumented.delta?.functions ?? []).map((fn) => [fn.name, fn]),
		);
		expect(functions.submitCreateRecipientForm?.params).toEqual([
			{ kind: 'identifier', name: 'name' },
			{ kind: 'identifier', name: 'type' },
			{ kind: 'identifier', name: 'walletAddress' },
			{ kind: 'identifier', name: 'country' },
			{ kind: 'identifier', name: 'onCreated' },
		]);
		expect(functions.submitCreateRecipientForm?.endLine).toBeGreaterThan(
			functions.submitCreateRecipientForm?.startLine ?? 0,
		);
		expect(functions.validateCreateRecipient?.params).toEqual([
			{ kind: 'identifier', name: 'name' },
			{ kind: 'identifier', name: 'type' },
			{ kind: 'identifier', name: 'walletAddress' },
			{ kind: 'identifier', name: 'country' },
		]);

		const sites = instrumented.delta?.callSites ?? [];
		const validate = sites.find((site) => site.calleeName === 'validateCreateRecipient');
		expect(validate).toMatchObject({
			callerFunctionId: functions.submitCreateRecipientForm?.functionId,
			resultBinding: null,
			argIdentifiers: [
				{ index: 0, kind: 'identifier', name: 'name' },
				{ index: 1, kind: 'identifier', name: 'type' },
				{ index: 2, kind: 'identifier', name: 'walletAddress' },
				{ index: 3, kind: 'identifier', name: 'country' },
			],
		});
		const create = sites.find((site) => site.calleeName === 'createNewRecipient');
		expect(create).toMatchObject({
			callerFunctionId: functions.submitCreateRecipientForm?.functionId,
			resultBinding: 'response',
		});
		expect(sites.some((site) => site.calleeName === 'defaultCreateRecipientPayload')).toBe(true);
		expect(sites.some((site) => site.calleeName === 'hasCreateRecipientErrors')).toBe(true);
	});

	test('records supported param destructures and rest/default params', () => {
		const source = `
export const withDefaults = (name = 'anon', ...rest) => rest.length + name.length;
export const withDestructure = ({ session }, extra) => {
	const { id } = session;
	return extra(id);
};
`;
		const instrumented = instrumentBrowserSource(source, 'src/params.ts');
		const functions = Object.fromEntries(
			(instrumented.delta?.functions ?? []).map((fn) => [fn.name, fn]),
		);
		expect(functions.withDefaults?.params).toEqual([
			{ kind: 'identifier', name: 'name' },
			{ kind: 'rest', binding: { kind: 'identifier', name: 'rest' } },
		]);
		expect(functions.withDestructure?.params).toEqual([
			{
				kind: 'object',
				properties: [{ key: 'session', binding: { kind: 'identifier', name: 'session' } }],
			},
			{ kind: 'identifier', name: 'extra' },
		]);
		expect(instrumented.delta?.destructures).toEqual([
			expect.objectContaining({
				callerFunctionId: functions.withDestructure?.functionId,
				sourceParam: 'session',
				binding: {
					kind: 'object',
					properties: [{ key: 'id', binding: { kind: 'identifier', name: 'id' } }],
				},
			}),
		]);
	});

	test('matches Node compiler semantics for params, call sites, and resultBinding', () => {
		const browser = instrumentBrowserSource(dummySource, 'src/submit-create-recipient-form.ts');
		const node = transformSource(dummySource, {
			filePath: 'src/submit-create-recipient-form.ts',
		});
		const byName = (delta: { functions: Array<{ name: string; params: unknown }> }) =>
			Object.fromEntries(delta.functions.map((fn) => [fn.name, fn.params]));
		expect(byName(browser.delta ?? { functions: [] })).toEqual(
			byName(node?.delta ?? { functions: [] }),
		);
		const siteKey = (site: {
			calleeName: string;
			resultBinding: string | null;
			argIdentifiers: unknown;
		}) => `${site.calleeName}:${site.resultBinding}:${JSON.stringify(site.argIdentifiers)}`;
		expect((browser.delta?.callSites ?? []).map(siteKey).sort()).toEqual(
			(node?.delta.callSites ?? []).map(siteKey).sort(),
		);
	});

	test('does not put call-site metadata into generated JavaScript', () => {
		const instrumented = instrumentBrowserSource(
			dummySource,
			'src/submit-create-recipient-form.ts',
			{
				value: 1,
			},
			{ value: 1 },
			0,
			{ includePlans: false },
		);
		expect(instrumented.code).not.toContain('resultBinding');
		expect(instrumented.code).not.toContain('argIdentifiers');
		expect(instrumented.delta?.callSites.some((site) => site.resultBinding === 'response')).toBe(
			true,
		);
	});
});
