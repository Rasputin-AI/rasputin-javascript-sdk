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
	wait: () => Promise<void>;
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
	const release = detectRelease({ release: options.release });
	if (!options.enabled || !release || !options.projectApiKey.trim()) {
		return noopHandle;
	}

	const { instrumentationManifestUrl } = resolveEndpointUrls(options.apiUrl);
	let inflight: Promise<void> | undefined;
	let verification: SourceVerification = unavailable();
	let loggedSuccess = false;
	let loggedFailure = false;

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
		return formatConfigurationReport({
			release,
			runtime: runtimeLabel(),
			modules: instrumentationManifestModuleCount(),
			functions: manifest.functions.length,
			packageNames: packageNamesOf(manifest),
			verification: next,
			uploaded,
		});
	};

	const flushSoon = () => {
		if (!isInstrumentationManifestDirty()) return;
		const generation = instrumentationManifestGeneration();
		const manifest = snapshotInstrumentationManifest({
			sourceRoot: options.sourceRoot,
			sourceRoots: options.sourceRoots,
		});
		if (!manifest) {
			markInstrumentationManifestUploaded(generation);
			return;
		}

		const work = uploadInstrumentationManifest({
			url: instrumentationManifestUrl,
			projectApiKey: options.projectApiKey,
			release,
			manifest,
			fetch: options.fetch,
		}).then((result) => {
			if (result.ok) {
				verification = result.verification;
				markInstrumentationManifestUploaded(generation);

				if (verification.status === 'verified') {
					if (!loggedSuccess && options.logSuccess !== false) {
						loggedSuccess = true;
						console.info(report(manifest, true, verification));
					}
					return;
				}

				if (!loggedFailure) {
					loggedFailure = true;
					console.warn(report(manifest, true, verification));
				}

				return;
			}

			if (!loggedFailure) {
				loggedFailure = true;
				console.warn(report(manifest, false, unavailable()));
			}
		});

		inflight = inflight ? inflight.then(() => work) : work;
	};

	setInstrumentationManifestOnDirty(flushSoon);
	flushSoon();

	return {
		flushSoon,
		wait: async () => {
			await inflight;
		},
		disconnect: () => {
			setInstrumentationManifestOnDirty(undefined);
		},
		verify: async () => {
			flushSoon();
			await inflight;
			return verification;
		},
	};
};
