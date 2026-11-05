import {
	type CompilerPolicy,
	createSourceMapLocationMapper,
	type ExactTransformMap,
	instrumentBrowserSource,
	sourceIsRasputinInstrumented,
	type TransformSourceOptions,
	transformSource,
	withFunctionMetricDeclarationRegistration,
} from '@rasputin-ai/instrumentation';
import { forgetModule, recordModule, type TargetState } from './target-state';

export type TransformResult = { code: string; map?: ExactTransformMap & { names: string[] } };

export const instrumentClientModule = (
	state: TargetState,
	code: string,
	filePath: string,
	incomingMap: unknown,
	includeRuntimeNames: boolean,
	policy?: CompilerPolicy,
): TransformResult | undefined => {
	if (sourceIsRasputinInstrumented(code)) return undefined;
	const instrumented = instrumentBrowserSource(
		code,
		filePath,
		state.emitIds,
		state.reactiveIds,
		state.nextModuleIndex++,
		{
			includePlans: includeRuntimeNames,
			mapLocation: createSourceMapLocationMapper(filePath, incomingMap),
			policy,
		},
	);
	if (instrumented.verificationFailed) {
		forgetModule(state, filePath);
		state.verificationFailed.add(filePath);
		return code === instrumented.code ? undefined : { code };
	}
	if (
		!instrumented.delta &&
		instrumented.sites.length === 0 &&
		instrumented.identities.length === 0
	) {
		return undefined;
	}
	recordModule(
		state,
		filePath,
		instrumented.classifications.map((item) => ({
			functionId: item.functionId,
			name: item.name,
			filePath: item.filePath,
			line: item.line,
			column: item.column,
			captureClass: item.captureClass,
			captureReason: item.captureReason,
		})),
		instrumented.identities.map((identity) => ({
			compactId: identity.compactId,
			functionId: identity.functionId,
			name: identity.name,
			filePath: identity.filePath,
			moduleIndex: identity.moduleIndex,
			planIndex: identity.planIndex,
		})),
		instrumented.delta,
		instrumented.sites,
	);
	let nextCode = instrumented.code;
	if (includeRuntimeNames && instrumented.identities.length > 0) {
		nextCode = `${nextCode}\n;globalThis.__rasputinRegisterIdentities?.(${JSON.stringify(
			instrumented.identities,
		)});`;
	}
	return instrumented.map
		? { code: nextCode, map: { ...instrumented.map, names: instrumented.map.names ?? [] } }
		: { code: nextCode };
};

export const instrumentServerModule = (
	state: TargetState,
	code: string,
	filePath: string,
	incomingMap: unknown,
	decideFunction?: TransformSourceOptions['decideFunction'],
): TransformResult | undefined => {
	if (sourceIsRasputinInstrumented(code)) return undefined;
	const transformed = transformSource(code, {
		filePath,
		mapLocation: createSourceMapLocationMapper(filePath, incomingMap),
		decideFunction,
		functionMetrics: true,
	});
	if (!transformed) return undefined;
	if (transformed.delta.alreadyInstrumented) return undefined;
	const functions = transformed.delta.functions
		.filter((fn) => fn.instrumented)
		.map((fn) => ({
			functionId: fn.functionId,
			name: fn.name,
			filePath: fn.filePath,
			line: fn.startLine,
			column: fn.startColumn,
		}));
	recordModule(
		state,
		filePath,
		functions,
		functions.map((fn, planIndex) => ({
			compactId: `${state.nextModuleIndex}.${planIndex}`,
			functionId: fn.functionId,
			name: fn.name,
			filePath: fn.filePath,
			moduleIndex: state.nextModuleIndex,
			planIndex,
		})),
		transformed.delta,
	);
	state.nextModuleIndex += 1;
	if (transformed.delta.functions.some((fn) => fn.skipReason === 'verification_failed')) {
		state.verificationFailed.add(filePath);
		forgetModule(state, filePath);
		return { code };
	}

	const nextCode = withFunctionMetricDeclarationRegistration(
		transformed.code,
		transformed.declarations,
	);

	return transformed.map
		? { code: nextCode, map: { ...transformed.map, names: transformed.map.names ?? [] } }
		: { code: nextCode };
};
