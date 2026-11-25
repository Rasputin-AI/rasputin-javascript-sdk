import {
	createSourceMapLocationMapper,
	type ExactTransformMap,
	sourceIsRasputinInstrumented,
	type TransformSourceOptions,
	transformSource,
	withFunctionMetricDeclarationRegistration,
} from '@rasputin-ai/instrumentation';
import { forgetModule, recordModule, type TargetState } from './target-state';

export type TransformResult = { code: string; map?: ExactTransformMap & { names: string[] } };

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
	recordModule(state, filePath, transformed.delta);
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
