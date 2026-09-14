export type BrowserIngestEvent = {
	type: string;
	message: string;
	stack_frames: Array<{
		filename: string;
		function?: string;
		lineno?: number;
		colno?: number;
		in_app: boolean;
	}>;
	code?: string | null;
	occurred_at: string;
	environment: string;
	origin: 'client';
	resolution?: 'exact' | 'partial' | 'none';
	/** Source/deployment revision, usually a Git SHA. Not the compilation identity. */
	release: string;
	runtime_state?: BrowserIngestRuntimeState;
};

export type BrowserIngestRuntimeState = {
	version: 4;
	captureProfile: {
		source: 'automatic' | 'manual' | 'scope-only';
		functionBoundaries: 'full' | 'partial' | 'none';
		functionValues: 'full' | 'selective' | 'none';
		timings: 'full' | 'partial' | 'none';
	};
	executionId: string;
	startedAt?: string;
	durationMs?: number;
	execution: {
		kind: 'interaction' | 'detached' | 'http' | 'serverless' | 'job' | 'scheduled' | 'custom';
		name?: string;
		eventType?: string;
	};
	functions: Array<{
		functionId: string;
		name: string;
		source?: {
			packageRelativePath: string;
			packageName?: string;
			line?: number;
			column?: number;
		};
		moduleIndex?: number;
		planIndex?: number;
		siteIndex?: number;
	}>;
	events: Array<Record<string, unknown> & { type: string }>;
	truncated?: { eventsDropped: number };
	capture?: {
		completeness: 'partial' | 'unavailable';
		reason: string;
		valuesDropped?: number;
		eventsDropped?: number;
	};
	/** Exact browser compilation identity. Namespace for compact moduleIndex.planIndex. */
	buildId?: string;
	historyLinks?: Array<{
		executionId: string;
		relationship: 'observed-write' | 'last-observed-write' | 'inferred';
		key?: string;
	}>;
	notes?: string[];
	browser?: {
		/** Same compilation identity as runtime_state.buildId. */
		buildId?: string;
		degradation?: 'normal' | 'values-off' | 'helpers-sparse';
	};
};
