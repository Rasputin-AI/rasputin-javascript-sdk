import { existsSync } from 'node:fs';
import { join } from 'node:path';

export type SdkModuleId =
	| 'safeSerialize'
	| 'transformSource'
	| 'executionRecorder'
	| 'automaticRuntime'
	| 'manifestRegistry'
	| 'hashManifest'
	| 'transport';

export const SDK_MODULE_PATHS: Record<SdkModuleId, string> = {
	safeSerialize: 'node/src/execution-recorder/safe-serialize.ts',
	transformSource: 'instrumentation/src/transform-source.ts',
	executionRecorder: 'node/src/execution-recorder/execution-recorder.ts',
	automaticRuntime: 'node/src/execution-recorder/automatic-runtime.ts',
	manifestRegistry: 'node/src/auto-instrumentation/instrumentation-manifest-registry.ts',
	hashManifest: 'core/src/derivation/hash-instrumentation-manifest.ts',
	transport: 'core/src/transport/create-transport.ts',
};

export const resolveSdkModulePath = (root: string, relative: string): string | undefined => {
	const packaged = relative
		.replace(/^node\//, 'packages/node/')
		.replace(/^core\//, 'packages/core/')
		.replace(/^instrumentation\//, 'packages/instrumentation/');
	if (existsSync(join(root, packaged))) return packaged;
	if (existsSync(join(root, relative))) return relative;
	return undefined;
};

export type SdkModules = Record<SdkModuleId, Record<string, unknown> | null>;

export type AnyFunction = (...args: unknown[]) => unknown;

export class CaseUnavailable extends Error {}

// Arms are different SDK versions loaded at runtime; the only safe view of them is duck typing.
export const exported = (modules: SdkModules, moduleId: SdkModuleId, name: string): AnyFunction => {
	const module = modules[moduleId];
	if (!module) throw new CaseUnavailable(`${SDK_MODULE_PATHS[moduleId]} is not present`);
	const value = module[name];
	if (typeof value !== 'function') {
		throw new CaseUnavailable(`${SDK_MODULE_PATHS[moduleId]} does not export ${name}`);
	}
	return value as AnyFunction;
};

export const property = (value: unknown, name: string): unknown => {
	if (typeof value !== 'object' || value === null) {
		throw new CaseUnavailable(`expected an object with ${name}`);
	}
	return Reflect.get(value, name);
};

export const method = (value: unknown, name: string): AnyFunction => {
	const candidate = property(value, name);
	if (typeof candidate !== 'function') throw new CaseUnavailable(`expected method ${name}`);
	return (candidate as AnyFunction).bind(value);
};
