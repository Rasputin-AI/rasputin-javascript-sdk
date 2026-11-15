import { describe, expect, test } from 'bun:test';
import {
	fingerprintInstrumentationManifestUpload,
	instrumentationManifestUploadFingerprintFields,
} from '../../src/derivation/fingerprint-instrumentation-manifest-upload';
import { hashInstrumentationManifest } from '../../src/derivation/hash-instrumentation-manifest';
import { functionMetricsTraceDeclaration } from '../../src/function-metrics/function-metrics-trace-declaration';
import type { InstrumentationManifestContent } from '../../src/instrumentation-manifest/instrumentation-manifest-types';

const functionEntry = (
	functionId: string,
	packageRelativePath: string,
): InstrumentationManifestContent['functions'][number] => ({
	functionId,
	source: { packageRelativePath, repositoryPath: 'ignored/repo.ts' },
	name: functionId,
	startLine: 1,
	startColumn: 1,
	endLine: 2,
	endColumn: 1,
	metricsDeclaration: functionMetricsTraceDeclaration({ runtimeId: functionId }),
});

const callSite = (id: string): InstrumentationManifestContent['callSites'][number] => ({
	id,
	callerFunctionId: 'fn_a',
	calleeName: 'run',
	calleeText: 'run',
	line: 3,
	column: 1,
	endLine: 3,
	endColumn: 5,
	resultBinding: null,
});

const manifest = (
	overrides: Partial<InstrumentationManifestContent> = {},
): InstrumentationManifestContent => ({
	schema_version: 3,
	sourceRoots: {
		default: 'apps/api',
		packages: { '@acme/web': 'apps/web', '@acme/api': 'apps/api' },
	},
	functions: [functionEntry('fn_b', 'src/b.ts'), functionEntry('fn_a', 'src/a.ts')],
	callSites: [callSite('cs_b'), callSite('cs_a')],
	...overrides,
});

describe('hashInstrumentationManifest', () => {
	test('excludes sourceRoots and keeps function array order', () => {
		const base = hashInstrumentationManifest(manifest());
		expect(
			hashInstrumentationManifest(manifest({ sourceRoots: { packages: { other: 'apps/other' } } })),
		).toBe(base);
		expect(
			hashInstrumentationManifest(
				manifest({
					functions: [functionEntry('fn_a', 'src/a.ts'), functionEntry('fn_b', 'src/b.ts')],
				}),
			),
		).not.toBe(base);
	});
});

describe('fingerprintInstrumentationManifestUpload', () => {
	test('covers every client-controlled manifest field except verification', () => {
		expect(instrumentationManifestUploadFingerprintFields).toEqual({
			schema_version: true,
			sourceRoots: true,
			functions: true,
			callSites: true,
		});
	});

	test('is stable across object key order and function/call-site array order', () => {
		const reversed: InstrumentationManifestContent = {
			callSites: [callSite('cs_a'), callSite('cs_b')],
			functions: [functionEntry('fn_a', 'src/a.ts'), functionEntry('fn_b', 'src/b.ts')],
			sourceRoots: {
				packages: { '@acme/api': 'apps/api', '@acme/web': 'apps/web' },
				default: 'apps/api',
			},
			schema_version: 3,
		};
		expect(fingerprintInstrumentationManifestUpload(reversed)).toBe(
			fingerprintInstrumentationManifestUpload(manifest()),
		);
	});

	test('changes when sourceRoots change and ignores repositoryPath and verification', () => {
		const base = fingerprintInstrumentationManifestUpload(manifest());
		expect(
			fingerprintInstrumentationManifestUpload(
				manifest({ sourceRoots: { packages: { '@acme/api': 'apps/server' } } }),
			),
		).not.toBe(base);
		expect(
			fingerprintInstrumentationManifestUpload(
				manifest({
					verification: { status: 'verified', verified: 2, unresolved: [] },
					functions: [
						{
							...functionEntry('fn_b', 'src/b.ts'),
							source: { packageRelativePath: 'src/b.ts', repositoryPath: 'other.ts' },
						},
						functionEntry('fn_a', 'src/a.ts'),
					],
				}),
			),
		).toBe(base);
	});

	test('pins the empty-manifest contract used by the API', () => {
		expect(
			fingerprintInstrumentationManifestUpload({
				schema_version: 3,
				sourceRoots: {
					default: 'apps/api',
					packages: { '@acme/web': 'apps/web', '@acme/api': 'apps/api' },
				},
				functions: [],
				callSites: [],
			}),
		).toBe('2837ea48caa262e543921d0efe88db81cd3cc53d971fa75ac350bc18b353cb3a');
	});
});
