import type { TransportFetch } from '@rasputin-ai/core';
import type { EncodedFunctionMetricsUpload } from './encode-function-metrics-upload';

export type FunctionMetricsSendResult =
	| { outcome: 'ok' }
	| { outcome: 'retry'; waitMs: number }
	| { outcome: 'terminal'; status: number | null; halt: boolean }
	| { outcome: 'aborted' };

const REQUEST_TIMEOUT_MS = 20_000;

const abortError = () => Object.assign(new Error('aborted'), { name: 'AbortError' });

const retryAfterMs = (response: Response): number | null => {
	const header = response.headers.get('retry-after');
	if (!header) return null;
	const seconds = Number(header);
	if (Number.isFinite(seconds)) return Math.max(0, seconds * 1000);
	const date = Date.parse(header);
	return Number.isFinite(date) ? Math.max(0, date - Date.now()) : null;
};

const backoffMs = (attempt: number, random: () => number): number => {
	const base = Math.min(30_000, 500 * 2 ** attempt);
	return Math.floor(base * (0.5 + random()));
};

const fetchUntilAborted = (
	fetchFn: TransportFetch,
	url: string,
	init: RequestInit & { signal: AbortSignal },
): Promise<Response> =>
	new Promise((resolve, reject) => {
		const onAbort = () => reject(abortError());
		init.signal.addEventListener('abort', onAbort, { once: true });
		if (init.signal.aborted) {
			init.signal.removeEventListener('abort', onAbort);
			reject(abortError());
			return;
		}
		void fetchFn(url, init).then(
			(value) => {
				init.signal.removeEventListener('abort', onAbort);
				resolve(value);
			},
			(error) => {
				init.signal.removeEventListener('abort', onAbort);
				reject(error);
			},
		);
	});

export const sendFunctionMetricsBatch = async (input: {
	url: string;
	ingestToken: string;
	upload: EncodedFunctionMetricsUpload;
	fetch: TransportFetch;
	signal: AbortSignal;
	attempt: number;
	random?: () => number;
	nowMs?: () => number;
}): Promise<FunctionMetricsSendResult> => {
	if (input.signal.aborted) return { outcome: 'aborted' };
	const nowMs = input.nowMs ?? Date.now;
	if (input.upload.expiresAtMs <= nowMs())
		return { outcome: 'terminal', status: null, halt: false };

	const request = new AbortController();
	const timer = setTimeout(() => request.abort(), REQUEST_TIMEOUT_MS);
	timer.unref?.();
	const onParentAbort = () => request.abort();
	input.signal.addEventListener('abort', onParentAbort, { once: true });
	if (input.signal.aborted) request.abort();

	const headers: Record<string, string> = {
		Authorization: `Bearer ${input.ingestToken}`,
		'Content-Type': 'application/json',
		Accept: 'application/json',
	};

	if (input.upload.gzip) headers['Content-Encoding'] = 'gzip';

	try {
		const response = await fetchUntilAborted(input.fetch, input.url, {
			method: 'POST',
			headers,
			body: input.upload.body,
			signal: request.signal,
		});

		if (response.ok) return { outcome: 'ok' };

		if (response.status === 429) {
			return {
				outcome: 'retry',
				waitMs: retryAfterMs(response) ?? backoffMs(input.attempt, input.random ?? Math.random),
			};
		}

		if (response.status === 401 || response.status === 403 || response.status === 404) {
			return { outcome: 'terminal', status: response.status, halt: true };
		}

		if (response.status >= 400 && response.status < 500) {
			return { outcome: 'terminal', status: response.status, halt: false };
		}

		return {
			outcome: 'retry',
			waitMs: backoffMs(input.attempt, input.random ?? Math.random),
		};
	} catch {
		if (input.signal.aborted) return { outcome: 'aborted' };
		return { outcome: 'retry', waitMs: backoffMs(input.attempt, input.random ?? Math.random) };
	} finally {
		clearTimeout(timer);
		input.signal.removeEventListener('abort', onParentAbort);
	}
};
