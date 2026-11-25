/**
 * Static per-release facts about instrumented source. Runtime events only carry opaque function
 * IDs; this payload lists the source files those IDs came from without coupling them to a
 * container filesystem.
 * Keep in sync with `packages/~core/data-types/error-group-instrumentation-manifest.ts`.
 * ⚠️ DERIVATION LOCKSTEP — manifest schema must match the server.
 */

export const INSTRUMENTATION_MANIFEST_SCHEMA_VERSION = 4;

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

/** One instrumented file, identified by package and path inside that package. */
export type InstrumentationManifestSourceFile = {
	packageName?: string;
	packageRelativePath: string;
	/** Path in the Git repo after Rasputin has matched this file to the configured release. */
	repositoryPath?: string;
};

export type InstrumentationManifestContent = {
	schema_version: typeof INSTRUMENTATION_MANIFEST_SCHEMA_VERSION;
	sourceRoots?: {
		default?: string;
		packages: Record<string, string>;
	};
	verification?: SourceVerification;
	sources: InstrumentationManifestSourceFile[];
};
