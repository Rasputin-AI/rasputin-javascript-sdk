import {
	copyRedactKeys,
	defaultIngestFetch,
	encodeJsonRequestBodyAsync,
	MAX_REDACT_KEYS,
	type RasputinEnvironment,
	type SendBatchFailureKind,
	type TransportFetch,
} from '@rasputin-ai/core';
import { resolveExecutionRecordingMode } from './adaptive-recording-options';
import type { AdaptiveRecordingPolicy } from './adaptive-recording-policy';
import { executionTypeKey } from './execution-identity';
import type {
	AdaptiveActivationWindow,
	SessionCaptureView,
	SessionRecordingPayload,
} from './execution-recorder-hooks';
import type { ExecutionMetadata, ExecutionRecorderOptions } from './execution-recorder-types';
import {
	createSerializerCache,
	parseSessionSettings,
	reportedRecorderSettings,
} from './session-freeze-overrides';

const MAX_CACHE_ENTRIES = 1024;
const MAX_PENDING_NOTIFIES = 32;
const DEFAULT_POLL_INTERVAL_MS = 30_000;
const REQUEST_TIMEOUT_MS = 5_000;
const MAX_RETRIES = 5;
const MAX_POLL_JITTER_MS = 2_000;
const UPLOAD_GRACE_MS = 60_000;
const MAX_RETAINED_SESSIONS = 256;

type ExecutionRecordingCoordinator = AdaptiveRecordingPolicy & {
	peekSessions: () => ReadonlyMap<string, SessionCaptureView>;
	consumeSession: (executionKey: string, sessionId?: string) => SessionCaptureView | undefined;
	enqueueRecording: (payload: SessionRecordingPayload) => void;
};

type ExecutionRecordingCoordinatorOptions = {
	environment: RasputinEnvironment;
	ingestToken: string;
	activateUrl: string;
	syncUrl: string;
	recordingsUrl: string;
	sdkName: string;
	sdkVersion: string;
	release: string;
	recorderOptions?: ExecutionRecorderOptions;
	fetch?: TransportFetch;
	nowMs?: () => number;
	pollIntervalMs?: number;
	pollJitterMs?: number;
};

type PendingNotify = AdaptiveActivationWindow & { executionKey: string };

type LocalSession = SessionCaptureView & {
	executionKey: string;
	requestedCount: number;
	admitted: number;
};

const trimmed = (value: unknown): string => (typeof value === 'string' ? value.trim() : '');

const isRecord = (value: unknown): value is Record<string, unknown> =>
	typeof value === 'object' && value !== null && !Array.isArray(value);

const unwrapPayload = (body: unknown): Record<string, unknown> | undefined => {
	if (!isRecord(body)) return undefined;
	if ('payload' in body && isRecord(body.payload)) return body.payload;
	return body;
};

const classifyHttpFailure = (status: number): SendBatchFailureKind => {
	if (status === 429) return 'rate_limited';
	if (status >= 500) return 'server_error';
	return 'non_retryable_http';
};

const backoffMs = (attempt: number) => Math.min(3_000, 250 * 2 ** attempt);

// AbortSignal.any() keeps a composite reachable from a process-lifetime parent.
// A fresh controller can be dropped with its listeners when the call ends.
const abortFrom = (parent: AbortSignal, child: AbortController) => {
	const onAbort = () => child.abort();
	parent.addEventListener('abort', onAbort, { once: true });
	if (parent.aborted) onAbort();
	return () => parent.removeEventListener('abort', onAbort);
};

export const createExecutionRecordingCoordinator = (
	options: ExecutionRecordingCoordinatorOptions,
): ExecutionRecordingCoordinator => {
	const environment = options.environment;
	const mode = resolveExecutionRecordingMode(options.recorderOptions);
	const nowMs = () => options.nowMs?.() ?? Date.now();
	const fetchFn = options.fetch ?? defaultIngestFetch();
	const instanceId = crypto.randomUUID();
	const startedAt = new Date();
	const redactKeys = copyRedactKeys(options.recorderOptions?.redactKeys);
	const serializers = createSerializerCache(options.recorderOptions);
	const cache = new Map<string, number>();
	const pending = new Map<string, PendingNotify>();
	const sessionsById = new Map<string, LocalSession>();
	const retainedById = new Map<string, LocalSession>();
	const completedSessionIds = new Set<string>();
	const recordings: SessionRecordingPayload[] = [];
	const capabilities = ['manual_sessions', 'settings_overrides'];
	let closed = false;
	let closing = false;
	let sessionsDirty = true;
	let sessionSnapshot: ReadonlyMap<string, SessionCaptureView> = new Map();
	let syncFlight: Promise<void> | undefined;
	let pollTimer: ReturnType<typeof setInterval> | undefined;
	let pollStartTimer: ReturnType<typeof setTimeout> | undefined;
	let pump: Promise<void> | undefined;
	let pumpAgain = false;
	let sendingKey: string | undefined;
	let recordingPump: Promise<void> | undefined;
	let notifyFailures = 0;
	let refreshFailures = 0;
	let lastFailureKind: SendBatchFailureKind | null = null;
	let pollAbort: AbortController | undefined;
	let notifyAbort: AbortController | undefined;
	let recordingAbort: AbortController | undefined;
	let cancelWork = new AbortController();

	const rememberFailure = (kind: SendBatchFailureKind) => {
		lastFailureKind = kind;
	};

	const dropExpiredCache = (atMs: number) => {
		for (const [key, expiresAt] of cache) {
			if (expiresAt <= atMs) cache.delete(key);
		}
	};

	const trimCache = () => {
		const atMs = nowMs();
		dropExpiredCache(atMs);
		while (cache.size > MAX_CACHE_ENTRIES) {
			const oldest = cache.keys().next().value;
			if (oldest === undefined) break;
			cache.delete(oldest);
		}
	};

	const peek = () => cache;

	const sessionView = (session: LocalSession): SessionCaptureView => ({
		sessionId: session.sessionId,
		expiresAtMs: session.expiresAtMs,
		serializer: session.serializer,
		redactKeys: session.redactKeys,
		excludeSources: session.excludeSources,
		maxCapturedCallsPerFunction: session.maxCapturedCallsPerFunction,
		maxExecutionHoldMs: session.maxExecutionHoldMs,
	});

	const sessionHasRoom = (session: LocalSession, atMs: number) =>
		session.admitted < session.requestedCount && session.expiresAtMs > atMs;

	const withinUploadGrace = (session: LocalSession, atMs: number) =>
		atMs <= session.expiresAtMs + UPLOAD_GRACE_MS;

	const pruneRetained = (atMs: number) => {
		for (const [id, session] of retainedById) {
			if (
				completedSessionIds.has(id) ||
				session.admitted >= session.requestedCount ||
				!withinUploadGrace(session, atMs)
			) {
				retainedById.delete(id);
			}
		}
		while (retainedById.size > MAX_RETAINED_SESSIONS) {
			let oldestId: string | undefined;
			let oldestExpires = Number.POSITIVE_INFINITY;
			for (const [id, session] of retainedById) {
				if (session.expiresAtMs < oldestExpires) {
					oldestExpires = session.expiresAtMs;
					oldestId = id;
				}
			}
			if (oldestId === undefined) break;
			retainedById.delete(oldestId);
		}
	};

	const rebuildSessionSnapshot = () => {
		const atMs = nowMs();
		const map = new Map<string, SessionCaptureView>();
		for (const session of sessionsById.values()) {
			if (!sessionHasRoom(session, atMs) || map.has(session.executionKey)) continue;
			map.set(session.executionKey, sessionView(session));
		}
		sessionSnapshot = map;
		sessionsDirty = false;
	};

	const markSessionsDirty = () => {
		sessionsDirty = true;
	};

	const notifySignal = () => {
		if (!notifyAbort || notifyAbort.signal.aborted) notifyAbort = new AbortController();
		return notifyAbort.signal;
	};

	const recordingSignal = () => {
		if (!recordingAbort || recordingAbort.signal.aborted) recordingAbort = new AbortController();
		return recordingAbort.signal;
	};

	const pollSignal = () => {
		if (!pollAbort || pollAbort.signal.aborted) pollAbort = new AbortController();
		return pollAbort.signal;
	};

	const wait = (ms: number, signal: AbortSignal) =>
		new Promise<void>((resolve) => {
			if (signal.aborted) {
				resolve();
				return;
			}
			const timer = setTimeout(() => {
				signal.removeEventListener('abort', onAbort);
				resolve();
			}, ms);
			timer.unref?.();
			const onAbort = () => {
				clearTimeout(timer);
				resolve();
			};
			signal.addEventListener('abort', onAbort, { once: true });
		});

	const joinUntil = async (work: Promise<void> | undefined, signal: AbortSignal) => {
		if (!work || signal.aborted) return;
		let onAbort: (() => void) | undefined;
		const aborted = new Promise<void>((resolve) => {
			onAbort = () => resolve();
			signal.addEventListener('abort', onAbort, { once: true });
		});
		try {
			await Promise.race([work, aborted]);
		} finally {
			if (onAbort) signal.removeEventListener('abort', onAbort);
		}
	};

	const interruptWork = () => {
		cancelWork.abort();
		cancelWork = new AbortController();
		notifyAbort?.abort();
		recordingAbort?.abort();
		pollAbort?.abort();
	};

	type EncodedRequest = Pick<
		Awaited<ReturnType<typeof encodeJsonRequestBodyAsync>>,
		'body' | 'gzip'
	>;

	const fetchEncoded = (url: string, encoded: EncodedRequest, requestSignal: AbortSignal) => {
		const headers: Record<string, string> = {
			Authorization: `Bearer ${options.ingestToken}`,
			'Content-Type': 'application/json',
			Accept: 'application/json',
		};
		if (encoded.gzip) headers['Content-Encoding'] = 'gzip';
		return fetchFn(url, {
			method: 'POST',
			headers,
			body: encoded.body,
			signal: requestSignal,
		});
	};

	const withRequestTimeout = async <T>(
		signal: AbortSignal,
		run: (requestSignal: AbortSignal) => Promise<T>,
	): Promise<T> => {
		const request = new AbortController();
		const timer = setTimeout(() => request.abort(), REQUEST_TIMEOUT_MS);
		timer.unref?.();
		const stopParent = abortFrom(signal, request);
		const stopCancel = abortFrom(cancelWork.signal, request);
		try {
			return await run(request.signal);
		} finally {
			clearTimeout(timer);
			stopParent();
			stopCancel();
		}
	};

	type JsonPayload = Record<string, unknown> | undefined;

	const postEncoded = async <TBody>(
		url: string,
		encoded: EncodedRequest,
		signal: AbortSignal,
		readBody: (response: Response) => Promise<TBody>,
	) =>
		withRequestTimeout(signal, async (requestSignal) => {
			const response = await fetchEncoded(url, encoded, requestSignal);
			const body = await readBody(response);
			return { response, body };
		});

	const postJson = async <TBody>(
		url: string,
		body: unknown,
		signal: AbortSignal,
		readBody: (response: Response) => Promise<TBody>,
	) => postEncoded(url, { body: JSON.stringify(body), gzip: false }, signal, readBody);

	const sendNotify = async (item: PendingNotify, signal: AbortSignal): Promise<boolean> => {
		if (item.expiresAtMs <= nowMs()) return true;
		for (let attempt = 0; attempt <= MAX_RETRIES; attempt++) {
			if (signal.aborted) return false;
			if (item.expiresAtMs <= nowMs()) return true;
			try {
				const { response, body: payload } = await postJson<JsonPayload>(
					options.activateUrl,
					{
						environment,
						execution_key: item.executionKey,
						activated_at: new Date(item.activatedAtMs).toISOString(),
						expires_at: new Date(item.expiresAtMs).toISOString(),
						duration_ms: Math.max(1, item.expiresAtMs - item.activatedAtMs),
					},
					signal,
					async (activateResponse) => {
						if (!activateResponse.ok) return undefined;
						try {
							return unwrapPayload(await activateResponse.json());
						} catch {
							return undefined;
						}
					},
				);
				if (response.ok) {
					const expiresAt = Date.parse(String(payload?.expires_at ?? ''));
					if (Number.isFinite(expiresAt) && expiresAt > nowMs()) {
						cache.set(item.executionKey, expiresAt);
					}
					return true;
				}
				const kind = classifyHttpFailure(response.status);
				rememberFailure(kind);
				if (kind === 'non_retryable_http') {
					notifyFailures++;
					return true;
				}
				if (attempt === MAX_RETRIES) {
					notifyFailures++;
					return false;
				}
				await wait(backoffMs(attempt), signal);
			} catch (error) {
				if (signal.aborted || (error instanceof Error && error.name === 'AbortError')) {
					rememberFailure('aborted');
					return false;
				}
				rememberFailure('network_error');
				if (attempt === MAX_RETRIES) {
					notifyFailures++;
					return false;
				}
				await wait(backoffMs(attempt), signal);
			}
		}
		return false;
	};

	const runPump = async (signal: AbortSignal) => {
		do {
			pumpAgain = false;
			const queued = new Set(pending.keys());
			for (const key of queued) {
				if (signal.aborted) return;
				const current = pending.get(key);
				if (!current) continue;
				sendingKey = key;
				const done = await sendNotify(current, signal);
				sendingKey = undefined;
				if (pending.get(key) !== current) pumpAgain = true;
				else if (done || !signal.aborted) pending.delete(key);
			}
			for (const key of pending.keys()) {
				if (!queued.has(key)) {
					pumpAgain = true;
					break;
				}
			}
		} while (pumpAgain && pending.size > 0 && !signal.aborted);
	};

	const drainNotifies = async (signal: AbortSignal) => {
		while (pending.size > 0 && !signal.aborted) {
			if (pump) {
				pumpAgain = true;
				await joinUntil(pump, signal);
				continue;
			}
			const running = runPump(signal);
			pump = running;
			try {
				await running;
			} finally {
				if (pump === running) pump = undefined;
			}
			break;
		}
	};

	const kickNotify = () => {
		if (closed || closing || pending.size === 0 || mode !== 'adaptive') return;
		void drainNotifies(notifySignal());
	};

	const applyCompletedSessionIds = (value: unknown) => {
		if (!Array.isArray(value)) return;
		for (const entry of value) {
			const sessionId = trimmed(entry);
			if (!sessionId) continue;
			completedSessionIds.add(sessionId);
			sessionsById.delete(sessionId);
			retainedById.delete(sessionId);
		}
		markSessionsDirty();
	};

	const applySessions = (entries: unknown) => {
		if (!Array.isArray(entries)) return;
		const atMs = nowMs();
		const next = new Map<string, LocalSession>();
		for (const entry of entries) {
			if (!isRecord(entry)) continue;
			const sessionId = trimmed(entry.id);
			const executionKeyValue = trimmed(entry.execution_key);
			const status = trimmed(entry.status);
			const expiresAtMs = Date.parse(String(entry.expires_at ?? ''));
			const requestedCount =
				typeof entry.requested_count === 'number' && Number.isFinite(entry.requested_count)
					? Math.round(entry.requested_count)
					: 0;
			if (!sessionId || !executionKeyValue || status !== 'active') continue;
			if (completedSessionIds.has(sessionId)) continue;
			if (!Number.isFinite(expiresAtMs) || expiresAtMs <= atMs || requestedCount < 1) continue;
			const existing = sessionsById.get(sessionId) ?? retainedById.get(sessionId);
			const overrides = parseSessionSettings(entry.overrides);
			next.set(sessionId, {
				sessionId,
				executionKey: executionKeyValue,
				expiresAtMs,
				requestedCount,
				admitted: existing?.admitted ?? 0,
				serializer: serializers.serializerFor(overrides),
				redactKeys: overrides?.redactKeys,
				excludeSources: overrides?.excludeSources,
				maxCapturedCallsPerFunction: overrides?.maxCapturedCallsPerFunction,
				maxExecutionHoldMs: overrides?.maxExecutionHoldMs,
			});
		}
		for (const [id, existing] of sessionsById) {
			if (next.has(id) || completedSessionIds.has(id)) continue;
			if (existing.expiresAtMs > atMs) continue;
			if (existing.admitted >= existing.requestedCount) continue;
			if (!withinUploadGrace(existing, atMs)) continue;
			retainedById.set(id, existing);
		}
		for (const id of [...retainedById.keys()]) {
			if (next.has(id) || completedSessionIds.has(id)) retainedById.delete(id);
		}
		sessionsById.clear();
		for (const [id, session] of next) sessionsById.set(id, session);
		pruneRetained(atMs);
		markSessionsDirty();
	};

	const applyActivations = (activations: unknown) => {
		if (!Array.isArray(activations)) return;
		const atMs = nowMs();
		const seen = new Set<string>();
		for (const entry of activations) {
			if (!isRecord(entry)) continue;
			const key = trimmed(entry.execution_key);
			const expiresAt = Date.parse(String(entry.expires_at ?? ''));
			if (!key || !Number.isFinite(expiresAt) || expiresAt <= atMs) continue;
			cache.set(key, expiresAt);
			seen.add(key);
		}
		trimCache();
		for (const key of seen) pending.delete(key);
	};

	const syncOnce = async (signal: AbortSignal) => {
		if (closed) return;
		try {
			const { response, body: payload } = await postJson<JsonPayload>(
				options.syncUrl,
				{
					environment,
					instance: {
						id: instanceId,
						sdk_name: options.sdkName,
						sdk_version: options.sdkVersion,
						release: options.release,
						pid: process.pid,
						started_at: startedAt.toISOString(),
						reported_mode: mode,
						reported_settings: reportedRecorderSettings(options.recorderOptions),
						capabilities,
					},
				},
				signal,
				async (syncResponse) => {
					if (!syncResponse.ok) return undefined;
					return unwrapPayload(await syncResponse.json());
				},
			);
			if (!response.ok) {
				rememberFailure(classifyHttpFailure(response.status));
				refreshFailures++;
				return;
			}
			applyActivations(payload?.activations);
			applySessions(payload?.sessions);
		} catch (error) {
			if (signal.aborted || (error instanceof Error && error.name === 'AbortError')) {
				rememberFailure('aborted');
			} else {
				rememberFailure('network_error');
			}
			refreshFailures++;
		}
	};

	const runSyncOnce = async (signal: AbortSignal) => {
		if (syncFlight) {
			await joinUntil(syncFlight, signal);
			return;
		}
		const running = syncOnce(signal);
		const flight = running.finally(() => {
			if (syncFlight === flight) syncFlight = undefined;
		});
		syncFlight = flight;
		await joinUntil(flight, signal);
	};

	const sendRecordings = async (batch: SessionRecordingPayload[], signal: AbortSignal) => {
		const followed = new AbortController();
		const stopParent = abortFrom(signal, followed);
		const stopCancel = abortFrom(cancelWork.signal, followed);
		const combined = followed.signal;
		try {
			if (combined.aborted) return false;
			let encoded: Awaited<ReturnType<typeof encodeJsonRequestBodyAsync>>;
			try {
				encoded = await encodeJsonRequestBodyAsync(
					{
						instance_id: instanceId,
						recordings: batch.map((item) => ({
							session_id: item.sessionId,
							execution_id: item.executionId,
							outcome: item.outcome,
							runtime_state: item.runtimeState,
							release: options.release,
							redact_keys: copyRedactKeys([
								...(redactKeys ?? []),
								...(item.redactKeys ?? []),
							])?.slice(0, MAX_REDACT_KEYS),
						})),
					},
					undefined,
					combined,
				);
			} catch (error) {
				if (combined.aborted || (error instanceof Error && error.name === 'AbortError')) {
					rememberFailure('aborted');
					return false;
				}
				rememberFailure('network_error');
				return false;
			}
			for (let attempt = 0; attempt <= MAX_RETRIES; attempt++) {
				if (combined.aborted) return false;
				try {
					const { response, body } = await postEncoded<JsonPayload>(
						options.recordingsUrl,
						encoded,
						combined,
						async (uploadResponse) => {
							if (!uploadResponse.ok) return undefined;
							try {
								return unwrapPayload(await uploadResponse.json());
							} catch {
								return undefined;
							}
						},
					);
					if (response.ok) {
						applyCompletedSessionIds(body?.completed_session_ids);
						return true;
					}
					const kind = classifyHttpFailure(response.status);
					rememberFailure(kind);
					if (kind === 'non_retryable_http') return true;
					if (attempt === MAX_RETRIES) return false;
					await wait(backoffMs(attempt), combined);
				} catch (error) {
					if (combined.aborted || (error instanceof Error && error.name === 'AbortError')) {
						rememberFailure('aborted');
						return false;
					}
					rememberFailure('network_error');
					if (attempt === MAX_RETRIES) return false;
					await wait(backoffMs(attempt), combined);
				}
			}
			return false;
		} finally {
			stopParent();
			stopCancel();
		}
	};

	const drainRecordings = async (signal: AbortSignal) => {
		while (recordings.length > 0 && !signal.aborted) {
			const batch = recordings.splice(0, 8);
			const ok = await sendRecordings(batch, signal);
			if (!ok) {
				recordings.unshift(...batch);
				break;
			}
		}
	};

	const kickRecordings = () => {
		if (closed || closing || recordings.length === 0) return;
		if (recordingPump) return;
		const running = drainRecordings(recordingSignal());
		recordingPump = running;
		void running.finally(() => {
			if (recordingPump === running) recordingPump = undefined;
			if (recordings.length > 0) kickRecordings();
		});
	};

	const activate = (metadata: ExecutionMetadata, window: AdaptiveActivationWindow) => {
		if (closed || mode !== 'adaptive') return;
		const key = executionTypeKey(metadata);
		if (!key) return;
		const atMs = nowMs();
		const existing = cache.get(key);
		if (existing !== undefined && existing > atMs) return;
		cache.set(key, window.expiresAtMs);
		trimCache();
		if (window.expiresAtMs <= atMs) return;
		if (pending.size >= MAX_PENDING_NOTIFIES && !pending.has(key)) {
			for (const oldest of pending.keys()) {
				if (oldest !== sendingKey) {
					pending.delete(oldest);
					break;
				}
			}
		}
		pending.set(key, { executionKey: key, ...window });
		kickNotify();
	};

	const peekSessions = (): ReadonlyMap<string, SessionCaptureView> => {
		if (sessionsDirty) rebuildSessionSnapshot();
		else {
			const atMs = nowMs();
			for (const session of sessionSnapshot.values()) {
				if (session.expiresAtMs <= atMs) {
					rebuildSessionSnapshot();
					break;
				}
			}
		}
		return sessionSnapshot;
	};

	const consumeSession = (
		executionKeyValue: string,
		sessionId?: string,
	): SessionCaptureView | undefined => {
		const atMs = nowMs();
		pruneRetained(atMs);
		const candidates = [...sessionsById.values(), ...retainedById.values()];
		for (const session of candidates) {
			if (session.executionKey !== executionKeyValue) continue;
			if (sessionId !== undefined && session.sessionId !== sessionId) continue;
			if (session.admitted >= session.requestedCount) continue;
			if (!withinUploadGrace(session, atMs)) continue;
			session.admitted += 1;
			if (session.admitted >= session.requestedCount) retainedById.delete(session.sessionId);
			markSessionsDirty();
			return sessionView(session);
		}
		return undefined;
	};

	const enqueueRecording = (payload: SessionRecordingPayload) => {
		if (closed || closing) return;
		recordings.push(payload);
		kickRecordings();
	};

	const interval = options.pollIntervalMs ?? DEFAULT_POLL_INTERVAL_MS;
	const jitterMax = Math.max(0, options.pollJitterMs ?? MAX_POLL_JITTER_MS);
	const delay = interval + Math.floor(Math.random() * jitterMax);
	pollStartTimer = setTimeout(() => {
		pollStartTimer = undefined;
		if (closed || closing) return;
		void runSyncOnce(pollSignal());
		pollTimer = setInterval(() => {
			if (closed || closing) return;
			void runSyncOnce(pollSignal());
		}, interval);
		pollTimer.unref?.();
	}, delay);
	pollStartTimer.unref?.();

	const stopTimers = () => {
		if (pollStartTimer) {
			clearTimeout(pollStartTimer);
			pollStartTimer = undefined;
		}
		if (pollTimer) {
			clearInterval(pollTimer);
			pollTimer = undefined;
		}
	};

	return {
		peek,
		activate,
		peekSessions,
		consumeSession,
		enqueueRecording,
		getStats: () => ({
			adaptiveNotifyFailures: notifyFailures,
			adaptiveRefreshFailures: refreshFailures,
			lastAdaptiveFailureKind: lastFailureKind,
		}),
		flush: async (timeoutMs = 2_000) => {
			if (closed || closing) return;
			const flushAbort = new AbortController();
			const onAbort = () => interruptWork();
			flushAbort.signal.addEventListener('abort', onAbort, { once: true });
			const timer = setTimeout(() => flushAbort.abort(), Math.max(0, timeoutMs));
			try {
				await runSyncOnce(flushAbort.signal);
				if (!flushAbort.signal.aborted) await drainNotifies(flushAbort.signal);
				await joinUntil(recordingPump, flushAbort.signal);
				if (!flushAbort.signal.aborted) await drainRecordings(flushAbort.signal);
			} finally {
				clearTimeout(timer);
				flushAbort.signal.removeEventListener('abort', onAbort);
			}
		},
		close: async () => {
			if (closed || closing) return;
			closing = true;
			stopTimers();
			const deadline = new AbortController();
			const timer = setTimeout(() => {
				deadline.abort();
				interruptWork();
			}, 2_000);
			try {
				await runSyncOnce(deadline.signal);
				if (!deadline.signal.aborted) await drainNotifies(deadline.signal);
				await joinUntil(recordingPump, deadline.signal);
				if (!deadline.signal.aborted) await drainRecordings(deadline.signal);
			} finally {
				clearTimeout(timer);
				closed = true;
				interruptWork();
				pending.clear();
				retainedById.clear();
			}
		},
	};
};
