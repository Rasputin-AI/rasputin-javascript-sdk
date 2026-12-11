/** Rewrites one module of the app before the bundler sees it. */
import {
	type RawManifestFunction,
	transformSource,
	withFunctionMetricDeclarationRegistration,
} from '@rasputin-ai/instrumentation';
import { isApplicationSource } from '../auto-instrumentation/source-classification';
import {
	createSourceMapLocationMapper,
	withInlineSourceMap,
} from '../auto-instrumentation/source-map-locations';

/** Where an instrumented function was written, which is not the module when that is build output. */
export type InstrumentedFunction = {
	functionId: string;
	filePath: string;
};

export type InstrumentedModule = {
	code: string;
	map?: object;
	functions: InstrumentedFunction[];
};

const SCRIPT_TYPES = new Set(['js', 'jsx', 'ts', 'tsx']);

/**
 * A script file can be imported as text or other data, which must reach the app unchanged. Bundlers
 * that do not say how they load a module only pass scripts.
 */
export const isLoadedAsScript = (moduleType: string | undefined): boolean =>
	moduleType === undefined || SCRIPT_TYPES.has(moduleType);

/** The file behind a module id, or `undefined` when the module is not part of the app. */
export const applicationFileOf = (id: string, excludedRoots: string[]): string | undefined => {
	// Bundlers mark modules they generated themselves with a leading null byte.
	if (id.startsWith('\0')) return undefined;

	const filePath = id.split('?')[0] ?? id;
	// Workspace packages are often consumed through their build output, so that counts as the app too.
	if (!isApplicationSource(filePath, { includeBuildOutput: true, excludedRoots })) {
		return undefined;
	}

	return filePath;
};

const wasInstrumented = (fn: RawManifestFunction): boolean => fn.instrumented !== false;

const rewriteModule = (code: string, filePath: string): InstrumentedModule | undefined => {
	const source = withInlineSourceMap(code, filePath);
	const transformed = transformSource(source, {
		filePath,
		mapLocation: createSourceMapLocationMapper(filePath, source),
		functionMetrics: true,
		mapEveryToken: true,
	});
	if (!transformed || transformed.code === source) return undefined;

	return {
		code: withFunctionMetricDeclarationRegistration(transformed.code, transformed.declarations),
		map: transformed.map,
		functions: transformed.delta.functions.filter(wasInstrumented),
	};
};

/** A module that cannot be instrumented is bundled as written, rather than failing the build. */
export const instrumentModule = (
	code: string,
	filePath: string,
): InstrumentedModule | undefined => {
	try {
		return rewriteModule(code, filePath);
	} catch (error) {
		console.warn(`[rasputin] could not instrument ${filePath}, so it was left as written`, error);

		return undefined;
	}
};
