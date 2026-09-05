import type { InstrumentationArgIdentifier, InstrumentationParamBinding } from '@rasputin-ai/core';
import type { EncodedFunctionPlan } from '../execution-recorder/function-plan';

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
	filePath: string;
	name: string;
	startLine: number;
	startColumn: number;
	endLine: number;
	endColumn: number;
	params: InstrumentationParamBinding[];
	paramNames: Set<string>;
};

export type InstrumentationManifestDelta = {
	functions: RawManifestFunction[];
	callSites: RawManifestCallSite[];
	destructures: RawManifestDestructure[];
};
