/**
 * Compiler-instrumented functions and the initialized SDK can live in separate bundles. This
 * versioned global registry joins them without generated code importing a physical SDK file. Source
 * tokens contain only package-relative identity, so Docker paths never leak into runtime events.
 */
import {
	type RuntimeFunctionDefinition,
	runtimeFunctionId,
	sourceLocatorFromFile,
} from '@rasputin-ai/core';
import type { RasputinExecution } from './execution-recorder-types';

export const AUTOMATIC_RUNTIME_SYMBOL = 'rasputin.execution.runtime.v2';

const AUTOMATIC_SOURCE_PREFIX = 'rasputin-source-v2:';
const runtimeSymbol = Symbol.for(AUTOMATIC_RUNTIME_SYMBOL);

type AutomaticFunctionSource = {
	filePath: string;
	name: string;
	line: number;
	column: number;
};

type EncodedAutomaticFunctionSource = Omit<RuntimeFunctionDefinition, 'functionId'>;

type AutomaticRuntime = {
	run: <T>(sourceToken: string, args: ArrayLike<unknown>, callback: () => T) => T;
};

type AutomaticRuntimeRegistry = AutomaticRuntime & {
	__rasputinRuntimeRegistry: true;
	runtimes: AutomaticRuntime[];
};

/** Resolve package ownership at transform time, never on the user's request hot path. */
export const encodeAutomaticFunctionSource = (source: AutomaticFunctionSource): string => {
	const locator = sourceLocatorFromFile(source.filePath);
	const value: EncodedAutomaticFunctionSource = {
		name: source.name,
		...(locator ? { source: { ...locator, line: source.line, column: source.column } } : {}),
	};
	return `${AUTOMATIC_SOURCE_PREFIX}${JSON.stringify(value)}`;
};

export const decodeAutomaticFunctionSource = (
	sourceToken: string,
): RuntimeFunctionDefinition | undefined => {
	if (!sourceToken.startsWith(AUTOMATIC_SOURCE_PREFIX)) return undefined;
	try {
		const parsed = JSON.parse(
			sourceToken.slice(AUTOMATIC_SOURCE_PREFIX.length),
		) as Partial<EncodedAutomaticFunctionSource>;
		if (typeof parsed.name !== 'string' || !parsed.name) return undefined;
		const definition = {
			name: parsed.name,
			...(parsed.source ? { source: parsed.source } : {}),
		};
		return { ...definition, functionId: runtimeFunctionId(definition) };
	} catch {
		return undefined;
	}
};

const getRegistry = (): AutomaticRuntimeRegistry => {
	const existing = Reflect.get(globalThis, runtimeSymbol) as
		| Partial<AutomaticRuntimeRegistry>
		| undefined;
	if (existing?.__rasputinRuntimeRegistry && Array.isArray(existing.runtimes)) {
		return existing as AutomaticRuntimeRegistry;
	}

	const runtimes: AutomaticRuntime[] = [];
	const registry: AutomaticRuntimeRegistry = {
		__rasputinRuntimeRegistry: true,
		runtimes,
		run: (sourceToken, args, callback) => {
			const runtime = runtimes.at(-1);
			return runtime ? runtime.run(sourceToken, args, callback) : callback();
		},
	};
	Reflect.set(globalThis, runtimeSymbol, registry);
	return registry;
};

/** Connect transformed application functions to this SDK instance. */
export const installAutomaticExecutionRuntime = (execution: RasputinExecution): (() => void) => {
	const registry = getRegistry();
	const definitions = new Map<string, RuntimeFunctionDefinition | undefined>();
	const runtime: AutomaticRuntime = {
		run: (sourceToken, args, callback) => {
			let definition = definitions.get(sourceToken);
			if (!definitions.has(sourceToken)) {
				definition = decodeAutomaticFunctionSource(sourceToken);
				definitions.set(sourceToken, definition);
			}
			return definition ? execution.runFunction(definition, args, callback) : callback();
		},
	};
	registry.runtimes.push(runtime);
	return () => {
		const index = registry.runtimes.lastIndexOf(runtime);
		if (index >= 0) registry.runtimes.splice(index, 1);
	};
};
