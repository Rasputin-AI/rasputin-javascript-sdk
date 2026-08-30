/**
 * Transformed modules and RasputinInit can load through different bundled package instances. This
 * global registry collects static source facts without assuming the deployed filesystem mirrors Git.
 */
import { createHash } from 'node:crypto';
import { resolve } from 'node:path';
import {
	INSTRUMENTATION_MANIFEST_SCHEMA_VERSION,
	type InstrumentationManifestCallSite,
	type InstrumentationManifestContent,
	type InstrumentationManifestDestructure,
	type InstrumentationManifestFunction,
	type SourcePosition,
	sourceLocatorFromFile,
} from '@rasputin-ai/core';
import { decodeAutomaticFunctionSource } from '../execution-recorder/automatic-runtime';
import type { InstrumentationManifestDelta } from './collect-instrumentation-delta';

export const INSTRUMENTATION_MANIFEST_SYMBOL = 'rasputin.instrumentation.manifest.v2';

const registrySymbol = Symbol.for(INSTRUMENTATION_MANIFEST_SYMBOL);

type InstrumentationManifestRegistry = {
	__rasputinManifestRegistry: true;
	files: Map<string, InstrumentationManifestDelta>;
	generation: number;
	uploadedGeneration: number;
	onDirty?: () => void;
};

type SnapshotOptions = {
	sourceRoot?: string;
	sourceRoots?: Record<string, string>;
};

const getRegistry = (): InstrumentationManifestRegistry => {
	const existing = Reflect.get(globalThis, registrySymbol) as
		| Partial<InstrumentationManifestRegistry>
		| undefined;
	if (
		existing?.__rasputinManifestRegistry &&
		existing.files instanceof Map &&
		typeof existing.generation === 'number' &&
		typeof existing.uploadedGeneration === 'number'
	) {
		return existing as InstrumentationManifestRegistry;
	}

	const registry: InstrumentationManifestRegistry = {
		__rasputinManifestRegistry: true,
		files: new Map(),
		generation: 0,
		uploadedGeneration: 0,
	};
	Reflect.set(globalThis, registrySymbol, registry);
	return registry;
};

const sourceAt = (filePath: string, line: number, column: number): SourcePosition | undefined => {
	const source = sourceLocatorFromFile(filePath);
	return source ? { ...source, line, column } : undefined;
};

const stableId = (kind: string, ...parts: Array<string | number>): string =>
	`${kind}_${createHash('sha256').update(parts.join('\0')).digest('base64url').slice(0, 24)}`;

export const recordInstrumentationManifestDelta = (
	filePath: string,
	delta: InstrumentationManifestDelta,
): void => {
	const registry = getRegistry();
	registry.files.set(resolve(filePath), delta);
	registry.generation += 1;
	registry.onDirty?.();
};

export const isInstrumentationManifestDirty = (): boolean => {
	const registry = getRegistry();
	return registry.generation !== registry.uploadedGeneration && registry.files.size > 0;
};

export const instrumentationManifestGeneration = (): number => getRegistry().generation;

export const instrumentationManifestModuleCount = (): number => getRegistry().files.size;

export const snapshotInstrumentationManifest = (
	options: SnapshotOptions = {},
): InstrumentationManifestContent | undefined => {
	const functions: InstrumentationManifestFunction[] = [];
	const callSites: InstrumentationManifestCallSite[] = [];
	const destructures: InstrumentationManifestDestructure[] = [];

	for (const delta of getRegistry().files.values()) {
		for (const fn of delta.functions) {
			const definition = decodeAutomaticFunctionSource(fn.sourceToken);
			if (!definition?.source) continue;
			functions.push({
				functionId: definition.functionId,
				source: definition.source,
				name: fn.name,
				startLine: fn.startLine,
				startColumn: fn.startColumn,
				endLine: fn.endLine,
				endColumn: fn.endColumn,
				params: fn.params,
			});
		}

		for (const site of delta.callSites) {
			const caller = decodeAutomaticFunctionSource(site.callerSourceToken);
			const source = sourceAt(site.filePath, site.line, site.column);
			if (!caller || !source) continue;
			callSites.push({
				id: stableId(
					'cs',
					caller.functionId,
					source.packageName ?? '',
					source.packageRelativePath,
					site.line,
					site.column,
				),
				callerFunctionId: caller.functionId,
				calleeName: site.calleeName,
				calleeText: site.calleeText,
				source,
				line: site.line,
				column: site.column,
				endLine: site.endLine,
				endColumn: site.endColumn,
				resultBinding: site.resultBinding,
				argIdentifiers: site.argIdentifiers,
			});
		}

		for (const destructure of delta.destructures) {
			const caller = decodeAutomaticFunctionSource(destructure.callerSourceToken);
			const source = sourceAt(destructure.filePath, destructure.line, destructure.column);
			if (!caller || !source) continue;
			destructures.push({
				callerFunctionId: caller.functionId,
				sourceParam: destructure.sourceParam,
				source,
				line: destructure.line,
				column: destructure.column,
				binding: destructure.binding,
			});
		}
	}

	if (functions.length === 0 && callSites.length === 0 && destructures.length === 0) {
		return undefined;
	}

	const packages = { ...(options.sourceRoots ?? {}) };
	return {
		schema_version: INSTRUMENTATION_MANIFEST_SCHEMA_VERSION,
		...(options.sourceRoot || Object.keys(packages).length > 0
			? {
					sourceRoots: {
						...(options.sourceRoot ? { default: options.sourceRoot } : {}),
						packages,
					},
				}
			: {}),
		functions,
		callSites,
		destructures,
	};
};

export const markInstrumentationManifestUploaded = (generation: number): void => {
	const registry = getRegistry();
	if (registry.generation === generation) registry.uploadedGeneration = generation;
};

export const setInstrumentationManifestOnDirty = (onDirty?: () => void): void => {
	getRegistry().onDirty = onDirty;
};

export const resetInstrumentationManifestRegistry = (): void => {
	Reflect.deleteProperty(globalThis, registrySymbol);
};
