/**
 * Producer-only JSON recognition. Applies awaited-call and JSON.parse
 * rewrites without function tracing, observe, or literal tagging.
 */
import { applyEdits } from './edits';
import { collectJsonProducerEdits } from './json-producer-sites';
import { parseSource } from './parse-source';
import { sourceIsRasputinInstrumented } from './transform-source';
import { browserInstrumentationIsSafe } from './verify-browser-source';

export type JsonProducerSource = {
	code: string;
	awaitWraps: number;
	callWraps: number;
	provenanceSkippedComplexCall: number;
	verificationFailed?: boolean;
};

export const instrumentJsonProducers = (source: string, filePath: string): JsonProducerSource => {
	if (source.includes('@rasputin-ignore-file') || sourceIsRasputinInstrumented(source)) {
		return { code: source, awaitWraps: 0, callWraps: 0, provenanceSkippedComplexCall: 0 };
	}
	const sourceFile = parseSource(source, filePath);
	const collected = collectJsonProducerEdits(source, filePath, sourceFile);
	if (collected.edits.length === 0) {
		return {
			code: source,
			awaitWraps: 0,
			callWraps: 0,
			provenanceSkippedComplexCall: collected.provenanceSkippedComplexCall,
		};
	}
	const code = applyEdits(source, collected.edits);
	if (!browserInstrumentationIsSafe(filePath, source, code)) {
		return {
			code: source,
			awaitWraps: 0,
			callWraps: 0,
			provenanceSkippedComplexCall: collected.provenanceSkippedComplexCall,
			verificationFailed: true,
		};
	}
	return {
		code,
		awaitWraps: collected.awaitWraps,
		callWraps: collected.callWraps,
		provenanceSkippedComplexCall: collected.provenanceSkippedComplexCall,
	};
};
