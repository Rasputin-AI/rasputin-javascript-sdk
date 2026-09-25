import { Buffer } from 'node:buffer';
import { scheduleAnnounceDeploy } from '../announce-deploy/announce-deploy';
import {
	createIngestEvent,
	framesToStackFrames,
	withResolvedFrames,
} from '../create-ingest-event/create-ingest-event';
import { finalizeResolution } from '../create-ingest-event/finalize-resolution';
import { createEnvSecretMatcher } from '../derivation/redact-env-secret-values';
import { normalizeFrames } from '../normalize-frames/normalize-frames';
import { foldSyntheticFrames } from '../parse-stack/fold-synthetic-frames';
import { parseStack } from '../parse-stack/parse-stack';
import type { RawFrame } from '../parse-stack/raw-frame';
import { resolveRepoRoot } from '../repo-root/resolve-repo-root';
import { warnIfSuspiciousRepoRoot } from '../repo-root/warn-repo-root-setup';
import { resolveSourceMaps } from '../resolve-source-maps/resolve-source-maps';
import type { ResolvedFrame } from '../resolve-source-maps/resolved-frame';
import { SDK_NAME, SDK_VERSION } from '../sdk-meta';
import { createSuppression } from '../suppression/create-suppression';
import { createTransport } from '../transport/create-transport';
import type { CreateClientHooks, RasputinClient, RasputinOptions } from './create-client-types';
import { noopClient, resolveClientActivation } from './is-client-enabled';
import { resolveEndpointUrls } from './resolve-endpoint-urls';
import { resolveRuntimeEvidence } from './resolve-runtime-evidence';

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
		const activation = resolveClientActivation(options);
		if (!activation.enabled) return noopClient();

		const { ingestToken, projectApiKey, apiUrl, release } = activation;
		const redactEnvSecrets = createEnvSecretMatcher().redact;
		const environment = options.environment;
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
		let enqueuePendingSummaries = () => {};

		const transport = createTransport({
			ingestUrl,
			projectApiKey: ingestToken,
			enabled: true,
			fetch: hooks.fetch,
			installSignalHandlers: hooks.installTransportSignalHandlers,
			sdkVersion: hooks.sdkVersion ?? SDK_VERSION,
			sdkName: hooks.sdkName ?? SDK_NAME,
			scrubPii: options.scrubPII !== false,
			beforeFlush: () => enqueuePendingSummaries(),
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
				// Burst key uses capture-time frames (pre-maps) — same RECIPE as
				// server fingerprint, not the same hash. Wire fingerprint is the
				// flush-time mapped stack_frames below.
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
				event.message = redactEnvSecrets(event.message);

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
				});

				if (decision.action !== 'send') return;

				const runtimeState = resolveRuntimeEvidence(context, hooks);
				if (runtimeState) event.runtime_state = runtimeState;
				let encodedBytes: number | undefined;
				try {
					encodedBytes = Buffer.byteLength(JSON.stringify(event), 'utf8');
				} catch {
					encodedBytes = undefined;
				}
				transport.enqueue(event, decision.priority, rawFrames, encodedBytes);
			} catch {
				// SDK must never throw into the host app
			}
		};

		enqueuePendingSummaries = () => {
			for (const { summary, rawFrames } of suppression.drainSummaries()) {
				transport.enqueueSummary(summary, rawFrames);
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
