/**
 * Portable server-runtime contract for framework integrations.
 *
 * Frameworks own request lifecycle and metadata. Runtimes own isolation,
 * recording, transport, and platform process behavior. This file must stay
 * free of framework types so Bun, Deno, and Cloudflare can satisfy it later.
 */
import type {
	ErrorObservation,
	RuntimeExecutionState,
	RuntimeStateUnavailable,
} from '@rasputin-ai/core';

export const unusedErrorObservation = (): ErrorObservation => Object.freeze(Object.create(null));

export type ServerRuntimeRequest = {
	method: string;
	route?: string;
};

export type ServerRuntimeScope = {
	run: <T>(callback: () => T) => T;
	observeError: (error: unknown) => ErrorObservation;
	finish: (metadata?: { status?: number }) => void;
};

export type ServerRuntimeCaptureContext = {
	request?: {
		method?: string;
		route?: string;
		status?: number;
	};
	observation?: ErrorObservation;
	runtimeState?: RuntimeExecutionState | RuntimeStateUnavailable;
};

export type ServerRuntimeStartContext = {
	/**
	 * When false, install nothing that sends ingest, announces a deploy,
	 * or records production executions. Build analysis and prerender use this.
	 */
	capture: boolean;
};

export type ServerRuntime = {
	start: (context: ServerRuntimeStartContext) => void;
	createRequestScope: (request: ServerRuntimeRequest) => ServerRuntimeScope;
	captureException: (error: unknown, context?: ServerRuntimeCaptureContext) => void;
	flush: (timeoutMs?: number) => Promise<void>;
	close: () => Promise<void>;
};
