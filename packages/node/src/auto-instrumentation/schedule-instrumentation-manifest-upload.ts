/**
 * The manifest registry accumulates instrumentation facts as modules load, but Rasputin only
 * learns about them after an upload. This schedules that upload after startup without blocking
 * the process, debounces on registry changes, prints the configuration report once, and exposes
 * verifyConfiguration().
 */
import {
	parseReleaseSha,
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
	release: string;
	apiUrl?: string;
	sourceRoot?: string;
	sourceRoots?: Record<string, string>;
	logSuccess?: boolean;
	fetch?: (input: string | URL | Request, init?: RequestInit) => Promise<Response>;
	enabled: boolean;
	deferStart?: boolean;
};

type InstrumentationManifestUploadHandle = {
	flushSoon: () => void;
	start: () => void;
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
	start() {},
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

	const release = parseReleaseSha(options.release);
	if (!release) return noopHandle;

	const { instrumentationManifestUrl } = resolveEndpointUrls(options.apiUrl);
	let inflight: Promise<void> = Promise.resolve();
	let verification: SourceVerification = unavailable();
	let loggedSuccess = false;
	let loggedFailure = false;
	let stopped = false;
	let working = false;
	let debounceTimer: ReturnType<typeof setTimeout> | undefined;
	let retryTimer: ReturnType<typeof setTimeout> | undefined;
	let failedAttempts = 0;
	const sessionAbort = new AbortController();
	const debounceMs = 500; // Wait until module loading quiets so startup does not upload once per file.
	const retryMs = 3_000;
	const maxAttempts = 5;

	const packageNamesOf = (
		manifest: NonNullable<ReturnType<typeof snapshotInstrumentationManifest>>,
	) =>
		[
			...new Set(
				manifest.sources
					.map((source) => source.packageName)
					.filter((name): name is string => Boolean(name)),
			),
		].sort();

	const report = (
		manifest: NonNullable<ReturnType<typeof snapshotInstrumentationManifest>>,
		uploaded: boolean,
		next: SourceVerification,
	) => {
		const coverage = instrumentationCoverageStats();

		const skippedFunctions = Object.values(coverage.skippedByReason).reduce(
			(total, count) => total + count,
			0,
		);

		return formatConfigurationReport({
			release,
			runtime: runtimeLabel(),
			modules: instrumentationManifestModuleCount(),
			functions: coverage.instrumented,
			skippedFunctions,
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

	const clearRetry = () => {
		if (retryTimer === undefined) return;
		clearTimeout(retryTimer);
		retryTimer = undefined;
	};

	const armRetry = () => {
		if (stopped || failedAttempts >= maxAttempts) return;
		clearRetry();
		retryTimer = setTimeout(() => {
			retryTimer = undefined;
			flushSoon();
		}, retryMs);
		retryTimer.unref?.();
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
						const timeout = setTimeout(() => controller.abort(), 5_000);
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
								failedAttempts = 0;
								clearRetry();

								if (verification.status === 'verified') {
									if (!loggedSuccess && options.logSuccess === true) {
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

							failedAttempts += 1;
							if (failedAttempts >= maxAttempts && !loggedFailure) {
								loggedFailure = true;
								console.warn(report(manifest, false, unavailable()));
							}
							armRetry();
							break;
						} catch {
							if (stopped) return;
							failedAttempts += 1;
							if (failedAttempts >= maxAttempts && !loggedFailure) {
								loggedFailure = true;
								console.warn(report(manifest, false, unavailable()));
							}
							armRetry();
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

	const start = () => {
		if (stopped) return;
		setInstrumentationManifestOnDirty(armFlush);
		if (isInstrumentationManifestDirty()) armFlush();
	};

	if (!options.deferStart) start();

	return {
		flushSoon,
		start,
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
			clearRetry();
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
