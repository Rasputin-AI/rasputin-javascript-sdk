/**
 * Successful requests must not allocate one JavaScript object per enter/exit. This structure-of-arrays
 * journal keeps fixed fields in typed arrays and materializes public events only when error state is
 * requested. Pooled storage is bounded and drops every application-value reference before reuse.
 */
import type { RuntimeExecutionEvent, RuntimeFunctionDefinition } from '@rasputin-ai/core';
import type { PreparedFunctionPlan } from './function-plan';

const KIND_ENTER = 1;
export const KIND_EXIT = 2;
export const KIND_THROW = 3;
const KIND_SUPPRESSED = 4;

/** Journal payload meaning arguments or a return value were not captured. */
export const ARGS_OMITTED = Symbol('rasputin.argsOmitted');

const SESSION_CAPTURE_ID = '__rasputin_session_capture';
const ORDINARY_VALUE = '__rasputin_ordinary_value';

export type JournalRuntimeEvent = RuntimeExecutionEvent & {
	sessionCaptureId?: string;
	ordinaryCapture?: boolean;
	sessionArgs?: unknown[];
	sessionReturnValue?: unknown;
};

export const tagSessionCapture = (sessionId: string, value: unknown) => ({
	[SESSION_CAPTURE_ID]: sessionId,
	value,
});

export const tagOrdinaryAndSessionCapture = (
	sessionId: string,
	sessionValue: unknown,
	ordinaryValue: unknown,
) => ({
	[SESSION_CAPTURE_ID]: sessionId,
	[ORDINARY_VALUE]: ordinaryValue,
	value: sessionValue,
});

const sessionCaptureOf = (payload: unknown): { sessionId: string; value: unknown } | undefined => {
	if (typeof payload !== 'object' || payload === null) return undefined;
	if (!Object.hasOwn(payload, SESSION_CAPTURE_ID)) return undefined;
	const sessionId = Object.getOwnPropertyDescriptor(payload, SESSION_CAPTURE_ID)?.value;
	if (typeof sessionId !== 'string') return undefined;
	return {
		sessionId,
		value: Object.getOwnPropertyDescriptor(payload, 'value')?.value,
	};
};

const unpackCapture = (
	payload: unknown,
): {
	ordinaryPresent: boolean;
	ordinary: unknown;
	sessionId?: string;
	sessionValue?: unknown;
} => {
	const tagged = sessionCaptureOf(payload);
	if (!tagged) return { ordinaryPresent: true, ordinary: payload };
	if (typeof payload !== 'object' || payload === null || !Object.hasOwn(payload, ORDINARY_VALUE)) {
		return {
			ordinaryPresent: false,
			ordinary: ARGS_OMITTED,
			sessionId: tagged.sessionId,
			sessionValue: tagged.value,
		};
	}
	return {
		ordinaryPresent: true,
		ordinary: Object.getOwnPropertyDescriptor(payload, ORDINARY_VALUE)?.value,
		sessionId: tagged.sessionId,
		sessionValue: tagged.value,
	};
};

const NO_PARENT = 0xffffffff;
const NO_SUPPRESSION = 0xffffffff;
export const TIMING_UNAVAILABLE = -1n;

const MAX_POOLED_JOURNALS = 8;
const MAX_POOLED_JOURNAL_CAPACITY = 4_096;
const INITIAL_JOURNAL_STORAGE = 32;
const BYTES_PER_EVENT =
	Uint8Array.BYTES_PER_ELEMENT +
	Uint32Array.BYTES_PER_ELEMENT * 4 +
	BigInt64Array.BYTES_PER_ELEMENT * 2;

const DEFAULT_MAX_EVENTS_PER_EXECUTION = 1500;
const MAX_JOURNAL_EVENTS = 16_384;

export type CompactSuppression = {
	count: number;
	firstTimestampNs: bigint;
	lastTimestampNs: bigint;
	sampledDurationNs: bigint;
	sampledDurationCount: number;
	firstTimed: boolean;
	lastTimed: boolean;
	functionId: string;
	runtimePlanId: number;
	parentCallId?: number;
	storageIndex: number;
	retainedIndex: number;
};

type MaterializedJournal = {
	events: JournalRuntimeEvent[];
	functions: RuntimeFunctionDefinition[];
};

const elapsedMs = (startedAtNs: bigint, endedAtNs: bigint) =>
	Number(endedAtNs - startedAtNs) / 1_000_000;

const roundedMilliseconds = (nanoseconds: bigint) =>
	Math.round((Number(nanoseconds) / 1_000_000) * 10_000) / 10_000;

const relativeMs = (relativeNs: bigint) => Number(relativeNs) / 1_000_000;

const measuredRelativeMs = (relativeNs: bigint) =>
	relativeNs === TIMING_UNAVAILABLE ? undefined : relativeMs(relativeNs);

export const sanitizeJournalCapacity = (value: number | undefined) => {
	const requested = value ?? DEFAULT_MAX_EVENTS_PER_EXECUTION;
	if (!Number.isFinite(requested)) return DEFAULT_MAX_EVENTS_PER_EXECUTION;
	return Math.min(MAX_JOURNAL_EVENTS, Math.max(2, Math.floor(requested)));
};

export class ExecutionJournal {
	dropped = 0;
	allocatedBytes = 0;
	onGrow?: (deltaBytes: number) => boolean;

	private length = 0;
	private kind = new Uint8Array(0);
	private planId = new Uint32Array(0);
	private callId = new Uint32Array(0);
	private parentCallId = new Uint32Array(0);
	private timestampNs = new BigInt64Array(0);
	private durationNs = new BigInt64Array(0);
	private suppressionIndex = new Uint32Array(0);
	private readonly payloads: unknown[] = [];
	private readonly suppressions: CompactSuppression[] = [];
	private readonly openCallIds = new Set<number>();
	private readonly notedPlanIds: number[] = [];
	private readonly notedPlanSet = new Set<number>();
	private readonly maxCapacity: number;

	constructor(capacity: number) {
		this.maxCapacity = sanitizeJournalCapacity(capacity);
		this.reallocate(Math.min(this.maxCapacity, INITIAL_JOURNAL_STORAGE));
	}

	get capacity() {
		return this.maxCapacity;
	}

	get hasOpenCalls() {
		return this.openCallIds.size > 0;
	}

	get eventCount() {
		return this.length;
	}

	get payloadSlotCount() {
		return this.payloads.length;
	}

	canStartCall(): boolean {
		if (this.length + this.openCallIds.size + 2 > this.maxCapacity) return false;
		return this.ensureCapacity(this.length + 2);
	}

	notePlan(runtimePlanId: number) {
		if (this.notedPlanSet.has(runtimePlanId)) return;
		this.notedPlanSet.add(runtimePlanId);
		this.notedPlanIds.push(runtimePlanId);
	}

	private registerSuppression(group: CompactSuppression): CompactSuppression {
		if (group.storageIndex >= 0) return group;
		group.storageIndex = this.suppressions.length;
		this.suppressions.push(group);
		return group;
	}

	startCall(
		runtimePlanId: number,
		callId: number,
		parentCallId: number | undefined,
		timestampNs: bigint,
		args: unknown,
	) {
		if (
			!this.write(
				KIND_ENTER,
				runtimePlanId,
				callId,
				parentCallId,
				timestampNs,
				0n,
				args,
				NO_SUPPRESSION,
			)
		) {
			this.dropped += 2;
			return;
		}
		this.openCallIds.add(callId);
	}

	finishCall(
		kind: typeof KIND_EXIT | typeof KIND_THROW,
		callId: number,
		timestampNs: bigint,
		durationNs: bigint,
		payload: unknown,
	) {
		if (!this.openCallIds.has(callId)) return;
		if (!this.write(kind, 0, callId, undefined, timestampNs, durationNs, payload, NO_SUPPRESSION)) {
			this.dropped++;
			return;
		}
		this.openCallIds.delete(callId);
	}

	setCallTiming(callId: number, timestampNs: bigint, durationNs: bigint) {
		for (let index = this.length - 1; index >= 0; index--) {
			if (this.callId[index] !== callId) continue;
			if (this.kind[index] !== KIND_EXIT && this.kind[index] !== KIND_THROW) continue;
			this.timestampNs[index] = timestampNs;
			this.durationNs[index] = durationNs;
			return;
		}
	}

	dropCall() {
		this.dropped += 2;
	}

	appendSuppressed(group: CompactSuppression): boolean {
		if (this.length + this.openCallIds.size + 1 > this.maxCapacity) {
			this.dropped++;
			return false;
		}

		this.registerSuppression(group);
		group.retainedIndex = this.length;
		if (
			!this.write(
				KIND_SUPPRESSED,
				group.runtimePlanId,
				0,
				group.parentCallId,
				0n,
				0n,
				undefined,
				group.storageIndex,
			)
		) {
			group.retainedIndex = -1;
			this.dropped++;
			return false;
		}
		return true;
	}

	forceCompletedCall(
		runtimePlanId: number,
		callId: number,
		parentCallId: number | undefined,
		enterTimestampNs: bigint,
		args: unknown,
		terminalKind: typeof KIND_EXIT | typeof KIND_THROW,
		terminalTimestampNs: bigint,
		durationNs: bigint,
		payload: unknown,
	): boolean {
		while (this.length + this.openCallIds.size + 2 > this.maxCapacity) {
			if (!this.evictCompletedLeafOrSummary()) {
				this.dropCall();
				return false;
			}
		}

		if (!this.ensureCapacity(this.length + 2)) {
			this.dropCall();
			return false;
		}

		this.write(
			KIND_ENTER,
			runtimePlanId,
			callId,
			parentCallId,
			enterTimestampNs,
			0n,
			args,
			NO_SUPPRESSION,
		);
		this.write(
			terminalKind,
			0,
			callId,
			undefined,
			terminalTimestampNs,
			durationNs,
			payload,
			NO_SUPPRESSION,
		);
		return true;
	}

	materialize(
		plansByRuntimeId: Array<PreparedFunctionPlan | undefined>,
		executionStartedAtNs: bigint,
	): MaterializedJournal {
		const events: RuntimeExecutionEvent[] = [];
		const referencedFunctionIds = new Set<string>();

		for (let index = 0; index < this.length; index++) {
			const event = this.eventAt(index, plansByRuntimeId, executionStartedAtNs);
			if (!event) continue;
			events.push(event);
			if (event.type === 'function_enter' || event.type === 'function_calls_suppressed') {
				referencedFunctionIds.add(event.functionId);
			}
		}

		const functions: RuntimeFunctionDefinition[] = [];
		const seenFunctionIds = new Set<string>();
		for (const runtimePlanId of this.notedPlanIds) {
			const definition = plansByRuntimeId[runtimePlanId]?.definition;
			if (!definition || !referencedFunctionIds.has(definition.functionId)) continue;
			if (seenFunctionIds.has(definition.functionId)) continue;
			seenFunctionIds.add(definition.functionId);
			functions.push(definition);
		}

		return { events, functions };
	}

	clear() {
		this.length = 0;
		this.dropped = 0;
		this.onGrow = undefined;
		this.openCallIds.clear();
		this.notedPlanIds.length = 0;
		this.notedPlanSet.clear();
		for (let index = 0; index < this.payloads.length; index++) this.payloads[index] = undefined;
		this.payloads.length = 0;
		for (const group of this.suppressions) {
			group.retainedIndex = -1;
			group.storageIndex = -1;
		}
		this.suppressions.length = 0;
	}

	private eventAt(
		index: number,
		plansByRuntimeId: Array<PreparedFunctionPlan | undefined>,
		executionStartedAtNs: bigint,
	): JournalRuntimeEvent | undefined {
		const kind = this.kind[index];
		if (kind === KIND_ENTER) {
			const functionId = plansByRuntimeId[this.planId[index] ?? 0]?.functionId;
			if (!functionId) return undefined;
			const parentCallId = this.parentCallId[index] ?? NO_PARENT;
			const unpacked = unpackCapture(this.payloads[index]);
			const inner = unpacked.ordinaryPresent ? unpacked.ordinary : ARGS_OMITTED;
			const timestampMs = measuredRelativeMs(this.timestampNs[index] ?? TIMING_UNAVAILABLE);
			return {
				type: 'function_enter',
				callId: this.callId[index] ?? 0,
				functionId,
				...(timestampMs === undefined ? {} : { timestampMs }),
				...(inner === ARGS_OMITTED
					? { argsOmitted: true as const }
					: { args: Array.isArray(inner) ? inner : [] }),
				...(parentCallId === NO_PARENT ? {} : { parentCallId }),
				...(unpacked.ordinaryPresent && unpacked.sessionId
					? { ordinaryCapture: true as const }
					: {}),
				...(unpacked.sessionId ? { sessionCaptureId: unpacked.sessionId } : {}),
				...(unpacked.sessionId && unpacked.sessionValue !== ARGS_OMITTED
					? { sessionArgs: Array.isArray(unpacked.sessionValue) ? unpacked.sessionValue : [] }
					: {}),
			};
		}
		if (kind === KIND_EXIT) {
			const unpacked = unpackCapture(this.payloads[index]);
			const inner = unpacked.ordinaryPresent ? unpacked.ordinary : ARGS_OMITTED;
			const timestampMs = measuredRelativeMs(this.timestampNs[index] ?? TIMING_UNAVAILABLE);
			const durationMs = measuredRelativeMs(this.durationNs[index] ?? TIMING_UNAVAILABLE);
			return {
				type: 'function_exit',
				callId: this.callId[index] ?? 0,
				...(timestampMs === undefined ? {} : { timestampMs }),
				...(durationMs === undefined ? {} : { durationMs }),
				...(inner === ARGS_OMITTED ? {} : { returnValue: inner }),
				...(unpacked.ordinaryPresent && unpacked.sessionId
					? { ordinaryCapture: true as const }
					: {}),
				...(unpacked.sessionId ? { sessionCaptureId: unpacked.sessionId } : {}),
				...(unpacked.sessionId && unpacked.sessionValue !== ARGS_OMITTED
					? { sessionReturnValue: unpacked.sessionValue }
					: {}),
			};
		}
		if (kind === KIND_THROW) {
			const timestampMs = measuredRelativeMs(this.timestampNs[index] ?? TIMING_UNAVAILABLE);
			const durationMs = measuredRelativeMs(this.durationNs[index] ?? TIMING_UNAVAILABLE);
			return {
				type: 'function_throw',
				callId: this.callId[index] ?? 0,
				...(timestampMs === undefined ? {} : { timestampMs }),
				...(durationMs === undefined ? {} : { durationMs }),
				error: this.payloads[index],
			};
		}
		if (kind === KIND_SUPPRESSED) {
			const group = this.suppressions[this.suppressionIndex[index] ?? 0];
			if (!group) return undefined;
			const sampledDurationCount = group.sampledDurationCount;
			const allTimed = sampledDurationCount === group.count && group.count > 0;
			return {
				type: 'function_calls_suppressed',
				functionId: group.functionId,
				suppressedCallCount: group.count,
				sampledDurationCount,
				...(group.firstTimed
					? { timestampMs: elapsedMs(executionStartedAtNs, group.firstTimestampNs) }
					: {}),
				...(group.lastTimed
					? { lastTimestampMs: elapsedMs(executionStartedAtNs, group.lastTimestampNs) }
					: {}),
				...(allTimed ? { totalDurationMs: roundedMilliseconds(group.sampledDurationNs) } : {}),
				...(sampledDurationCount > 0
					? { sampledDurationMs: roundedMilliseconds(group.sampledDurationNs) }
					: {}),
				...(group.parentCallId === undefined ? {} : { parentCallId: group.parentCallId }),
			};
		}
		return undefined;
	}

	private write(
		kind: number,
		runtimePlanId: number,
		callId: number,
		parentCallId: number | undefined,
		timestampNs: bigint,
		durationNs: bigint,
		payload: unknown,
		suppressionIndex: number,
	) {
		if (!this.ensureCapacity(this.length + 1)) return false;
		const index = this.length;
		this.kind[index] = kind;
		this.planId[index] = runtimePlanId;
		this.callId[index] = callId;
		this.parentCallId[index] = parentCallId === undefined ? NO_PARENT : parentCallId;
		this.timestampNs[index] = timestampNs;
		this.durationNs[index] = durationNs;
		this.payloads[index] = payload;
		this.suppressionIndex[index] = suppressionIndex;
		this.length++;
		return true;
	}

	private ensureCapacity(needed: number): boolean {
		if (needed <= this.kind.length) return true;
		if (needed > this.maxCapacity) return false;
		let next =
			this.kind.length === 0
				? Math.min(INITIAL_JOURNAL_STORAGE, this.maxCapacity)
				: this.kind.length;
		while (next < needed) {
			const grown = Math.min(this.maxCapacity, next * 2);
			if (grown <= next) return false;
			next = grown;
		}
		const extraBytes = (next - this.kind.length) * BYTES_PER_EVENT;
		if (this.onGrow && extraBytes > 0 && !this.onGrow(extraBytes)) return false;
		this.reallocate(next);
		return true;
	}

	private reallocate(size: number) {
		const nextKind = new Uint8Array(size);
		const nextPlanId = new Uint32Array(size);
		const nextCallId = new Uint32Array(size);
		const nextParentCallId = new Uint32Array(size);
		const nextTimestampNs = new BigInt64Array(size);
		const nextDurationNs = new BigInt64Array(size);
		const nextSuppressionIndex = new Uint32Array(size);
		if (this.length > 0) {
			nextKind.set(this.kind.subarray(0, this.length));
			nextPlanId.set(this.planId.subarray(0, this.length));
			nextCallId.set(this.callId.subarray(0, this.length));
			nextParentCallId.set(this.parentCallId.subarray(0, this.length));
			nextTimestampNs.set(this.timestampNs.subarray(0, this.length));
			nextDurationNs.set(this.durationNs.subarray(0, this.length));
			nextSuppressionIndex.set(this.suppressionIndex.subarray(0, this.length));
		}
		this.kind = nextKind;
		this.planId = nextPlanId;
		this.callId = nextCallId;
		this.parentCallId = nextParentCallId;
		this.timestampNs = nextTimestampNs;
		this.durationNs = nextDurationNs;
		this.suppressionIndex = nextSuppressionIndex;
		this.allocatedBytes = size * BYTES_PER_EVENT;
	}

	private evictCompletedLeafOrSummary(): boolean {
		for (let index = 0; index < this.length; index++) {
			if (this.kind[index] !== KIND_SUPPRESSED) continue;
			const group = this.suppressions[this.suppressionIndex[index] ?? 0];
			if (group) group.retainedIndex = -1;
			this.removeAt(index);
			this.dropped++;
			return true;
		}

		const parentCallIds = new Set<number>();
		for (let index = 0; index < this.length; index++) {
			const kind = this.kind[index];
			if (kind !== KIND_ENTER && kind !== KIND_SUPPRESSED) continue;
			const parentCallId = this.parentCallId[index] ?? NO_PARENT;
			if (parentCallId !== NO_PARENT) parentCallIds.add(parentCallId);
		}

		for (let index = 0; index < this.length; index++) {
			if (this.kind[index] !== KIND_ENTER) continue;
			const eventCallId = this.callId[index] ?? 0;
			if (this.openCallIds.has(eventCallId) || parentCallIds.has(eventCallId)) continue;

			let terminalIndex = -1;
			for (let candidate = 0; candidate < this.length; candidate++) {
				const kind = this.kind[candidate];
				if ((kind === KIND_EXIT || kind === KIND_THROW) && this.callId[candidate] === eventCallId) {
					terminalIndex = candidate;
					break;
				}
			}
			if (terminalIndex < 0) continue;

			const later = Math.max(index, terminalIndex);
			const earlier = Math.min(index, terminalIndex);
			this.removeAt(later);
			this.removeAt(earlier);
			this.dropped += 2;
			return true;
		}

		return false;
	}

	private removeAt(index: number) {
		this.payloads[index] = undefined;
		const next = index + 1;
		if (next < this.length) {
			this.kind.copyWithin(index, next, this.length);
			this.planId.copyWithin(index, next, this.length);
			this.callId.copyWithin(index, next, this.length);
			this.parentCallId.copyWithin(index, next, this.length);
			this.timestampNs.copyWithin(index, next, this.length);
			this.durationNs.copyWithin(index, next, this.length);
			this.suppressionIndex.copyWithin(index, next, this.length);
			this.payloads.copyWithin(index, next, this.length);
		}
		this.payloads[this.length - 1] = undefined;
		this.length--;
		this.payloads.length = this.length;

		for (const group of this.suppressions) {
			if (group.retainedIndex > index) group.retainedIndex--;
		}
	}
}

export class ExecutionJournalPool {
	hits = 0;
	misses = 0;
	private readonly available: ExecutionJournal[] = [];

	constructor(
		private readonly capacity: number,
		private readonly maxPooled = MAX_POOLED_JOURNALS,
	) {}

	acquire(): ExecutionJournal {
		const pooled = this.available.pop();
		if (pooled) {
			this.hits++;
			return pooled;
		}
		this.misses++;
		return new ExecutionJournal(this.capacity);
	}

	release(journal: ExecutionJournal) {
		journal.clear();
		if (
			this.available.length >= this.maxPooled ||
			journal.capacity > MAX_POOLED_JOURNAL_CAPACITY ||
			journal.capacity !== this.capacity
		) {
			return;
		}
		this.available.push(journal);
	}

	stats() {
		return {
			journalPoolHits: this.hits,
			journalPoolMisses: this.misses,
			journalPoolSize: this.available.length,
			journalAllocatedCapacity: this.capacity,
		};
	}
}
