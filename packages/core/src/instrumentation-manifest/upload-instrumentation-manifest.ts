import { fingerprintInstrumentationManifestUpload } from '../derivation/fingerprint-instrumentation-manifest-upload';
import { encodeJsonRequestBody } from '../transport/encode-json-request-body';
import { defaultIngestFetch } from '../transport/node-http-fetch';
import type { TransportFetch } from '../transport/transport-types';
import type {
	InstrumentationManifestContent,
	SourceVerification,
} from './instrumentation-manifest-types';
import {
	payloadOf,
	readSourceVerification,
	unavailableSourceVerification,
} from './read-source-verification';

type Preflight =
	| { kind: 'stored'; verification: SourceVerification }
	| { kind: 'upload'; uploadToken: string }
	| { kind: 'in_progress'; retryAfterMs: number }
	| { kind: 'unsupported' }
	| { kind: 'failed' };

const PREFLIGHT_RETRY_AFTER_MAX_MS = 5_000;
const PREFLIGHT_RETRY_AFTER_DEFAULT_MS = 1_000;

// Keep in lockstep with the API INSTRUMENTATION_MANIFEST_UPLOAD_RESERVATION_MS.
export const INSTRUMENTATION_MANIFEST_UPLOAD_RESERVATION_MS = 30_000;
export const PREFLIGHT_MAX_WAIT_MS =
	INSTRUMENTATION_MANIFEST_UPLOAD_RESERVATION_MS + PREFLIGHT_RETRY_AFTER_MAX_MS;

type UploadInstrumentationManifestOptions = {
	url: string;
	projectApiKey: string;
	release: string;
	manifest: InstrumentationManifestContent;
	fetch?: TransportFetch;
	signal?: AbortSignal;
};

type UploadResult = { ok: true; verification: SourceVerification } | { ok: false };

const abortError = () => {
	const error = new Error('The operation was aborted');
	error.name = 'AbortError';
	return error;
};

const abortAfter = (ms: number, parent?: AbortSignal) => {
	const controller = new AbortController();
	const timer = setTimeout(() => controller.abort(), ms);

	const onParentAbort = () => {
		controller.abort();
	};

	const stop = () => {
		clearTimeout(timer);
		parent?.removeEventListener('abort', onParentAbort);
	};

	if (parent?.aborted) {
		controller.abort();
		stop();
		return { signal: controller.signal, stop };
	}

	parent?.addEventListener('abort', onParentAbort, { once: true });
	return { signal: controller.signal, stop };
};

const wait = (ms: number, signal: AbortSignal) =>
	new Promise<void>((resolve, reject) => {
		if (signal.aborted) {
			reject(abortError());
			return;
		}

		const timer = setTimeout(() => {
			signal.removeEventListener('abort', onAbort);
			resolve();
		}, ms);

		const onAbort = () => {
			clearTimeout(timer);
			reject(abortError());
		};

		signal.addEventListener('abort', onAbort, { once: true });
	});

const jsonHeaders = (projectApiKey: string, gzip: boolean) => ({
	Authorization: `Bearer ${projectApiKey}`,
	'Content-Type': 'application/json',
	Accept: 'application/json',
	...(gzip ? { 'Content-Encoding': 'gzip' } : {}),
});

const preflightUrlOf = (url: string) => `${url.replace(/\/+$/, '')}/preflight`;

const readPreflight = (status: number, body: unknown): Preflight => {
	if (status === 404 || status === 405) return { kind: 'unsupported' };
	if (status < 200 || status >= 300) return { kind: 'failed' };
	const payload = payloadOf(body);
	if (!payload) return { kind: 'unsupported' };
	if (payload.outcome === 'stored') {
		return {
			kind: 'stored',
			verification: readSourceVerification(payload.verification) ?? unavailableSourceVerification(),
		};
	}
	if (
		payload.outcome === 'upload' &&
		typeof payload.uploadToken === 'string' &&
		payload.uploadToken
	) {
		return { kind: 'upload', uploadToken: payload.uploadToken };
	}
	if (payload.outcome === 'in_progress') {
		const retryAfterMs =
			typeof payload.retryAfterMs === 'number' && Number.isFinite(payload.retryAfterMs)
				? payload.retryAfterMs
				: PREFLIGHT_RETRY_AFTER_DEFAULT_MS;
		return {
			kind: 'in_progress',
			retryAfterMs: Math.min(Math.max(retryAfterMs, 1), PREFLIGHT_RETRY_AFTER_MAX_MS),
		};
	}
	return { kind: 'unsupported' };
};

/**
 * Fire-and-forget merge of static source metadata for this release.
 * Never throws — init and capture must not wait on this HTTP call.
 */
export const uploadInstrumentationManifest = async (
	options: UploadInstrumentationManifestOptions,
): Promise<UploadResult> => {
	const release = options.release.trim();
	if (!release) return { ok: false };
	const fetchFn = options.fetch ?? defaultIngestFetch();
	const fingerprint = fingerprintInstrumentationManifestUpload(options.manifest);
	const { signal, stop } = abortAfter(PREFLIGHT_MAX_WAIT_MS, options.signal);

	const postManifest = async (uploadToken: string): Promise<UploadResult | { ok: 'conflict' }> => {
		const encoded = encodeJsonRequestBody({
			release,
			manifest: options.manifest,
			fingerprint,
			uploadToken,
		});

		const response = await fetchFn(options.url, {
			method: 'POST',
			headers: jsonHeaders(options.projectApiKey, encoded.gzip),
			body: encoded.body,
			signal,
		});

		if (response.status === 409) return { ok: 'conflict' };
		if (!response.ok) return { ok: false };

		const verification = readSourceVerification(payloadOf(await response.json())?.verification);
		return verification ? { ok: true, verification } : { ok: false };
	};

	try {
		while (!signal.aborted) {
			const encoded = encodeJsonRequestBody({ release, fingerprint });

			const response = await fetchFn(preflightUrlOf(options.url), {
				method: 'POST',
				headers: jsonHeaders(options.projectApiKey, encoded.gzip),
				body: encoded.body,
				signal,
			});

			let body: unknown = null;
			try {
				body = await response.json();
			} catch {
				body = null;
			}

			const preflight = readPreflight(response.status, body);

			if (preflight.kind === 'stored') {
				return { ok: true, verification: preflight.verification };
			}

			if (preflight.kind === 'unsupported' || preflight.kind === 'failed') {
				return { ok: false };
			}

			if (preflight.kind === 'in_progress') {
				await wait(preflight.retryAfterMs, signal);
				continue;
			}

			const uploaded = await postManifest(preflight.uploadToken);
			if (uploaded.ok === 'conflict') continue;

			return uploaded;
		}
		return { ok: false };
	} catch {
		return { ok: false };
	} finally {
		stop();
	}
};
