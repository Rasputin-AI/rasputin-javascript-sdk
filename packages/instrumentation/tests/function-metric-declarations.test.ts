import { afterEach, describe, expect, test } from 'bun:test';
import { mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { fileURLToPath } from 'node:url';
import { resetSourceIdentityCache } from '@rasputin-ai/core';
import { transformSource } from '../src/transform-source';

const identityRoot = fileURLToPath(new URL('../fixtures/identity-app/', import.meta.url));
const identityFile = (relative: string) => join(identityRoot, relative);
const DEFAULT_PATH = identityFile('src/billing/create-payment.ts');

const declarationsFor = (source: string, filePath: string) => {
	const transformed = transformSource(source, {
		filePath,
		verifyTransform: false,
		functionMetrics: true,
	});
	return transformed?.declarations ?? [];
};

const byBinding = (source: string, binding = 'getPaymentDetails', filePath = DEFAULT_PATH) =>
	declarationsFor(source, filePath).find((declaration) => {
		if (declaration.descriptor.identity_kind !== 'stable') return false;
		return declaration.descriptor.binding_name === binding;
	});

const tempPackages: string[] = [];

const packageFile = (packageName: string, relative: string) => {
	const root = mkdtempSync(join(tmpdir(), 'rasputin-identity-'));
	tempPackages.push(root);
	writeFileSync(join(root, 'package.json'), JSON.stringify({ name: packageName, private: true }));
	return join(root, relative);
};

afterEach(() => {
	resetSourceIdentityCache();
	for (const directory of tempPackages.splice(0)) {
		rmSync(directory, { recursive: true, force: true });
	}
});

describe('function metric declarations', () => {
	test('keeps the recorder id and ignores line movement', () => {
		const source = 'export function getPaymentDetails() {\n  return 1;\n}\n';
		const shifted = '\n\nexport function getPaymentDetails() {\n  return 1;\n}\n';
		const first = transformSource(source, {
			filePath: DEFAULT_PATH,
			verifyTransform: false,
			functionMetrics: true,
		});
		const second = declarationsFor(shifted, DEFAULT_PATH);
		const declaration = first?.declarations?.[0];
		expect(declaration?.runtime_id).toBe(first?.delta.functions[0]?.functionId);
		expect(declaration?.logical_key).toBe(second[0]?.logical_key);
		expect(declaration?.source_range?.start_line).not.toBe(second[0]?.source_range?.start_line);
		expect(declaration?.implementation_fingerprint).toBe(second[0]?.implementation_fingerprint);
	});

	test('body edits change the fingerprint and not the key', () => {
		const original = byBinding('export function getPaymentDetails() { return 1; }\n');
		const edited = byBinding('export function getPaymentDetails() { return 1 + 2; }\n');
		const formatted = byBinding(
			'export function getPaymentDetails() {\n  // note\n  return 1;\n}\n',
		);
		expect(original?.logical_key).toBe(edited?.logical_key);
		expect(original?.implementation_fingerprint).not.toBe(edited?.implementation_fingerprint);
		expect(original?.implementation_fingerprint).toBe(formatted?.implementation_fingerprint);
	});

	test('renames, files, scopes, and member kinds stay distinct', () => {
		const method = byBinding('class PaymentService { getPaymentDetails() { return 1; } }\n');
		const renamed = byBinding(
			'class PaymentService { fetchPayment() { return 1; } }\n',
			'fetchPayment',
		);
		const otherFile = byBinding(
			'class PaymentService { getPaymentDetails() { return 1; } }\n',
			'getPaymentDetails',
			identityFile('src/billing/refund-payment.ts'),
		);
		const staticMethod = byBinding(
			'class PaymentService { static getPaymentDetails() { return 1; } }\n',
		);
		const getter = byBinding('class PaymentService { get id() { return 1; } }\n', 'id');
		const setter = byBinding('class PaymentService { set id(value) { } }\n', 'id');
		const arrow = byBinding('const getPaymentDetails = () => 1;\n');
		const keys = [
			method?.logical_key,
			renamed?.logical_key,
			otherFile?.logical_key,
			staticMethod?.logical_key,
			getter?.logical_key,
			setter?.logical_key,
			arrow?.logical_key,
		];
		expect(new Set(keys).size).toBe(keys.length);
		expect(method?.descriptor).toMatchObject({
			identity_kind: 'stable',
			source_basis: 'package',
			package_name: '@acme/api',
			path: 'src/billing/create-payment.ts',
			declaration_kind: 'method',
			is_static: false,
			scopes: [{ kind: 'class', name: 'PaymentService' }],
		});
		expect(staticMethod?.descriptor).toMatchObject({ is_static: true });
		expect(arrow?.descriptor).toMatchObject({ declaration_kind: 'arrow', scopes: [] });
	});

	test('absolute paths in different checkouts share a package identity', () => {
		const source = 'export function getPaymentDetails() { return 1; }\n';
		const left = declarationsFor(source, packageFile('@acme/api', 'src/billing/payment.ts'));
		resetSourceIdentityCache();
		const right = declarationsFor(source, packageFile('@acme/api', 'src/billing/payment.ts'));
		expect(left[0]?.descriptor).toMatchObject({
			identity_kind: 'stable',
			source_basis: 'package',
			package_name: '@acme/api',
			path: 'src/billing/payment.ts',
			binding_name: 'getPaymentDetails',
		});
		expect(left[0]?.logical_key).toBe(right[0]?.logical_key);
		expect(
			declarationsFor(source, packageFile('@acme/other', 'src/billing/payment.ts'))[0]?.logical_key,
		).not.toBe(left[0]?.logical_key);
	});

	test('ambiguous callbacks and duplicate names stay release scoped', () => {
		const callbacks = declarationsFor(
			'const run = () => items.map((item) => item);\nconst other = () => items.map((item) => item);\n',
			DEFAULT_PATH,
		);
		const anonymous = callbacks.filter(
			(declaration) => declaration.identity_kind === 'release_scoped',
		);
		expect(anonymous.length).toBeGreaterThanOrEqual(2);
		expect(anonymous.every((declaration) => declaration.implementation_fingerprint)).toBe(true);

		const duplicates = declarationsFor(
			'const getPaymentDetails = () => 1;\n{\n  const getPaymentDetails = () => 2;\n}\n',
			DEFAULT_PATH,
		);
		expect(duplicates.every((declaration) => declaration.identity_kind === 'release_scoped')).toBe(
			true,
		);
	});

	test('a source map does not invent an original identity', () => {
		const declarations = transformSource('export function getPaymentDetails() { return 1; }\n', {
			filePath: identityFile('dist/create-payment.js'),
			verifyTransform: false,
			mapLocation: () => ({
				filePath: 'src/billing/create-payment.ts',
				line: 4,
				column: 1,
			}),
			functionMetrics: true,
		})?.declarations;
		expect(declarations?.[0]).toMatchObject({
			identity_kind: 'release_scoped',
			implementation_fingerprint: null,
			descriptor: { identity_kind: 'release_scoped' },
		});
	});

	test('repeated transforms share both stable and release-scoped keys', () => {
		const source =
			'export function getPaymentDetails() { return 1; }\nconst one = items.map((item) => item);\nconst two = items.map((item) => item);\n';
		const first = declarationsFor(source, DEFAULT_PATH);
		const second = declarationsFor(source, DEFAULT_PATH);
		const stable = (rows: typeof first) => rows.find((row) => row.identity_kind === 'stable');
		const scoped = (rows: typeof first) =>
			rows.find((row) => row.identity_kind === 'release_scoped');
		expect(stable(first)?.logical_key).toBe(stable(second)?.logical_key);
		expect(scoped(first)?.logical_key).toBe(scoped(second)?.logical_key);
		expect(stable(first)?.implementation_fingerprint).toBe(
			stable(second)?.implementation_fingerprint,
		);
	});

	test('the checked-in declarations match a fresh transform', () => {
		const saved: unknown = JSON.parse(
			readFileSync(
				new URL('../fixtures/function-metric-declarations.json', import.meta.url),
				'utf8',
			),
		);
		if (!saved || typeof saved !== 'object' || !('source' in saved) || !('declarations' in saved)) {
			throw new Error('declaration fixture');
		}
		const source = saved.source;
		const declarations = saved.declarations;
		if (typeof source !== 'string' || !Array.isArray(declarations)) {
			throw new Error('declaration fixture');
		}
		expect(declarationsFor(source, DEFAULT_PATH)).toEqual(declarations);
	});
});
