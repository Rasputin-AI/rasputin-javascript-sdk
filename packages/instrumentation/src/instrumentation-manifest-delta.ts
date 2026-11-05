/**
 * One transformed file's contribution to the release manifest: functions, call sites, and
 * destructures. The registry concatenates these deltas before upload.
 */
import type {
	FunctionMetricsDeclaration,
	InstrumentationArgIdentifier,
	InstrumentationParamBinding,
	InstrumentationSkipReason,
} from '@rasputin-ai/core';
import type { EncodedFunctionPlan } from '@rasputin-ai/recorder';

export type { InstrumentationSkipReason };

export type RawManifestCallSite = {
	callerFunctionId: string;
	calleeName: string;
	calleeText: string;
	filePath: string;
	line: number;
	column: number;
	endLine: number;
	endColumn: number;
	resultBinding: string | null;
	argIdentifiers: InstrumentationArgIdentifier[];
};

export type RawManifestDestructure = {
	callerFunctionId: string;
	sourceParam: string;
	filePath: string;
	line: number;
	column: number;
	binding: InstrumentationParamBinding;
};

export type RawManifestFunction = {
	plan: EncodedFunctionPlan;
	functionId: string;
	metricsDeclaration?: FunctionMetricsDeclaration;
	filePath: string;
	name: string;
	startLine: number;
	startColumn: number;
	endLine: number;
	endColumn: number;
	params: InstrumentationParamBinding[];
	paramNames: Set<string>;
	instrumented: boolean;
	skipReason?: InstrumentationSkipReason;
	asyncFunction?: boolean;
};

export type InstrumentationManifestDelta = {
	functions: RawManifestFunction[];
	callSites: RawManifestCallSite[];
	destructures: RawManifestDestructure[];
	alreadyInstrumented?: boolean;
};
