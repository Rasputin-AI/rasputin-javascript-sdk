/**
 * The manifest registry accumulates instrumentation facts as modules load, but Rasputin only
 * learns about them after an upload. This schedules that upload after startup without blocking
 * the process, debounces on registry changes, prints the configuration report once, and exposes
 * verifyConfiguration().
 */
import {
	detectRelease,
	resolveEndpointUrls,
	type SourceVerification,
	uploadInstrumentationManifest,
} from '@rasputin-ai/core';
import { formatConfigurationReport, runtimeLabel } from './format-configuration-report';
import {
	instrumentationCoverageStats,
	instrumentationManifestGeneration,
	instrumentationManifestModuleCount,
	isInstrumentationManifestDirty,
	markInstrumentationManifestUploaded,
	setInstrumentationManifestOnDirty,
	snapshotInstrumentationManifest,
} from './instrumentation-manifest-registry';

type ScheduleInstrumentationManifestUploadOptions = {
	projectApiKey: string;
	release?: string;
	apiUrl?: string;
	sourceRoot?: string;
	sourceRoots?: Record<string, string>;
	logSuccess?: boolean;
	fetch?: (input: string | URL | Request, init?: RequestInit) => Promise<Response>;
	enabled: boolean;
};

type InstrumentationManifestUploadHandle = {
	flushSoon: () => void;
	wait: (timeoutMs?: number) => Promise<void>;
	disconnect: () => void;
	verify: () => Promise<SourceVerification>;
};

const unavailable = (): SourceVerification => ({
	status: 'unavailable',
	verified: 0,
	unresolved: [],
	packages: [],
});

const noopHandle: InstrumentationManifestUploadHandle = {
	flushSoon() {},
	async wait() {},
	disconnect() {},
	async verify() {
		return unavailable();
	},
};

export const scheduleInstrumentationManifestUpload = (
	options: ScheduleInstrumentationManifestUploadOptions,
): InstrumentationManifestUploadHandle => {
	if (!options.enabled || !(options.projectApiKey ?? '').trim()) {
		return noopHandle;
	}

	// Users should not see the "no release detected" warning if `options.enabled` is false.
	// This is why we have this if statement here, and don't have it in the `if` statement above.
	const release = detectRelease({ release: options.release });
	if (!release) return noopHandle;

	const { instrumentationManifestUrl } = resolveEndpointUrls(options.apiUrl);
	let inflight: Promise<void> = Promise.resolve();
	let verification: SourceVerification = unavailable();
	let loggedSuccess = false;
	let loggedFailure = false;
	let stopped = false;
	let working = false;
	let debounceTimer: ReturnType<typeof setTimeout> | undefined;
	const sessionAbort = new AbortController();
	const debounceMs = 500; // Wait until module loading quiets so startup does not upload once per file.

	const packageNamesOf = (
		manifest: NonNullable<ReturnType<typeof snapshotInstrumentationManifest>>,
	) =>
		[
			...new Set(
				manifest.functions
					.map((fn) => fn.source.packageName)
					.filter((name): name is string => Boolean(name)),
			),
		].sort();

	const report = (
		manifest: NonNullable<ReturnType<typeof snapshotInstrumentationManifest>>,
		uploaded: boolean,
		next: SourceVerification,
	) => {
		const coverage = instrumentationCoverageStats();
		return formatConfigurationReport({
			release,
			runtime: runtimeLabel(),
			modules: instrumentationManifestModuleCount(),
			functions: manifest.functions.filter((fn) => fn.instrumented !== false).length,
			skippedFunctions: manifest.functions.filter((fn) => fn.instrumented === false).length,
			instrumentedAsync: coverage.instrumentedAsync,
			skippedByReason: coverage.skippedByReason,
			packageNames: packageNamesOf(manifest),
			verification: next,
			uploaded,
		});
	};

	const clearDebounce = () => {
		if (debounceTimer === undefined) return;
		clearTimeout(debounceTimer);
		debounceTimer = undefined;
	};

	const flushSoon = () => {
		clearDebounce();
		if (stopped || !isInstrumentationManifestDirty() || working) return;
		working = true;
		inflight = inflight
			.catch(() => {})
			.then(async () => {
				try {
					while (!stopped && isInstrumentationManifestDirty()) {
						const generation = instrumentationManifestGeneration();
						const manifest = snapshotInstrumentationManifest({
							sourceRoot: options.sourceRoot,
							sourceRoots: options.sourceRoots,
						});
						if (!manifest) {
							markInstrumentationManifestUploaded(generation);
							continue;
						}

						const controller = new AbortController();
						const timeout = setTimeout(() => controller.abort(), 2_000);
						timeout.unref?.();
						const abortUpload = () => controller.abort();
						sessionAbort.signal.addEventListener('abort', abortUpload, { once: true });
						if (sessionAbort.signal.aborted) controller.abort();
						const aborted = new Promise<never>((_, reject) => {
							const fail = () => reject(controller.signal.reason ?? new Error('aborted'));
							if (controller.signal.aborted) {
								fail();
								return;
							}
							controller.signal.addEventListener('abort', fail, { once: true });
						});
						try {
							const result = await Promise.race([
								uploadInstrumentationManifest({
									url: instrumentationManifestUrl,
									projectApiKey: options.projectApiKey,
									release,
									manifest,
									fetch: options.fetch,
									signal: controller.signal,
								}),
								aborted,
							]);
							if (stopped) return;
							if (result.ok) {
								verification = result.verification;
								markInstrumentationManifestUploaded(generation);

								if (verification.status === 'verified') {
									if (!loggedSuccess && options.logSuccess !== false) {
										loggedSuccess = true;
										console.info(report(manifest, true, verification));
									}
									continue;
								}

								if (!loggedFailure) {
									loggedFailure = true;
									console.warn(report(manifest, true, verification));
								}
								continue;
							}

							if (!loggedFailure) {
								loggedFailure = true;
								console.warn(report(manifest, false, unavailable()));
							}
							break;
						} catch {
							if (stopped) return;
							break;
						} finally {
							clearTimeout(timeout);
							sessionAbort.signal.removeEventListener('abort', abortUpload);
						}
					}
				} finally {
					working = false;
				}
			});
	};

	const armFlush = () => {
		if (stopped || !isInstrumentationManifestDirty()) return;
		clearDebounce();
		debounceTimer = setTimeout(() => {
			debounceTimer = undefined;
			flushSoon();
		}, debounceMs);
		debounceTimer.unref?.();
	};

	setInstrumentationManifestOnDirty(armFlush);
	if (isInstrumentationManifestDirty()) armFlush();

	return {
		flushSoon,
		wait: async (timeoutMs?: number) => {
			flushSoon();
			if (timeoutMs === undefined) {
				await inflight;
				return;
			}
			await new Promise<void>((resolve) => {
				const timer = setTimeout(resolve, timeoutMs);
				void inflight.then(
					() => {
						clearTimeout(timer);
						resolve();
					},
					() => {
						clearTimeout(timer);
						resolve();
					},
				);
			});
		},
		disconnect: () => {
			stopped = true;
			clearDebounce();
			setInstrumentationManifestOnDirty(undefined);
			sessionAbort.abort();
		},
		verify: async () => {
			flushSoon();
			await inflight;
			return verification;
		},
	};
};
