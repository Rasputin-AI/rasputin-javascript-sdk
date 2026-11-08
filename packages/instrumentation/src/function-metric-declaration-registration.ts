import type { FunctionMetricsDeclaration } from '@rasputin-ai/core';

const SOURCEMAP_COMMENT =
	/(?:\/\/[#@][ \t]*sourceMappingURL=([^\s'"]+)|\/\*[#@][ \t]*sourceMappingURL=([^\s*'"]+)[ \t]*\*\/)\s*$/;

/** Must match the sink installed by Node `installFunctionMetricDeclarationSink`. */
export const FUNCTION_METRIC_DECLARATION_REGISTER = '__rasputinRegisterFunctionMetricDeclarations';
export const FUNCTION_METRIC_DECLARATION_PENDING = '__rasputinPendingFunctionMetricDeclarations';

/**
 * Build-time transforms run in a different process than the SDK. The snippet
 * buffers declarations until RasputinInit installs the live register function.
 */
export const withFunctionMetricDeclarationRegistration = (
	code: string,
	declarations: readonly FunctionMetricsDeclaration[] | undefined,
): string => {
	const parts: string[] = [];
	if (declarations && declarations.length > 0) {
		parts.push(
			`((d)=>{const g=globalThis;const r=g.${FUNCTION_METRIC_DECLARATION_REGISTER};if(typeof r==="function")r(d);else (g.${FUNCTION_METRIC_DECLARATION_PENDING}??=[]).push(...d);})(${JSON.stringify(declarations)})`,
		);
	}

	if (parts.length === 0) return code;

	const suffix = `;${parts.join(';')};\n`;
	const match = SOURCEMAP_COMMENT.exec(code);
	if (!match) return `${code}${suffix}`;
	return `${code.slice(0, match.index)}${suffix}${code.slice(match.index)}`;
};
