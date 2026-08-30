/**
 * Static per-release facts about instrumented source. Runtime events only carry opaque function
 * IDs; this payload joins those IDs to source without coupling them to a container filesystem.
 */
import type { SourcePosition } from '../source-identity/source-identity';

export const INSTRUMENTATION_MANIFEST_SCHEMA_VERSION = 2;

export type InstrumentationParamBinding =
	| { kind: 'identifier'; name: string }
	| {
			kind: 'object';
			properties: Array<{ key: string; binding: InstrumentationParamBinding }>;
	  }
	| { kind: 'array'; elements: Array<InstrumentationParamBinding | { kind: 'omitted' }> }
	| { kind: 'rest'; binding: InstrumentationParamBinding }
	| { kind: 'omitted' };

export type InstrumentationArgIdentifier =
	| { index: number; kind: 'identifier'; name: string }
	| { index: number; kind: 'object'; properties: Array<{ key: string; name: string }> };

export type InstrumentationManifestFunction = {
	functionId: string;
	source: SourcePosition;
	name: string;
	startLine: number;
	startColumn: number;
	endLine: number;
	endColumn: number;
	params: InstrumentationParamBinding[];
};

export type InstrumentationManifestCallSite = {
	id: string;
	callerFunctionId: string;
	calleeName: string;
	calleeText: string;
	source: SourcePosition;
	line: number;
	column: number;
	endLine: number;
	endColumn: number;
	resultBinding: string | null;
	argIdentifiers: InstrumentationArgIdentifier[];
};

export type InstrumentationManifestDestructure = {
	callerFunctionId: string;
	sourceParam: string;
	source: SourcePosition;
	line: number;
	column: number;
	binding: InstrumentationParamBinding;
};

export type SourceVerificationIssue = {
	packageName?: string;
	packageRelativePath: string;
	reason: 'not_found' | 'ambiguous' | 'invalid_mapping' | 'github_unavailable';
	candidates?: string[];
};

type SourcePackageMapping = {
	packageName?: string;
	repositoryRoot: string;
};

export type SourceVerification = {
	status: 'verified' | 'partial' | 'ambiguous' | 'unavailable';
	verified: number;
	unresolved: SourceVerificationIssue[];
	packages?: SourcePackageMapping[];
};

export type InstrumentationManifestContent = {
	schema_version: typeof INSTRUMENTATION_MANIFEST_SCHEMA_VERSION;
	sourceRoots?: {
		default?: string;
		packages: Record<string, string>;
	};
	verification?: SourceVerification;
	functions: InstrumentationManifestFunction[];
	callSites: InstrumentationManifestCallSite[];
	destructures: InstrumentationManifestDestructure[];
};
