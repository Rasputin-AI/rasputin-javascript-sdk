/**
 * Browser composition root.
 *
 * Invalid configuration stays inert: no handlers, recorder, transport, or
 * timers. Repeated init is refcounted so two calls cannot install conflicting
 * runtimes.
 */
import {
	createSuppression,
	isLocalDsnPublicKey,
	isRasputinEnvironment,
	parseDsn,
	type RasputinEnvironment,
} from '@rasputin-ai/core';
import { framesFromError } from './browser-frames';
import { createBrowserIngestEvent } from './browser-ingest-event';
import {
	getBrowserErrorState,
	getBrowserRuntimeState,
	RasputinBrowserInit,
	uninstallBrowserRuntime,
} from './browser-runtime';
import { createBrowserTransport } from './browser-transport';
import { installBrowserHandlers, shouldCaptureBrowserError } from './install-browser-handlers';
import { mapBrowserRuntimeState } from './map-runtime-state';
import type {
	RasputinBrowserClient,
	RasputinBrowserConfiguration,
	RasputinBrowserInstrumentationStats,
	RasputinBrowserOptions,
	RasputinBrowserRecorderStats,
	RasputinBrowserTransportStats,
} from './public-types';
import { SDK_NAME, SDK_VERSION } from './sdk-meta';

type InternalOptions = RasputinBrowserOptions & {
	ingest?: boolean;
	identities?: NonNullable<Parameters<typeof RasputinBrowserInit>[0]>['identities'];
	fetch?: Parameters<typeof createBrowserTransport>[0]['fetch'];
};

type Slot = {
	refs: number;
	client: RasputinBrowserClient;
};

const SLOT = Symbol.for('rasputin.browser.client.v1');
const DEFAULT_API_URL = 'https://api.rasputinai.dev';

const emptyTransport = (): RasputinBrowserTransportStats => ({
	queued: 0,
	enqueued: 0,
	droppedIncoming: 0,
	droppedQueued: 0,
	droppedKeepalive: 0,
	droppedTotal: 0,
	flushesStarted: 0,
	sendAttempts: 0,
	sendRetries: 0,
	batchesSucceeded: 0,
	batchesDropped: 0,
	batchesFailed: 0,
	networkErrors: 0,
	rateLimitedResponses: 0,
	serverErrorResponses: 0,
	lastFailureKind: null,
	lastFailureStatusCode: null,
});

const emptyRecorder = (active: boolean): RasputinBrowserRecorderStats => ({
	active,
	functionCallsObserved: 0,
	functionCallsCaptured: 0,
	successfulExecutionsDiscarded: 0,
	errorSnapshots: 0,
	capturedExecutions: 0,
	degradedExecutions: 0,
});

const emptyInstrumentation = (): RasputinBrowserInstrumentationStats => ({
	functions: 0,
	full: 0,
	structure: 0,
	skip: 0,
	reactiveSparse: 0,
	verificationFailed: 0,
});

const readBuildStats = (): RasputinBrowserInstrumentationStats => {
	const value = Reflect.get(globalThis, '__RASPUTIN_BUILD_STATS__');
	if (!value || typeof value !== 'object') return emptyInstrumentation();
	const numberAt = (key: string): number => {
		const item = Reflect.get(value, key);
		return typeof item === 'number' && Number.isFinite(item) ? item : 0;
	};
	return {
		functions: numberAt('functions'),
		full: numberAt('full'),
		structure: numberAt('structure'),
		skip: numberAt('skip'),
		reactiveSparse: numberAt('reactiveSparse'),
		verificationFailed: numberAt('verificationFailed'),
	};
};

const readGlobalString = (key: string): string => {
	const value = Reflect.get(globalThis, key);
	return typeof value === 'string' ? value.trim() : '';
};

const resolveDsn = (options: InternalOptions): string => {
	const explicit = typeof options.dsn === 'string' ? options.dsn.trim() : '';
	if (explicit) return explicit;
	return readGlobalString('__RASPUTIN_DSN__');
};

const resolveBuildId = (options: InternalOptions): string => {
	const explicit = typeof options.buildId === 'string' ? options.buildId.trim() : '';
	if (explicit) return explicit;
	return readGlobalString('__RASPUTIN_BUILD_ID__');
};

const resolveRelease = (options: InternalOptions): string => {
	const explicit = typeof options.release === 'string' ? options.release.trim() : '';
	if (explicit) return explicit;
	return readGlobalString('__RASPUTIN_RELEASE__');
};

const resolveEnvironment = (options: InternalOptions): string => {
	const explicit = typeof options.environment === 'string' ? options.environment.trim() : '';
	if (explicit) return explicit;
	return readGlobalString('__RASPUTIN_ENVIRONMENT__');
};

const activationReason = (
	options: InternalOptions,
	dsn: string,
	release: string,
	environment: string,
): RasputinBrowserConfiguration['reason'] => {
	if (options.enabled === false) return 'disabled';
	if (!dsn) return 'missing_dsn';
	if (!parseDsn(dsn)) return 'invalid_dsn';
	if (!release) return 'missing_release';
	if (!environment) return 'missing_environment';
	if (!isRasputinEnvironment(environment)) return 'invalid_environment';
	const windowRef = Reflect.get(globalThis, 'window');
	const fetchRef = Reflect.get(globalThis, 'fetch');
	if (typeof fetchRef !== 'function' && !(windowRef && typeof windowRef === 'object')) {
		if (!options.fetch) return 'unsupported_environment';
	}
	return 'ok';
};

const inertClient = (configuration: RasputinBrowserConfiguration): RasputinBrowserClient => ({
	captureException: () => {},
	flush: async () => {},
	close: async () => {},
	getStats: () => ({
		enabled: false,
		release: configuration.release,
		buildId: configuration.buildId,
		transport: emptyTransport(),
		recorder: emptyRecorder(false),
		instrumentation: emptyInstrumentation(),
	}),
	verifyConfiguration: () => configuration,
});

const recorderStats = (): RasputinBrowserRecorderStats => {
	const state = getBrowserRuntimeState();
	return {
		active: true,
		functionCallsObserved: state.stats.functionCallsObserved,
		functionCallsCaptured: state.stats.functionCallsCaptured,
		successfulExecutionsDiscarded: state.stats.successfulExecutionsDiscarded,
		errorSnapshots: state.stats.errorSnapshots,
		capturedExecutions: state.stats.errorSnapshots,
		degradedExecutions: state.snapshots.filter(
			(snapshot) =>
				snapshot.captureProfile === 'values-off' || snapshot.captureProfile === 'helpers-sparse',
		).length,
	};
};

const getSlot = (): Slot | undefined => {
	const value = Reflect.get(globalThis, SLOT);
	if (!value || typeof value !== 'object') return undefined;
	if (!('refs' in value) || !('client' in value)) return undefined;
	return value as Slot;
};

const setSlot = (slot: Slot | undefined) => {
	if (slot) Reflect.set(globalThis, SLOT, slot);
	else Reflect.deleteProperty(globalThis, SLOT);
};

/**
 * Boot the browser SDK. Call once from application startup. Never throws into the host app.
 */
export const RasputinInit = (options: RasputinBrowserOptions): RasputinBrowserClient => {
	try {
		const existing = getSlot();
		if (existing) {
			existing.refs += 1;
			return existing.client;
		}

		const internal = (options ?? {}) as InternalOptions;
		const dsn = resolveDsn(internal);
		const parsed = parseDsn(dsn);
		const buildId = resolveBuildId(internal);
		const release = resolveRelease(internal);
		const environment = resolveEnvironment(internal);
		const reason = activationReason(internal, dsn, release, environment);
		const resolvedEnvironment: RasputinEnvironment | null = isRasputinEnvironment(environment)
			? environment
			: null;
		const configuration: RasputinBrowserConfiguration = {
			enabled: reason === 'ok',
			reason,
			recorder: reason === 'ok' ? 'active' : 'inert',
			handlersInstalled: false,
			ingestEnabled: false,
			release: release || null,
			buildId: buildId || null,
			buildIdentity: buildId ? 'injected' : 'missing',
			environment: resolvedEnvironment,
		};

		if (reason !== 'ok' || !parsed || !resolvedEnvironment) {
			return inertClient(configuration);
		}

		const ingestEnabled = internal.ingest !== false && !isLocalDsnPublicKey(parsed.publicKey);
		const apiUrl = (internal.apiUrl ?? parsed.apiUrl ?? DEFAULT_API_URL).replace(/\/+$/, '');
		RasputinBrowserInit({
			settlingMs: 80,
			holdMs: 30_000,
			maxStructuralEvents: 240,
			maxValueEvents: 80,
			maxCapturedCallsPerFunction: 3,
			maxOpenExecutions: 32,
			...(internal.identities ? { identities: internal.identities } : {}),
		});

		const suppression = createSuppression({ capPerWindow: 1 });
		let enqueuePendingSummaries = () => {};

		const transport = createBrowserTransport({
			ingestUrl: `${apiUrl}/ingest`,
			publicKey: parsed.publicKey,
			sdkName: SDK_NAME,
			sdkVersion: SDK_VERSION,
			scrubPii: internal.scrubPII === true,
			enabled: ingestEnabled,
			fetch: internal.fetch,
			beforeFlush: () => enqueuePendingSummaries(),
		});

		enqueuePendingSummaries = () => {
			for (const { summary } of suppression.drainSummaries()) {
				transport.enqueueSummary(summary);
			}
		};

		const captureException = (error: unknown) => {
			try {
				if (!shouldCaptureBrowserError(error)) return;
				const frames = framesFromError(error);
				const event = createBrowserIngestEvent({
					error,
					frames,
					environment: resolvedEnvironment,
					release,
				});
				const decision = suppression.decide({
					errorType: event.type,
					message: event.message,
					frames,
					origin: 'client',
					code: event.code,
					environment: resolvedEnvironment,
					release,
				});
				if (decision.action !== 'send') return;
				const snapshot = getBrowserErrorState(error);
				if (snapshot) {
					event.runtime_state = mapBrowserRuntimeState(snapshot, buildId || undefined);
				}
				if (ingestEnabled) transport.enqueue(event);
			} catch {
				// SDK must never throw into the host app
			}
		};

		let uninstallHandlers = () => {};
		if (internal.installGlobalHandlers !== false) {
			uninstallHandlers = installBrowserHandlers({ captureException });
			configuration.handlersInstalled = true;
		}
		configuration.ingestEnabled = ingestEnabled;

		const client: RasputinBrowserClient = {
			captureException,
			flush: async (timeoutMs) => {
				await transport.flush(timeoutMs);
			},
			close: async () => {
				const slot = getSlot();
				if (slot && slot.client === client) {
					slot.refs -= 1;
					if (slot.refs > 0) return;
					setSlot(undefined);
				}
				uninstallHandlers();
				uninstallBrowserRuntime();
				await transport.close();
			},
			getStats: () => ({
				enabled: true,
				release: release || null,
				buildId: buildId || null,
				transport: transport.getStats(),
				recorder: recorderStats(),
				instrumentation: readBuildStats(),
			}),
			verifyConfiguration: () => configuration,
		};

		setSlot({ refs: 1, client });
		if (internal.logSuccess === true) {
			console.info('[rasputin] browser SDK ready', {
				environment,
				release: release || null,
				buildId: buildId || null,
				ingest: ingestEnabled,
			});
		}
		return client;
	} catch {
		return inertClient({
			enabled: false,
			reason: 'unsupported_environment',
			recorder: 'inert',
			handlersInstalled: false,
			ingestEnabled: false,
			release: null,
			buildId: null,
			buildIdentity: 'missing',
			environment: null,
		});
	}
};
