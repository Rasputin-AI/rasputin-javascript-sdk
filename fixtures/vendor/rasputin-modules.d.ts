declare module '@rasputin-ai/node' {
	import type { RasputinClient, RasputinOptions } from '@rasputin-ai/core';

	type ExecutionScope = {
		run: <T>(callback: () => T) => T;
		observeError: (error: unknown) => object;
		finish: (metadata?: { kind?: string; name?: string }) => void;
		captureInput: (value: unknown) => void;
	};

	type RasputinExecution = {
		createScope: (metadata: {
			kind: 'http' | 'serverless' | 'job' | 'scheduled' | 'custom';
			name?: string;
		}) => ExecutionScope;
		trace: <TArgs extends unknown[], TResult>(
			functionId: string,
			fn: (...args: TArgs) => TResult,
		) => (...args: TArgs) => TResult;
		getStats: () => unknown;
	};

	export function RasputinInit(
		options: RasputinOptions & {
			executionRecorder?: { alwaysCaptureValues?: boolean };
		},
	): RasputinClient & { execution: RasputinExecution };
}

declare module '@rasputin-ai/core' {
	export type RasputinOptions = {
		dsn: string;
		projectApiKey: string;
		environment: 'local' | 'staging' | 'production';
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
		captureException: (
			error: unknown,
			context?: { runtimeState?: unknown; observation?: object },
		) => void;
		flush: (timeoutMs?: number) => Promise<void>;
		close: () => Promise<void>;
		verifyConfiguration: () => Promise<unknown>;
	};
}

declare const process: {
	env: Record<string, string | undefined>;
	exit: (code?: number) => never;
};
