import { Buffer } from 'node:buffer';
import { scheduleAnnounceDeploy } from '../announce-deploy/announce-deploy';
import {
	createIngestEvent,
	framesToStackFrames,
	withResolvedFrames,
} from '../create-ingest-event/create-ingest-event';
import { finalizeResolution } from '../create-ingest-event/finalize-resolution';
import { normalizeFrames } from '../normalize-frames/normalize-frames';
import { foldSyntheticFrames } from '../parse-stack/fold-synthetic-frames';
import { parseStack } from '../parse-stack/parse-stack';
import type { RawFrame } from '../parse-stack/raw-frame';
import { resolveRepoRoot } from '../repo-root/resolve-repo-root';
import { warnIfSuspiciousRepoRoot } from '../repo-root/warn-repo-root-setup';
import { resolveSourceMaps } from '../resolve-source-maps/resolve-source-maps';
import type { ResolvedFrame } from '../resolve-source-maps/resolved-frame';
import { SDK_NAME, SDK_VERSION } from '../sdk-meta';
import { scheduleSdkUpdateCheck } from '../sdk-update-check/sdk-update-check';
import { computeBurstKey } from '../suppression/compute-burst-key';
import { createSuppression } from '../suppression/create-suppression';
import { createGroupingRefCache } from '../suppression/grouping-ref-cache';
import { createTransport } from '../transport/create-transport';
import type { CreateClientHooks, RasputinClient, RasputinOptions } from './create-client-types';
import { noopClient, resolveClientActivation } from './is-client-enabled';
import { resolveEndpointUrls } from './resolve-endpoint-urls';
import { resolveRuntimeEvidence } from './resolve-runtime-evidence';

const RUNTIME_STATE_ENCODED_BYTES = Symbol.for('rasputin.runtime_state_encoded_bytes');
const JSON_NULL_UTF8_BYTES = Buffer.byteLength('null', 'utf8');

export const queuedEventBytes = (
	event: ReturnType<typeof createIngestEvent>,
): number | undefined => {
	try {
		const state = event.runtime_state;
		const cached = state ? Reflect.get(state, RUNTIME_STATE_ENCODED_BYTES) : undefined;
		if (typeof cached !== 'number' || !Number.isFinite(cached) || cached < 0) {
			return Buffer.byteLength(JSON.stringify(event), 'utf8');
		}
		// `undefined` omits the key; `null` keeps `"runtime_state":` so we can replace `null`.
		const envelopeBytes = Buffer.byteLength(
			JSON.stringify({ ...event, runtime_state: null }),
			'utf8',
		);
		const next = envelopeBytes - JSON_NULL_UTF8_BYTES + cached;
		if (!Number.isFinite(next) || next < 0) return Buffer.byteLength(JSON.stringify(event), 'utf8');
		return next;
	} catch {
		return undefined;
	}
};

let warnedUnresolvedMaps = false;
let warnedPartialResolution = false;

const warnUnresolvedMaps = (unresolved: boolean) => {
	if (!unresolved || warnedUnresolvedMaps) return;
	warnedUnresolvedMaps = true;
	console.warn(
		'[rasputin] Could not resolve source maps for one or more stack frames; fingerprinting uses generated paths',
	);
};

const warnPartialResolution = () => {
	if (warnedPartialResolution) return;
	warnedPartialResolution = true;
	console.warn(
		'[rasputin] Source map paths could not be normalized to the repo root; fingerprinting may be degraded',
	);
};

/** Reset per-process warning state. Not exported from the package entry point. */
export const resetSourceMapWarnings = () => {
	warnedUnresolvedMaps = false;
	warnedPartialResolution = false;
};

const toResolvedFrames = (raw: RawFrame[]): ResolvedFrame[] =>
	raw.map((frame) => ({
		generated: { file: frame.file, line: frame.line, column: frame.column },
		...(frame.function ? { function: frame.function } : {}),
	}));

const stackOf = (error: unknown): string => {
	if (error instanceof Error && error.stack) return error.stack;
	return '';
};

/**
 * Wire parse → suppress (generated frames) → queue.
 * At flush: resolve source maps → re-normalize → rewrite stack_frames + resolution.
 */
export const createClient = (
	options: RasputinOptions,
	hooks: CreateClientHooks = {},
): RasputinClient => {
	try {
		try {
			scheduleSdkUpdateCheck({
				packageName: hooks.sdkName ?? SDK_NAME,
				currentVersion: hooks.sdkVersion ?? SDK_VERSION,
			});
		} catch {
			// Version check must not disable the client.
		}

		const activation = resolveClientActivation(options);
		if (!activation.enabled) return noopClient();

		const { ingestToken, projectApiKey, apiUrl, release, environment } = activation;
		const { ingestUrl, deployUrl } = resolveEndpointUrls(apiUrl);
		const repoRoot = resolveRepoRoot(options);
		if (repoRoot) warnIfSuspiciousRepoRoot(repoRoot);

		const MAX_STACK_RESOLVE_CACHE = 32;
		const stackResolveCache = new Map<
			string,
			Promise<{
				frames: ReturnType<typeof normalizeFrames>;
				stack_frames: ReturnType<typeof framesToStackFrames>;
				resolution: ReturnType<typeof finalizeResolution>;
			}>
		>();

		const stackCacheKey = (rawFrames: RawFrame[]) =>
			rawFrames
				.map((frame) => `${frame.file}\0${frame.line}\0${frame.column}\0${frame.function ?? ''}`)
				.join('\n');

		// Same resolver for events and summaries. Independent map success/fail
		// hashes to different groups; createIfMissing: false drops the counts.
		const resolveStack = async (rawFrames: RawFrame[]) => {
			const key = stackCacheKey(rawFrames);
			const cached = stackResolveCache.get(key);
			if (cached) return cached;

			const pending = (async () => {
				const { frames, resolution, unresolvedGenerated } = await resolveSourceMaps(rawFrames);
				warnUnresolvedMaps(unresolvedGenerated);
				const normalized = normalizeFrames(frames, { appRoot: repoRoot });
				const stack_frames = framesToStackFrames(normalized);
				const finalResolution = finalizeResolution(resolution, stack_frames);
				if (finalResolution === 'partial') warnPartialResolution();
				return { frames: normalized, stack_frames, resolution: finalResolution };
			})();

			stackResolveCache.set(key, pending);
			if (stackResolveCache.size > MAX_STACK_RESOLVE_CACHE) {
				const oldest = stackResolveCache.keys().next().value;
				if (oldest !== undefined) stackResolveCache.delete(oldest);
			}
			return pending;
		};

		const suppression = createSuppression();
		const groupingRefs = createGroupingRefCache();
		let enqueuePendingSummaries = () => {};

		const transport = createTransport({
			ingestUrl,
			projectApiKey: ingestToken,
			enabled: true,
			fetch: hooks.fetch,
			installSignalHandlers: hooks.installTransportSignalHandlers,
			sdkVersion: hooks.sdkVersion ?? SDK_VERSION,
			sdkName: hooks.sdkName ?? SDK_NAME,
			redactKeys: hooks.redactKeys,
			beforeFlush: () => enqueuePendingSummaries(),
			onGroupingRefs: ({
				eventBurstKeys,
				summaryBurstKeys,
				eventGroupingRefs,
				summaryGroupingRefs,
			}) => {
				for (const [index, burstKey] of eventBurstKeys.entries()) {
					const groupingRef = eventGroupingRefs[index];
					if (burstKey && groupingRef) groupingRefs.set(burstKey, groupingRef);
				}
				for (const [index, burstKey] of summaryBurstKeys.entries()) {
					const groupingRef = summaryGroupingRefs[index];
					if (burstKey && groupingRef) groupingRefs.set(burstKey, groupingRef);
				}
			},
			prepareEvent: async ({ event, rawFrames }) => {
				const prepared = await resolveStack(rawFrames);
				return withResolvedFrames(event, prepared.frames, prepared.resolution);
			},
			prepareSummary: async (rawFrames) => {
				const prepared = await resolveStack(rawFrames);
				return { stack_frames: prepared.stack_frames, resolution: prepared.resolution };
			},
		});

		if (hooks.announceDeploy ?? true) {
			scheduleAnnounceDeploy({
				deployUrl,
				projectApiKey,
				environment,
				release,
				enabled: true,
				fetch: hooks.fetch,
			});
		}

		const captureException: RasputinClient['captureException'] = (error, context) => {
			try {
				const rawFrames = foldSyntheticFrames(parseStack(stackOf(error)));
				// Burst key is local suppression identity: type, code, method, route,
				// parameterized message, and top frames with line/column. grouping_ref
				// is the only summary→group link after classify-or-create.
				const frames = normalizeFrames(toResolvedFrames(rawFrames), { appRoot: repoRoot });
				const event = createIngestEvent({
					error,
					frames,
					environment,
					release,
					origin: 'server',
					resolution: 'none',
					request: context?.request,
				});

				const burstKey = computeBurstKey(
					event.type,
					event.message,
					event.code,
					frames,
					context?.request?.route,
					context?.request?.method,
				);
				const groupingRef = groupingRefs.getOrCreate(burstKey);
				event.grouping_ref = groupingRef;

				const decision = suppression.decide({
					errorType: event.type,
					message: event.message,
					frames,
					rawFrames,
					origin: event.origin,
					code: event.code,
					environment,
					release,
					route: context?.request?.route,
					method: context?.request?.method,
				});

				if (decision.action !== 'send') return;

				const runtimeState = resolveRuntimeEvidence(context, hooks);
				if (runtimeState) event.runtime_state = runtimeState;
				transport.enqueue(event, decision.priority, rawFrames, queuedEventBytes(event), burstKey);
			} catch {
				// SDK must never throw into the host app
			}
		};

		enqueuePendingSummaries = () => {
			for (const { summary, rawFrames, burstKey } of suppression.drainSummaries()) {
				const groupingRef = groupingRefs.getOrCreate(burstKey);
				summary.grouping_ref = groupingRef;
				transport.enqueueSummary(summary, rawFrames, burstKey);
			}
		};

		const flush: RasputinClient['flush'] = async (timeoutMs) => {
			try {
				enqueuePendingSummaries();
				await transport.flush(timeoutMs);
			} catch {
				// swallow
			}
		};

		const close: RasputinClient['close'] = async () => {
			try {
				enqueuePendingSummaries();
				await transport.close();
			} catch {
				// swallow
			}
		};

		return {
			captureException,
			flush,
			close,
			getStats: () => ({ transport: transport.getStats() }),
		};
	} catch {
		return noopClient();
	}
};
