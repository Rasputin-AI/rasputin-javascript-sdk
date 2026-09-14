/**
 * Provenance-only browser transform for dependency code.
 *
 * Keeps trusted JSON promise/value identity across async helpers. Does not
 * emit recorder enter/exit, observe, literals, or identities.
 */
import { basename } from 'node:path';
import { applyEdits } from './edits';
import { type ExactTransformMap, exactTransformMap } from './exact-transform-map';
import { collectJsonProducerEdits } from './json-producer-sites';
import { parseSource } from './parse-source';
import { collectProvenanceFunctionEdits } from './provenance-function-edits';
import { sourceIsRasputinInstrumented } from './transform-source';
import { browserInstrumentationIsSafe } from './verify-browser-source';

export type ProvenanceSource = {
	code: string;
	map?: ExactTransformMap;
	awaitWraps: number;
	callWraps: number;
	functionWraps: number;
	provenanceSkippedComplexCall: number;
	verificationFailed?: boolean;
};

export const instrumentProvenanceSource = (source: string, filePath: string): ProvenanceSource => {
	if (source.includes('@rasputin-ignore-file') || sourceIsRasputinInstrumented(source)) {
		return {
			code: source,
			awaitWraps: 0,
			callWraps: 0,
			functionWraps: 0,
			provenanceSkippedComplexCall: 0,
		};
	}
	const sourceFile = parseSource(source, filePath);
	const json = collectJsonProducerEdits(source, filePath, sourceFile, { adoptCalls: true });
	const functions = collectProvenanceFunctionEdits(source, sourceFile);
	const edits = [...json.edits, ...functions.edits];
	if (edits.length === 0) {
		return {
			code: source,
			awaitWraps: 0,
			callWraps: 0,
			functionWraps: 0,
			provenanceSkippedComplexCall: json.provenanceSkippedComplexCall,
		};
	}
	const code = applyEdits(source, edits);
	if (!browserInstrumentationIsSafe(filePath, source, code)) {
		return {
			code: source,
			awaitWraps: 0,
			callWraps: 0,
			functionWraps: 0,
			provenanceSkippedComplexCall: json.provenanceSkippedComplexCall,
			verificationFailed: true,
		};
	}
	return {
		code,
		map: exactTransformMap(source, code, basename(filePath), edits),
		awaitWraps: json.awaitWraps,
		callWraps: json.callWraps,
		functionWraps: functions.functionWraps,
		provenanceSkippedComplexCall: json.provenanceSkippedComplexCall,
	};
};
