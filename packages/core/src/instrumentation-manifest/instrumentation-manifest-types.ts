/**
 * Static per-release facts about instrumented source. Runtime events only carry opaque function
 * IDs; this payload joins those IDs to source without coupling them to a container filesystem.
 * Keep in sync with `packages/~core/data-types/error-group-instrumentation-manifest.ts`.
 * ⚠️ DERIVATION LOCKSTEP — manifest schema must match the server.
 */

import type { FunctionMetricsDeclaration } from '../function-metrics/function-metrics-wire';
import type { SourcePosition } from '../source-identity/source-identity';

export const INSTRUMENTATION_MANIFEST_SCHEMA_VERSION = 3;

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
	/** Shared with metrics uploads; available before the function is ever called. */
	metricsDeclaration: FunctionMetricsDeclaration;
	instrumented?: boolean;
	skipReason?: InstrumentationSkipReason;
};

export type InstrumentationSkipReason =
	| 'direct_eval'
	| 'unsupported_for_await'
	| 'await_using'
	| 'unsupported_async_generator'
	| 'unsupported_sync_generator'
	| 'unsupported_constructor'
	| 'unknown_suspension'
	| 'verification_failed'
	| 'parameter_rebinding'
	| 'arguments_binding';

export type InstrumentationManifestCallSite = {
	id: string;
	callerFunctionId: string;
	calleeName: string;
	calleeText: string;
	line: number;
	column: number;
	endLine: number;
	endColumn: number;
	resultBinding: string | null;
};

export type InstrumentationManifestDestructure = {
	callerFunctionId: string;
	sourceParam: string;
	source: SourcePosition;
	line: number;
	column: number;
	binding: InstrumentationParamBinding;
};

/** One instrumented file that could not be matched to the Git release. */
export type SourceVerificationIssue = {
	/** `name` from that file's package, when known. */
	packageName?: string;
	/** Path of the file inside that package. */
	packageRelativePath: string;
	/**
	 * `not_found` — no matching file in the release.
	 * `ambiguous` — more than one possible file; set `sourceRoot` or `sourceRoots`.
	 * `invalid_mapping` — `sourceRoot` / `sourceRoots` does not match the repo.
	 * `github_unavailable` — Rasputin could not read the release from GitHub.
	 * `commit_not_found` — the Git commit set as `release` is not in the connected repository.
	 */
	reason: 'not_found' | 'ambiguous' | 'invalid_mapping' | 'github_unavailable' | 'commit_not_found';
	/** Other matching paths, when `reason` is `ambiguous`. */
	candidates?: string[];
};

type SourcePackageMapping = {
	packageName?: string;
	repositoryRoot: string;
};

/**
 * Result of `verifyConfiguration()`: whether every recorded source file maps to
 * exactly one file in the Git commit you set as `release`.
 */
export type SourceVerification = {
	/**
	 * `verified` — every file mapped uniquely.
	 * `partial` — some files mapped, some did not.
	 * `ambiguous` — at least one file matched more than one path.
	 * `unavailable` — Rasputin could not check GitHub.
	 * `commit_not_found` — the Git commit set as `release` is not in the connected repository.
	 */
	status: 'verified' | 'partial' | 'ambiguous' | 'unavailable' | 'commit_not_found';
	/** How many files mapped uniquely. */
	verified: number;
	/** Files that did not map, with the reason. */
	unresolved: SourceVerificationIssue[];
	/** Package-to-folder mappings that were used. */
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
};
