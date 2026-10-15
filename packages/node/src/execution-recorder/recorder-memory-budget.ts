/**
 * Per-execution limits are insufficient when many requests overlap. This process-wide estimator
 * bounds recorder-owned live memory and degrades snapshots explicitly under pressure so an error can
 * still be reported without risking an application OOM. Telemetry completeness is intentionally
 * sacrificed before application health.
 */
type FrozenCapture = {
	value: unknown;
	estimatedBytes: number;
};

const EXECUTION_BASE_ESTIMATED_BYTES = 1_024;
const SUMMARY_EVENT_BASE_ESTIMATED_BYTES = 256;
const VALUE_HEAP_ESTIMATE_MULTIPLIER = 2;
const MEMORY_BUDGET_VALUE_MARKER = {
	__rasputin_type: 'omitted',
	__reason: 'process_memory_budget',
} as const;

type CaptureMode = 'full' | 'structure-only' | 'metadata-only';

export type RecorderMemoryAllocation = {
	mode: CaptureMode;
	estimatedBytes: number;
	released: boolean;
	underPressure: boolean;
	valuesDropped: number;
	eventsDropped: number;
};

export type RecorderMemoryStats = {
	activeEstimatedBytes: number;
	peakActiveEstimatedBytes: number;
	memoryPressureExecutions: number;
	memoryPressureDegradations: number;
	valuesDroppedByMemoryBudget: number;
	eventsDroppedByMemoryBudget: number;
};

export class RecorderMemoryBudget {
	private activeEstimatedBytes = 0;
	private readonly stats: RecorderMemoryStats = {
		activeEstimatedBytes: 0,
		peakActiveEstimatedBytes: 0,
		memoryPressureExecutions: 0,
		memoryPressureDegradations: 0,
		valuesDroppedByMemoryBudget: 0,
		eventsDroppedByMemoryBudget: 0,
	};

	constructor(
		private readonly maximumBytes: number,
		private readonly maximumSerializedValueBytes: number,
	) {}

	startExecution(): RecorderMemoryAllocation {
		const allocation: RecorderMemoryAllocation = {
			mode: 'full',
			estimatedBytes: 0,
			released: false,
			underPressure: false,
			valuesDropped: 0,
			eventsDropped: 0,
		};

		/*
		 * Per-execution limits cannot protect a process when hundreds of bounded requests overlap.
		 * This process-wide estimate prevents recorder-owned state from causing an OOM. Under
		 * pressure, values and then call events may be omitted before data reaches Rasputin, while
		 * the exception and execution metadata remain available and the snapshot is marked partial.
		 * Application health therefore wins over telemetry completeness by design.
		 */
		if (!this.reserve(allocation, EXECUTION_BASE_ESTIMATED_BYTES)) {
			this.markPressure(allocation, 'metadata-only');
		}

		return allocation;
	}

	captureValue(
		allocation: RecorderMemoryAllocation,
		value: unknown,
		freeze: (value: unknown) => FrozenCapture,
	): unknown {
		if (allocation.released) {
			this.dropValues(allocation, 1);
			return MEMORY_BUDGET_VALUE_MARKER;
		}
		if (allocation.mode !== 'full') {
			this.dropValues(allocation, 1);
			return MEMORY_BUDGET_VALUE_MARKER;
		}

		const maximumEstimate = this.maximumSerializedValueBytes * VALUE_HEAP_ESTIMATE_MULTIPLIER;
		if (this.activeEstimatedBytes + maximumEstimate > this.maximumBytes) {
			this.markPressure(allocation, 'structure-only');
			this.dropValues(allocation, 1);
			return MEMORY_BUDGET_VALUE_MARKER;
		}

		const frozen = freeze(value);
		if (!this.reserve(allocation, frozen.estimatedBytes * VALUE_HEAP_ESTIMATE_MULTIPLIER)) {
			this.markPressure(allocation, 'structure-only');
			this.dropValues(allocation, 1);
			return MEMORY_BUDGET_VALUE_MARKER;
		}

		return frozen.value;
	}

	reserveCall(allocation: RecorderMemoryAllocation, estimatedBytes: number): boolean {
		if (allocation.mode === 'metadata-only') {
			this.dropEvents(allocation, 2);
			return false;
		}

		if (this.reserve(allocation, estimatedBytes)) return true;

		this.markPressure(allocation, 'metadata-only');
		this.dropEvents(allocation, 2);
		return false;
	}

	reserveStandaloneEvent(allocation: RecorderMemoryAllocation): boolean {
		if (allocation.mode === 'metadata-only') {
			this.dropEvents(allocation, 1);
			return false;
		}

		if (this.reserve(allocation, SUMMARY_EVENT_BASE_ESTIMATED_BYTES)) return true;

		this.markPressure(allocation, 'metadata-only');
		this.dropEvents(allocation, 1);
		return false;
	}

	reserveStorage(allocation: RecorderMemoryAllocation, bytes: number): boolean {
		if (allocation.released || allocation.mode === 'metadata-only') return false;
		if (this.reserve(allocation, bytes)) return true;
		this.markPressure(allocation, 'metadata-only');
		return false;
	}

	releaseStorage(allocation: RecorderMemoryAllocation, bytes: number) {
		if (allocation.released) return;
		const boundedBytes = Math.max(0, Math.ceil(bytes));
		allocation.estimatedBytes = Math.max(0, allocation.estimatedBytes - boundedBytes);
		this.activeEstimatedBytes = Math.max(0, this.activeEstimatedBytes - boundedBytes);
		this.stats.activeEstimatedBytes = this.activeEstimatedBytes;
	}

	release(allocation: RecorderMemoryAllocation) {
		if (allocation.released) return;

		allocation.released = true;
		this.activeEstimatedBytes = Math.max(0, this.activeEstimatedBytes - allocation.estimatedBytes);
		this.stats.activeEstimatedBytes = this.activeEstimatedBytes;
	}

	getStats(): RecorderMemoryStats {
		return { ...this.stats };
	}

	private reserve(allocation: RecorderMemoryAllocation, bytes: number): boolean {
		if (allocation.released) return false;
		const boundedBytes = Math.max(0, Math.ceil(bytes));
		if (this.activeEstimatedBytes + boundedBytes > this.maximumBytes) return false;

		this.activeEstimatedBytes += boundedBytes;
		allocation.estimatedBytes += boundedBytes;
		this.stats.activeEstimatedBytes = this.activeEstimatedBytes;
		this.stats.peakActiveEstimatedBytes = Math.max(
			this.stats.peakActiveEstimatedBytes,
			this.activeEstimatedBytes,
		);
		return true;
	}

	private markPressure(allocation: RecorderMemoryAllocation, mode: Exclude<CaptureMode, 'full'>) {
		if (!allocation.underPressure) {
			allocation.underPressure = true;
			this.stats.memoryPressureExecutions++;
		}
		if (
			allocation.mode === mode ||
			(allocation.mode === 'metadata-only' && mode === 'structure-only')
		) {
			return;
		}

		allocation.mode = mode;
		this.stats.memoryPressureDegradations++;
	}

	private dropValues(allocation: RecorderMemoryAllocation, count: number) {
		allocation.valuesDropped += count;
		this.stats.valuesDroppedByMemoryBudget += count;
	}

	private dropEvents(allocation: RecorderMemoryAllocation, count: number) {
		allocation.eventsDropped += count;
		this.stats.eventsDroppedByMemoryBudget += count;
	}
}
