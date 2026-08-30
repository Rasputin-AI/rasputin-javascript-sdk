declare module '@rasputin-ai/node' {
	import type { RasputinClient, RasputinOptions } from '@rasputin-ai/core';

	type RasputinExecution = {
		run: <T>(
			metadata: { kind: 'http' | 'serverless' | 'job' | 'scheduled' | 'custom'; name?: string },
			callback: () => T,
		) => T;
		trace: <TArgs extends unknown[], TResult>(
			functionId: string,
			fn: (...args: TArgs) => TResult,
		) => (...args: TArgs) => TResult;
		getErrorState: (error: unknown) => unknown;
	};

	export function RasputinInit(
		options: RasputinOptions,
	): RasputinClient & { execution: RasputinExecution };
}

declare module '@rasputin-ai/core' {
	export type RasputinOptions = {
		projectApiKey: string;
		environment: string;
		release: string;
		enabled?: boolean;
		apiUrl?: string;
		repoRoot?: string;
		moduleUrl?: string;
		sourceRoot?: string;
		sourceRoots?: Record<string, string>;
		logSuccess?: boolean;
	};

	export type RasputinClient = {
		captureException: (error: unknown, context?: { runtimeState?: unknown }) => void;
		flush: (timeoutMs?: number) => Promise<void>;
		close: () => Promise<void>;
		verifyConfiguration: () => Promise<unknown>;
	};
}

declare const process: {
	env: Record<string, string | undefined>;
	exit: (code?: number) => never;
};
