/**
 * Browser execution recorder.
 *
 * Owns the frame carrier, settling, observe, reactive-sparse, history, and
 * opaque capture. It does not use AsyncLocalStorage or the Node freezer.
 */
import type { EncodedFunctionPlan } from '@rasputin-ai/recorder/runtime';
import type {
	BrowserInitOptions,
	BrowserRecorderStats,
	BrowserRuntimeState,
	CallHandle,
	CaptureClass,
	CaptureMode,
	CaptureProfile,
	ExecutionKind,
	ExecutionSnapshot,
	ExecutionSummary,
	FunctionIdentity,
	HistoryLink,
	HistoryRecord,
	Provenance,
	RecorderCostProfile,
	RecorderEvent,
	StateFact,
} from './browser-runtime-types';
import { type CapturedValue, captureValue, estimateCapturedBytes } from './captured-value';
import {
	createJsonAdoptFrame,
	notifyJsonProducerEnd,
	notifyJsonProducerLeave,
	notifyJsonProducerSuspend,
	resetJsonProducerAdopt,
} from './native-json-producer';

type ExecutionPhase = 'open' | 'settling' | 'closed';

type Frame = {
	callId: number;
	functionId: string;
	identity: FunctionIdentity;
	execution: LiveExecution;
	previous: Frame | null;
	parentCallId?: number;
	omitValues: boolean;
	recordedEnter: boolean;
	counted: boolean;
	suspended: boolean;
	ended: boolean;
	threw: boolean;
	exited: boolean;
	successCounted: boolean;
	callee?: object;
	adopt?: ReturnType<typeof createJsonAdoptFrame>;
};

type LiveExecution = {
	id: string;
	kind: ExecutionKind;
	eventType?: string;
	phase: ExecutionPhase;
	startedAt: number;
	startedAtWallMs: number;
	lastActivityAt: number;
	inFlight: number;
	hasError: boolean;
	partial: boolean;
	events: RecorderEvent[];
	functions: Map<string, FunctionIdentity>;
	successCounts: Map<number, number>;
	suppressionByContext: Map<string, Extract<RecorderEvent, { type: 'function_calls_suppressed' }>>;
	structuralCount: number;
	valueCount: number;
	enterCount: number;
	captureProfile: CaptureProfile;
	estimatedBytes: number;
	provenanceNotes: string[];
	writes: StateFact[];
	reads: StateFact[];
	capturedErrors: WeakMap<object, number>;
	settlingTimer: ReturnType<typeof setTimeout> | undefined;
	holdTimer: ReturnType<typeof setTimeout> | undefined;
};

const THROW_TIME_NOTE = 'throw-time ancestor materialized';

type RecorderConfig = {
	settlingMs: number;
	holdMs: number;
	captureMode: CaptureMode;
	maxStructuralEvents: number;
	maxValueEvents: number;
	maxCapturedCallsPerFunction: number;
	maxRecentExecutions: number;
	maxRetainedSnapshots: number;
	maxHistory: number;
	maxOpenExecutions: number;
	profileCosts: boolean;
};

const DISCRETE_EVENTS = new Set([
	'click',
	'submit',
	'pointerdown',
	'pointerup',
	'keydown',
	'keyup',
	'input',
	'change',
]);

const VALUES_OFF_AFTER = 64;
const HELPERS_SPARSE_AFTER = 160;

const STRUCTURAL_NOTE = 'structural events truncated';
const VALUE_NOTE = 'value observations omitted';
const REPEAT_NOTE = 'repeated calls suppressed';
const OPEN_CAP_NOTE = 'maximum open executions reached';
const HOLD_NOTE = 'closed by hold budget';
const VALUES_OFF_NOTE = 'capture profile: values-off';
const HELPERS_SPARSE_NOTE = 'capture profile: helpers-sparse';

const nowMs = () =>
	typeof performance !== 'undefined' && typeof performance.now === 'function'
		? performance.now()
		: Date.now();

const eventTypeOf = (event: object): string => {
	if (!('type' in event)) return '';
	const type = Reflect.get(event, 'type');
	return typeof type === 'string' ? type : '';
};

const isDiscreteEvent = (event: object): boolean => DISCRETE_EVENTS.has(eventTypeOf(event));

const windowEvent = (): object | undefined => {
	const root = globalThis as typeof globalThis & { window?: { event?: object } };
	const event = root.window?.event;
	return event && typeof event === 'object' ? event : undefined;
};

const summarize = (execution: LiveExecution): ExecutionSummary => ({
	executionId: execution.id,
	kind: execution.kind,
	...(execution.eventType ? { eventType: execution.eventType } : {}),
	functionNames: [...execution.functions.values()].map((definition) => definition.name),
	durationMs: execution.lastActivityAt - execution.startedAt,
	hadError: execution.hasError,
});

const snapshotCaptureMode = (execution: LiveExecution, configured: CaptureMode): CaptureMode =>
	execution.captureProfile === 'normal' ? configured : 'structure';

const snapshotOf = (execution: LiveExecution, captureMode: CaptureMode): ExecutionSnapshot => ({
	executionId: execution.id,
	kind: execution.kind,
	...(execution.eventType ? { eventType: execution.eventType } : {}),
	startedAt: execution.startedAt,
	startedAtIso: new Date(execution.startedAtWallMs).toISOString(),
	durationMs: execution.lastActivityAt - execution.startedAt,
	provenanceNotes: [...execution.provenanceNotes],
	functions: [...execution.functions.values()],
	events: [...execution.events],
	captureMode: snapshotCaptureMode(execution, captureMode),
	writes: [...execution.writes],
	reads: [...execution.reads],
	historyLinks: [],
	...(execution.partial ? { partial: true } : {}),
	captureProfile: execution.captureProfile,
});

const emptyCosts = (): RecorderCostProfile => ({
	enterMs: 0,
	leaveEndMs: 0,
	journalMs: 0,
	resolveMs: 0,
	handleAllocMs: 0,
	structureMs: 0,
	suppressMs: 0,
	observeMs: 0,
	captureMs: 0,
	historyMs: 0,
	statsMs: 0,
	entersFull: 0,
	entersStructure: 0,
	entersSkip: 0,
	entersSparse: 0,
	observeCalls: 0,
	reactiveHitMs: 0,
	reactiveRepeats: 0,
});

const emptyStats = (): BrowserRecorderStats => ({
	functionCallsObserved: 0,
	functionCallsCaptured: 0,
	successfulExecutionsDiscarded: 0,
	errorSnapshots: 0,
	activeExecutions: 0,
	peakActiveExecutions: 0,
	activeEstimatedBytes: 0,
	peakActiveEstimatedBytes: 0,
	attributionInferred: 0,
	attributionInferredAmbiguous: 0,
	attributionUnlinked: 0,
	truncatedEvents: 0,
	truncatedStructural: 0,
	omittedValueObservations: 0,
	expressionObservations: 0,
	repeatedCallsSuppressed: 0,
	executionsDroppedUnderPressure: 0,
	reactiveCallbackInvocations: 0,
	reactiveRecordedEntries: 0,
	reactiveSparseCounted: 0,
	reactiveThrows: 0,
});

const addCost = (costs: RecorderCostProfile, key: keyof RecorderCostProfile, started: number) => {
	const current = costs[key];
	if (typeof current === 'number') {
		costs[key] = (current + (nowMs() - started)) as never;
	}
};

const maxRepeatsFor = (
	captureClass: CaptureClass,
	profile: CaptureProfile,
	fullCap: number,
): number => {
	if (captureClass === 'skip') return 0;
	if (
		captureClass === 'structure' ||
		captureClass === 'reactive-sparse' ||
		profile === 'helpers-sparse'
	) {
		return 1;
	}
	return fullCap;
};

export const createBrowserRecorder = (options: BrowserInitOptions = {}) => {
	const config: RecorderConfig = {
		settlingMs: options.settlingMs ?? 80,
		holdMs: options.holdMs ?? 30_000,
		captureMode: options.captureMode ?? 'values',
		maxStructuralEvents: options.maxStructuralEvents ?? 240,
		maxValueEvents: options.maxValueEvents ?? 80,
		maxCapturedCallsPerFunction: options.maxCapturedCallsPerFunction ?? 3,
		maxRecentExecutions: options.maxRecentExecutions ?? 20,
		maxRetainedSnapshots: options.maxRetainedSnapshots ?? 32,
		maxHistory: options.maxHistory ?? 16,
		maxOpenExecutions: options.maxOpenExecutions ?? 32,
		profileCosts: options.profileCosts === true,
	};

	const costs = emptyCosts();
	const identities = new Map<string, FunctionIdentity>();
	const identitiesBySite = new Map<number, FunctionIdentity>();
	const registeredReactiveSites = new Map<number, FunctionIdentity>();
	const internedIds = new Map<string, number>();
	let nextIntern = 1;
	let current: Frame | null = null;
	let nextCallId = 1;
	let nextExecution = 1;
	const open = new Set<LiveExecution>();
	const recent: ExecutionSummary[] = [];
	const snapshots: ExecutionSnapshot[] = [];
	const history: HistoryRecord[] = [];
	const errors = new WeakMap<object, LiveExecution>();
	const eventRoots = new WeakMap<object, LiveExecution>();
	const stats = emptyStats();
	const reactiveHandles: Array<CallHandle | undefined> = [];
	const reactiveSampled: boolean[] = [];
	const reactiveInvocations: number[] = [];
	const reactiveOwned: boolean[] = [];
	const emptyArgs: unknown[] = [];
	const passthrough = isolateHandle({
		leave: (value) => value,
		fail: () => {},
		end: () => {},
		run: (callback) => callback(),
		suspend: (value) => value,
		resume: (value) => value,
	});

	const identityFromIndex = (
		moduleIndex: number,
		planIndex: number,
		captureClass: CaptureClass,
		plan?: EncodedFunctionPlan,
	): FunctionIdentity => {
		const compactId = `${moduleIndex}.${planIndex}`;
		const cached = identities.get(compactId) ?? (plan ? identities.get(plan[0]) : undefined);
		if (cached) {
			if (plan) {
				if (!cached.packageRelativePath && plan[3]) cached.packageRelativePath = plan[3];
				if (cached.line == null && plan[4] != null) cached.line = plan[4];
				if (cached.column == null && plan[5] != null) cached.column = plan[5];
				if (!cached.name || cached.name === compactId) cached.name = plan[1];
				if (cached.packageName == null && plan[2]) cached.packageName = plan[2];
			}
			identities.set(compactId, cached);
			if (plan) identities.set(plan[0], cached);
			return cached;
		}
		const resolvedClass: CaptureClass =
			plan?.[9] === 1
				? 'reactive-sparse'
				: plan?.[8] === 1
					? 'skip'
					: plan?.[6] === 1
						? 'structure'
						: captureClass;
		const identity: FunctionIdentity = plan
			? {
					functionId: compactId,
					name: plan[1],
					packageName: plan[2],
					packageRelativePath: plan[3],
					line: plan[4],
					column: plan[5],
					captureClass: resolvedClass,
					moduleIndex,
					planIndex,
				}
			: {
					functionId: compactId,
					name: compactId,
					packageName: null,
					packageRelativePath: null,
					line: null,
					column: null,
					captureClass: resolvedClass,
					moduleIndex,
					planIndex,
				};
		identities.set(compactId, identity);
		identities.set(identity.functionId, identity);
		return identity;
	};

	const registerIdentities = (
		items: Array<{
			compactId: string;
			functionId: string;
			name: string;
			captureClass: CaptureClass;
			packageRelativePath?: string | null;
			line: number | null;
			column: number | null;
			siteId?: number;
			moduleIndex?: number;
			planIndex?: number;
		}>,
	) => {
		for (const item of items) {
			const identity: FunctionIdentity = {
				functionId: item.functionId,
				name: item.name,
				packageName: null,
				packageRelativePath: item.packageRelativePath ?? null,
				line: item.line,
				column: item.column,
				captureClass: item.captureClass,
				moduleIndex: item.moduleIndex,
				planIndex: item.planIndex,
			};
			identities.set(item.compactId, identity);
			identities.set(item.functionId, identity);
			if (item.siteId !== undefined) {
				identitiesBySite.set(item.siteId, identity);
				rememberReactiveSite(item.siteId, identity);
			}
		}
	};

	const addBytes = (execution: LiveExecution, delta: number) => {
		execution.estimatedBytes += delta;
		stats.activeEstimatedBytes += delta;
		if (stats.activeEstimatedBytes > stats.peakActiveEstimatedBytes) {
			stats.peakActiveEstimatedBytes = stats.activeEstimatedBytes;
		}
	};

	const noteOnce = (execution: LiveExecution, note: string) => {
		if (execution.provenanceNotes.includes(note)) return;
		execution.provenanceNotes.push(note);
		execution.partial = true;
	};

	const updateProfile = (execution: LiveExecution) => {
		if (execution.enterCount >= HELPERS_SPARSE_AFTER) {
			if (execution.captureProfile !== 'helpers-sparse') {
				execution.captureProfile = 'helpers-sparse';
				noteOnce(execution, HELPERS_SPARSE_NOTE);
			}
			return;
		}
		if (execution.valueCount >= VALUES_OFF_AFTER && execution.captureProfile === 'normal') {
			execution.captureProfile = 'values-off';
			noteOnce(execution, VALUES_OFF_NOTE);
		}
	};

	const internId = (functionId: string): number => {
		const existing = internedIds.get(functionId);
		if (existing !== undefined) return existing;
		const assigned = nextIntern;
		nextIntern += 1;
		internedIds.set(functionId, assigned);
		return assigned;
	};

	const repeatKey = (functionId: string, parentFunctionId: string | undefined): number =>
		(internId(functionId) << 16) | (parentFunctionId ? internId(parentFunctionId) : 0);

	const recordingOpen = (execution: LiveExecution): boolean => execution.phase !== 'closed';

	const activeCarrier = (): Frame | null =>
		current && !current.ended && recordingOpen(current.execution) ? current : null;

	const valuesAllowed = (execution: LiveExecution): boolean =>
		config.captureMode === 'values' && execution.captureProfile === 'normal';

	const frontierAllowsValues = (execution: LiveExecution): boolean => {
		if (config.captureMode !== 'values') return false;
		if (current?.identity.captureClass === 'reactive-sparse') {
			return execution.captureProfile === 'normal';
		}
		if (execution.captureProfile === 'normal') return true;
		return !!current && current.recordedEnter && current.identity.captureClass === 'full';
	};

	const appendEvent = (execution: LiveExecution, event: RecorderEvent, extraBytes: number) => {
		if (!recordingOpen(execution)) return;
		execution.lastActivityAt = event.timestampMs;
		execution.events.push(event);
		addBytes(execution, 96 + extraBytes);
	};

	const liveCallIds = (execution: LiveExecution): Set<number> => {
		const ids = new Set<number>();
		let cursor = current;
		while (cursor) {
			if (cursor.execution === execution && !cursor.ended) ids.add(cursor.callId);
			cursor = cursor.previous;
		}
		return ids;
	};

	const evictCompletedLeaf = (execution: LiveExecution): boolean => {
		const live = liveCallIds(execution);
		const parentIds = new Set<number>();
		const exitByCall = new Map<number, number>();
		const throwIds = new Set<number>();
		for (let index = 0; index < execution.events.length; index += 1) {
			const event = execution.events[index];
			if (!event) continue;
			if (event.type === 'function_enter' && event.parentCallId !== undefined) {
				parentIds.add(event.parentCallId);
			} else if (event.type === 'function_calls_suppressed' && event.parentCallId !== undefined) {
				parentIds.add(event.parentCallId);
			} else if (event.type === 'function_exit') {
				exitByCall.set(event.callId, index);
			} else if (event.type === 'function_throw') {
				throwIds.add(event.callId);
			}
		}
		for (let index = 0; index < execution.events.length; index += 1) {
			const event = execution.events[index];
			if (event?.type !== 'function_enter') continue;
			if (live.has(event.callId) || parentIds.has(event.callId) || throwIds.has(event.callId)) {
				continue;
			}
			const terminal = exitByCall.get(event.callId);
			if (terminal === undefined) continue;
			const later = Math.max(index, terminal);
			const earlier = Math.min(index, terminal);
			execution.events.splice(later, 1);
			execution.events.splice(earlier, 1);
			execution.structuralCount = Math.max(0, execution.structuralCount - 2);
			stats.truncatedEvents += 1;
			stats.truncatedStructural += 1;
			noteOnce(execution, STRUCTURAL_NOTE);
			return true;
		}
		return false;
	};

	const pushStructural = (execution: LiveExecution, event: RecorderEvent, extraBytes: number) => {
		const journalStarted = config.profileCosts ? nowMs() : 0;
		if (!recordingOpen(execution)) {
			if (config.profileCosts) addCost(costs, 'journalMs', journalStarted);
			return;
		}
		if (event.type === 'function_throw') {
			while (execution.structuralCount >= config.maxStructuralEvents) {
				if (!evictCompletedLeaf(execution)) break;
			}
			execution.structuralCount += 1;
			appendEvent(execution, event, extraBytes);
			if (config.profileCosts) addCost(costs, 'journalMs', journalStarted);
			return;
		}
		if (execution.structuralCount >= config.maxStructuralEvents) {
			if (
				!evictCompletedLeaf(execution) ||
				execution.structuralCount >= config.maxStructuralEvents
			) {
				stats.truncatedEvents += 1;
				stats.truncatedStructural += 1;
				noteOnce(execution, STRUCTURAL_NOTE);
				if (config.profileCosts) addCost(costs, 'journalMs', journalStarted);
				return;
			}
		}
		execution.structuralCount += 1;
		appendEvent(execution, event, extraBytes);
		if (config.profileCosts) addCost(costs, 'journalMs', journalStarted);
	};

	const hasValueBudget = (execution: LiveExecution): boolean => {
		if (execution.valueCount < config.maxValueEvents) return true;
		stats.omittedValueObservations += 1;
		noteOnce(execution, VALUE_NOTE);
		return false;
	};

	const consumeValue = (execution: LiveExecution) => {
		execution.valueCount += 1;
	};

	const captureArgs = (args: ArrayLike<unknown>): CapturedValue[] | undefined => {
		try {
			const captureStarted = config.profileCosts ? nowMs() : 0;
			const captured: CapturedValue[] = [];
			for (let index = 0; index < args.length; index += 1) {
				captured.push(captureValue(args[index]));
			}
			if (config.profileCosts) addCost(costs, 'captureMs', captureStarted);
			return captured;
		} catch {
			return undefined;
		}
	};

	const linkHistory = (execution: LiveExecution): HistoryLink[] => {
		const historyStarted = config.profileCosts ? nowMs() : 0;
		const links: HistoryLink[] = [];
		const seen = new Set<string>();
		for (const read of execution.reads) {
			let last: HistoryRecord | undefined;
			for (const record of history) {
				if (record.executionId === execution.id) continue;
				if (record.writes.some((write) => write.key === read.key)) last = record;
			}
			if (!last) continue;
			seen.add(last.executionId);
			links.push({
				executionId: last.executionId,
				relationship: 'last-observed-write',
				key: read.key,
			});
			for (const record of history) {
				if (record.executionId === last.executionId || record.executionId === execution.id) {
					continue;
				}
				if (!record.writes.some((write) => write.key === read.key)) continue;
				if (seen.has(`${record.executionId}:${read.key}`)) continue;
				seen.add(`${record.executionId}:${read.key}`);
				links.push({
					executionId: record.executionId,
					relationship: 'observed-write',
					key: read.key,
				});
			}
		}
		if (links.length === 0 && history.length > 0) {
			const prior = history[history.length - 1];
			if (prior && prior.executionId !== execution.id) {
				links.push({ executionId: prior.executionId, relationship: 'inferred' });
			}
		}
		if (config.profileCosts) addCost(costs, 'historyMs', historyStarted);
		return links;
	};

	const closeExecution = (execution: LiveExecution) => {
		if (execution.phase === 'closed') return;
		execution.phase = 'closed';
		if (execution.settlingTimer !== undefined) clearTimeout(execution.settlingTimer);
		if (execution.holdTimer !== undefined) clearTimeout(execution.holdTimer);
		execution.settlingTimer = undefined;
		execution.holdTimer = undefined;
		open.delete(execution);
		stats.activeEstimatedBytes = Math.max(0, stats.activeEstimatedBytes - execution.estimatedBytes);
		stats.activeExecutions = open.size;
		execution.lastActivityAt = nowMs();
		const summary = summarize(execution);
		recent.push(summary);
		if (recent.length > config.maxRecentExecutions) recent.shift();
		if (execution.hasError) {
			const snapshot = snapshotOf(execution, config.captureMode);
			snapshot.historyLinks = linkHistory(execution);
			snapshots.push(snapshot);
			if (snapshots.length > config.maxRetainedSnapshots) snapshots.shift();
			stats.errorSnapshots += 1;
		} else {
			const forcedClose =
				execution.provenanceNotes.includes(HOLD_NOTE) ||
				execution.provenanceNotes.includes(OPEN_CAP_NOTE);
			if (!forcedClose) {
				history.push({
					executionId: execution.id,
					kind: execution.kind,
					...(execution.eventType ? { eventType: execution.eventType } : {}),
					startedAt: execution.startedAt,
					durationMs: execution.lastActivityAt - execution.startedAt,
					functionNames: [...execution.functions.values()].map((definition) => definition.name),
					writes: [...execution.writes],
				});
				if (history.length > config.maxHistory) history.shift();
				stats.successfulExecutionsDiscarded += 1;
			}
			execution.events.length = 0;
			execution.functions.clear();
			execution.suppressionByContext.clear();
			execution.estimatedBytes = 0;
		}
	};

	const scheduleClose = (execution: LiveExecution) => {
		if (execution.phase !== 'open' || execution.inFlight > 0) return;
		execution.phase = 'settling';
		execution.settlingTimer = setTimeout(() => {
			execution.settlingTimer = undefined;
			if (execution.inFlight > 0) {
				execution.phase = 'open';
				return;
			}
			closeExecution(execution);
		}, config.settlingMs);
	};

	const reopenIfSettling = (execution: LiveExecution) => {
		if (execution.phase === 'closed') return;
		if (execution.settlingTimer !== undefined) clearTimeout(execution.settlingTimer);
		execution.settlingTimer = undefined;
		if (execution.phase === 'settling') execution.phase = 'open';
	};

	const openEvictionScore = (execution: LiveExecution): number => {
		const errorBias = execution.hasError ? 1_000 : 0;
		const kindBias = execution.kind === 'interaction' ? 100 : 0;
		const flight = execution.inFlight > 0 ? 20 + execution.inFlight : 0;
		const settling = execution.phase === 'settling' ? 0 : 10;
		return errorBias + kindBias + flight + settling;
	};

	const closeLowestValueOpen = (): boolean => {
		const carrier = activeCarrier()?.execution;
		let victim: LiveExecution | undefined;
		let best = Number.POSITIVE_INFINITY;
		for (const execution of open) {
			if (execution === carrier || execution.phase === 'closed') continue;
			const score = openEvictionScore(execution);
			if (
				score < best ||
				(score === best && victim !== undefined && execution.startedAt < victim.startedAt)
			) {
				best = score;
				victim = execution;
			}
		}
		if (!victim) return false;
		noteOnce(victim, OPEN_CAP_NOTE);
		stats.executionsDroppedUnderPressure += 1;
		closeExecution(victim);
		return true;
	};

	const ensureOpenCapacity = () => {
		while (open.size >= config.maxOpenExecutions) {
			if (!closeLowestValueOpen()) break;
		}
	};

	const createExecution = (kind: ExecutionKind, eventType?: string): LiveExecution => {
		ensureOpenCapacity();
		const startedAt = nowMs();
		const execution: LiveExecution = {
			id: `be_${nextExecution}`,
			kind,
			...(eventType ? { eventType } : {}),
			phase: 'open',
			startedAt,
			startedAtWallMs: Date.now(),
			lastActivityAt: startedAt,
			inFlight: 0,
			hasError: false,
			partial: false,
			events: [],
			functions: new Map(),
			successCounts: new Map(),
			suppressionByContext: new Map(),
			structuralCount: 0,
			valueCount: 0,
			enterCount: 0,
			captureProfile: 'normal',
			estimatedBytes: 128,
			provenanceNotes: [],
			writes: [],
			reads: [],
			capturedErrors: new WeakMap(),
			settlingTimer: undefined,
			holdTimer: undefined,
		};
		nextExecution += 1;
		open.add(execution);
		stats.activeEstimatedBytes += execution.estimatedBytes;
		stats.activeExecutions = open.size;
		if (stats.activeEstimatedBytes > stats.peakActiveEstimatedBytes) {
			stats.peakActiveEstimatedBytes = stats.activeEstimatedBytes;
		}
		if (open.size > stats.peakActiveExecutions) stats.peakActiveExecutions = open.size;
		execution.holdTimer = setTimeout(() => {
			execution.partial = true;
			execution.provenanceNotes.push(HOLD_NOTE);
			closeExecution(execution);
		}, config.holdMs);
		return execution;
	};

	const resolveExecution = (): {
		execution: LiveExecution;
		parentCallId?: number;
		provenance: Provenance;
	} => {
		const carrier = activeCarrier();
		if (carrier) {
			return {
				execution: carrier.execution,
				parentCallId: carrier.callId,
				provenance: 'observed',
			};
		}

		const event = windowEvent();
		if (event) {
			const existing = eventRoots.get(event);
			if (existing && existing.phase !== 'closed') {
				reopenIfSettling(existing);
				return { execution: existing, provenance: 'observed' };
			}
			if (isDiscreteEvent(event)) {
				const execution = createExecution('interaction', eventTypeOf(event));
				eventRoots.set(event, execution);
				return { execution, provenance: 'observed' };
			}
		}

		const live = [...open].filter((execution) => execution.phase !== 'closed');
		const joinable = live.filter(
			(execution) => execution.phase === 'settling' || execution.inFlight === 0,
		);
		if (joinable.length === 1) {
			const execution = joinable[0]!;
			reopenIfSettling(execution);
			execution.provenanceNotes.push('joined during settling window');
			stats.attributionInferred += 1;
			return { execution, provenance: 'inferred' };
		}
		const settling = live.filter((execution) => execution.phase === 'settling');
		if (settling.length > 1) {
			const execution = settling.reduce((latest, candidate) =>
				candidate.lastActivityAt >= latest.lastActivityAt ? candidate : latest,
			);
			reopenIfSettling(execution);
			execution.provenanceNotes.push('joined most recent of multiple settling executions');
			stats.attributionInferred += 1;
			stats.attributionInferredAmbiguous += 1;
			return { execution, provenance: 'inferred-ambiguous' };
		}

		const execution = createExecution('detached');
		execution.provenanceNotes.push('no observed carrier or discrete event');
		stats.attributionUnlinked += 1;
		return { execution, provenance: 'unlinked' };
	};

	const safeFact = (key: string, value: unknown): StateFact | undefined => {
		if (typeof value === 'object' && value !== null) return undefined;
		return {
			key,
			value: captureValue(value),
			timestampMs: nowMs(),
		};
	};

	const activeExecution = (): LiveExecution | undefined => {
		const carrier = activeCarrier();
		if (carrier) return carrier.execution;
		const settling = [...open].filter((execution) => execution.phase !== 'closed');
		return settling.length === 1 ? settling[0] : undefined;
	};

	const noteStateWrite = (key: string, value: unknown) => {
		try {
			const execution = activeExecution();
			const fact = safeFact(key, value);
			if (!execution || !fact || !recordingOpen(execution)) return;
			const carrier = activeCarrier();
			if (carrier) {
				const identity = execution.functions.get(carrier.functionId);
				if (identity) fact.functionName = identity.name;
			}
			execution.writes.push(fact);
		} catch {
			// Recorder failures must not replace the application's result.
		}
	};

	const noteStateRead = (key: string, value: unknown) => {
		try {
			const execution = activeExecution();
			const fact = safeFact(key, value);
			if (!execution || !fact || !recordingOpen(execution)) return;
			const carrier = activeCarrier();
			if (carrier) {
				const identity = execution.functions.get(carrier.functionId);
				if (identity) fact.functionName = identity.name;
			}
			execution.reads.push(fact);
		} catch {
			// Recorder failures must not replace the application's result.
		}
	};

	const rememberError = (error: unknown, execution: LiveExecution) => {
		execution.hasError = true;
		if (typeof error === 'object' && error !== null && !errors.has(error)) {
			errors.set(error, execution);
		}
	};

	const inheritedDataString = (error: object, key: string): string | undefined => {
		let current: object | null = error;
		while (current) {
			const descriptor = Object.getOwnPropertyDescriptor(current, key);
			if (descriptor) {
				if (descriptor.get || typeof descriptor.value !== 'string') return undefined;
				return descriptor.value;
			}
			current = Object.getPrototypeOf(current);
		}
		return undefined;
	};

	const thrownFields = (error: unknown): { error?: { name?: string; message?: string } } => {
		if (typeof error !== 'object' || error === null) return {};
		const name =
			inheritedDataString(error, 'name') ??
			(error instanceof Error && typeof error.constructor.name === 'string'
				? error.constructor.name
				: undefined);
		const message = inheritedDataString(error, 'message');
		if ((name === undefined || name.length === 0) && message === undefined) return {};
		return {
			error: {
				...(name === undefined || name.length === 0 ? {} : { name }),
				...(message === undefined ? {} : { message }),
			},
		};
	};

	const suppressionContextKey = (functionId: string, parentFunctionId?: string): string =>
		parentFunctionId ? `${functionId}\0${parentFunctionId}` : functionId;

	const noteSuppressed = (
		execution: LiveExecution,
		identity: FunctionIdentity,
		parentCallId?: number,
		parentFunctionId?: string,
	) => {
		stats.repeatedCallsSuppressed += 1;
		noteOnce(execution, REPEAT_NOTE);
		if (!recordingOpen(execution)) return;
		const key = suppressionContextKey(identity.functionId, parentFunctionId);
		const existing = execution.suppressionByContext.get(key);
		if (existing) {
			existing.suppressedCallCount += 1;
			return;
		}
		const event: Extract<RecorderEvent, { type: 'function_calls_suppressed' }> = {
			type: 'function_calls_suppressed',
			functionId: identity.functionId,
			...(parentCallId === undefined ? {} : { parentCallId }),
			timestampMs: nowMs(),
			suppressedCallCount: 1,
		};
		execution.suppressionByContext.set(key, event);
		appendEvent(execution, event, 16);
	};

	const recordThrow = (
		execution: LiveExecution,
		identity: FunctionIdentity,
		error: unknown,
		callId: number,
		priorSuccessfulRuns?: number,
	) => {
		if (!recordingOpen(execution)) return;
		execution.functions.set(identity.functionId, identity);
		rememberError(error, execution);
		const key =
			(typeof error === 'object' || typeof error === 'function') && error !== null
				? error
				: undefined;
		const referencedCallId = key ? execution.capturedErrors.get(key) : undefined;
		if (referencedCallId !== undefined) {
			pushStructural(
				execution,
				{
					type: 'function_throw',
					callId,
					timestampMs: nowMs(),
					error: { __rasputin_type: 'ErrorReference', callId: referencedCallId },
					...(priorSuccessfulRuns === undefined ? {} : { priorSuccessfulRuns }),
				},
				32,
			);
			return;
		}
		if (key) execution.capturedErrors.set(key, callId);
		pushStructural(
			execution,
			{
				type: 'function_throw',
				callId,
				timestampMs: nowMs(),
				...thrownFields(error),
				...(priorSuccessfulRuns === undefined ? {} : { priorSuccessfulRuns }),
			},
			32,
		);
	};

	const countSuccessfulRepeat = (frame: Frame) => {
		if (frame.threw || frame.successCounted || !frame.recordedEnter) return;
		frame.successCounted = true;
		const parentId = frame.previous?.functionId;
		const key = repeatKey(frame.functionId, parentId);
		frame.execution.successCounts.set(key, (frame.execution.successCounts.get(key) ?? 0) + 1);
	};

	const isCheapPrimitive = (value: unknown): boolean =>
		typeof value === 'string' || typeof value === 'number' || typeof value === 'boolean';

	const leaveRecorded = (frame: Frame, value: unknown) => {
		const leaveStarted = config.profileCosts ? nowMs() : 0;
		if (frame.recordedEnter && !frame.exited) {
			frame.exited = true;
			const structurePrimitive =
				frame.omitValues && frame.identity.captureClass === 'structure' && isCheapPrimitive(value);
			const capture =
				(!frame.omitValues || structurePrimitive) &&
				valuesAllowed(frame.execution) &&
				hasValueBudget(frame.execution)
					? captureValue(value)
					: undefined;
			if (capture) consumeValue(frame.execution);
			pushStructural(
				frame.execution,
				{
					type: 'function_exit',
					callId: frame.callId,
					timestampMs: nowMs(),
					...(capture ? { returnValue: capture } : {}),
				},
				capture ? estimateCapturedBytes(capture) : 0,
			);
		}
		countSuccessfulRepeat(frame);
		if (config.profileCosts) addCost(costs, 'leaveEndMs', leaveStarted);
		return value;
	};

	const failRecorded = (frame: Frame, error: unknown, liveArgs?: ArrayLike<unknown>) => {
		if (frame.threw) return;
		frame.threw = true;
		materializeThrowChain(frame, liveArgs);
		recordThrow(frame.execution, frame.identity, error, frame.callId);
	};

	const endFrame = (frame: Frame) => {
		const endStarted = config.profileCosts ? nowMs() : 0;
		if (frame.ended) {
			if (config.profileCosts) addCost(costs, 'leaveEndMs', endStarted);
			return;
		}
		frame.ended = true;
		frame.suspended = false;
		if (frame.recordedEnter && !frame.threw && !frame.exited) {
			// Structure helpers call end() without leave(). Without an exit event
			// the replay UI treats a finished predicate as an incomplete recording.
			frame.exited = true;
			pushStructural(
				frame.execution,
				{
					type: 'function_exit',
					callId: frame.callId,
					timestampMs: nowMs(),
				},
				0,
			);
		}
		countSuccessfulRepeat(frame);
		if (current === frame) current = frame.previous;
		if (recordingOpen(frame.execution)) {
			frame.execution.inFlight = Math.max(0, frame.execution.inFlight - 1);
			if (frame.execution.inFlight === 0) scheduleClose(frame.execution);
		}
		if (config.profileCosts) addCost(costs, 'leaveEndMs', endStarted);
	};

	const suspendFrame = (frame: Frame) => {
		if (frame.ended || frame.suspended) return;
		frame.suspended = true;
		if (current === frame) current = frame.previous;
	};

	const resumeFrame = (frame: Frame, restored: unknown[]) => {
		if (frame.ended) return restored[0];
		frame.suspended = false;
		if (!recordingOpen(frame.execution)) return restored[0];
		current = frame;
		reopenIfSettling(frame.execution);
		if (restored.length > 0 && frame.recordedEnter) {
			const captured =
				!frame.omitValues && valuesAllowed(frame.execution) && hasValueBudget(frame.execution)
					? captureValue(restored[0])
					: undefined;
			if (captured) consumeValue(frame.execution);
			pushStructural(
				frame.execution,
				{
					type: 'awaited',
					callId: frame.callId,
					timestampMs: nowMs(),
					...(captured ? { value: captured } : { omitted: true }),
				},
				captured ? estimateCapturedBytes(captured) : 0,
			);
		}
		return restored[0];
	};

	const attachThrowArgs = (
		event: Extract<RecorderEvent, { type: 'function_enter' }>,
		liveArgs: ArrayLike<unknown>,
	) => {
		if (event.args !== undefined) return;
		const captured = captureArgs(liveArgs);
		if (!captured) return;
		event.args = captured;
		delete event.argsOmitted;
		event.materialized = event.materialized ?? 'throw-time';
	};

	const materializeThrowChain = (frame: Frame, liveArgs?: ArrayLike<unknown>) => {
		if (!recordingOpen(frame.execution)) return;
		const chain: Frame[] = [];
		let cursor: Frame | null = frame;
		while (cursor && cursor.execution === frame.execution) {
			chain.push(cursor);
			cursor = cursor.previous;
		}
		chain.reverse();
		let missing = false;
		for (const ancestor of chain) {
			const present = frame.execution.events.find(
				(event) => event.type === 'function_enter' && event.callId === ancestor.callId,
			);
			if (present && present.type === 'function_enter') {
				if (ancestor === frame && liveArgs !== undefined) attachThrowArgs(present, liveArgs);
				continue;
			}
			missing = true;
			const parentCallId =
				ancestor.previous && ancestor.previous.execution === frame.execution
					? ancestor.previous.callId
					: ancestor.parentCallId;
			const captured =
				ancestor === frame && liveArgs !== undefined ? captureArgs(liveArgs) : undefined;
			appendEvent(
				frame.execution,
				{
					type: 'function_enter',
					callId: ancestor.callId,
					functionId: ancestor.functionId,
					...(parentCallId === undefined ? {} : { parentCallId }),
					timestampMs: nowMs(),
					provenance: ancestor.recordedEnter ? 'observed' : 'inferred',
					materialized: 'throw-time',
					...(captured ? { args: captured } : { argsOmitted: true as const }),
				},
				16,
			);
			frame.execution.functions.set(ancestor.functionId, ancestor.identity);
			frame.execution.structuralCount += 1;
		}
		if (missing) noteOnce(frame.execution, THROW_TIME_NOTE);
	};

	const isAdoptValue = (value: unknown): value is object =>
		value !== null && typeof value === 'object';

	const ensureAdopt = (frame: Frame) => {
		if (frame.adopt) return frame.adopt;
		if (frame.identity.captureClass === 'reactive-sparse') return undefined;
		frame.adopt = createJsonAdoptFrame(frame.callee);
		return frame.adopt;
	};

	const makeHandle = (frame: Frame): CallHandle =>
		isolateHandle({
			leave: (value) => {
				const result = frame.recordedEnter ? leaveRecorded(frame, value) : value;
				if (isAdoptValue(result) || frame.adopt) {
					const adopt = ensureAdopt(frame);
					if (adopt) notifyJsonProducerLeave(adopt, result);
				}
				return result;
			},
			fail: (error, liveArgs) => {
				failRecorded(frame, error, liveArgs);
			},
			end: () => {
				if (frame.adopt) notifyJsonProducerEnd(frame.adopt);
				endFrame(frame);
			},
			run: (callback) => callback(),
			suspend: (value) => {
				const adopt = ensureAdopt(frame);
				if (adopt) notifyJsonProducerSuspend(adopt);
				suspendFrame(frame);
				return value;
			},
			resume: (...restored: unknown[]) => resumeFrame(frame, restored),
		});

	const pushFrame = (
		execution: LiveExecution,
		identity: FunctionIdentity,
		parentCallId: number | undefined,
		omitValues: boolean,
		recordedEnter: boolean,
		counted: boolean,
		callee?: object,
	): Frame => {
		const frame: Frame = {
			callId: nextCallId,
			functionId: identity.functionId,
			identity,
			execution,
			previous: current,
			parentCallId,
			omitValues,
			recordedEnter,
			counted,
			suspended: false,
			ended: false,
			threw: false,
			exited: false,
			successCounted: false,
			...(callee ? { callee } : {}),
		};
		nextCallId += 1;
		current = frame;
		if (recordingOpen(execution)) execution.inFlight += 1;
		execution.functions.set(identity.functionId, identity);
		return frame;
	};

	const enterSparse = (
		execution: LiveExecution,
		identity: FunctionIdentity,
		parentCallId?: number,
		parentFunctionId?: string,
		callee?: object,
	) => {
		const suppressStarted = config.profileCosts ? nowMs() : 0;
		const frame = pushFrame(execution, identity, parentCallId, true, false, true, callee);
		noteSuppressed(execution, identity, parentCallId, parentFunctionId);
		if (config.profileCosts) {
			if (identity.captureClass === 'skip') costs.entersSkip += 1;
			else costs.entersSparse += 1;
			addCost(costs, 'suppressMs', suppressStarted);
		}
		return makeHandle(frame);
	};

	const enterRecorded = (
		execution: LiveExecution,
		identity: FunctionIdentity,
		parentCallId: number | undefined,
		provenance: Provenance,
		args: ArrayLike<unknown>,
		omitValues: boolean,
		callee?: object,
	): CallHandle => {
		const omit = omitValues || !valuesAllowed(execution);
		const frame = pushFrame(execution, identity, parentCallId, omit, true, false, callee);
		const captured = omit || !hasValueBudget(execution) ? undefined : captureArgs(args);
		if (captured) consumeValue(execution);
		let extra = 0;
		if (captured) {
			for (const value of captured) extra += estimateCapturedBytes(value);
		}
		pushStructural(
			execution,
			{
				type: 'function_enter',
				callId: frame.callId,
				functionId: identity.functionId,
				...(parentCallId === undefined ? {} : { parentCallId }),
				timestampMs: nowMs(),
				provenance,
				...(captured ? { args: captured } : { argsOmitted: true as const }),
			},
			extra,
		);
		stats.functionCallsCaptured += 1;
		const handleStarted = config.profileCosts ? nowMs() : 0;
		const handle = makeHandle(frame);
		if (config.profileCosts) {
			if (identity.captureClass === 'full') costs.entersFull += 1;
			else costs.entersStructure += 1;
			addCost(costs, 'handleAllocMs', handleStarted);
		}
		return handle;
	};

	const enterWithIdentity = (
		identity: FunctionIdentity,
		args?: ArrayLike<unknown>,
		omitValues?: boolean,
		callee?: object,
	): CallHandle => {
		const enterStarted = config.profileCosts ? nowMs() : 0;
		const liveArgs = args ?? emptyArgs;
		stats.functionCallsObserved += 1;

		const carrier = activeCarrier();
		if (carrier) {
			const execution = carrier.execution;
			const parentCallId = carrier.callId;
			const parentFn = carrier.functionId;
			execution.enterCount += 1;
			updateProfile(execution);
			const seen = execution.successCounts.get(repeatKey(identity.functionId, parentFn)) ?? 0;
			const cap = maxRepeatsFor(
				identity.captureClass,
				execution.captureProfile,
				config.maxCapturedCallsPerFunction,
			);
			const handle =
				seen >= cap
					? enterSparse(execution, identity, parentCallId, parentFn, callee)
					: enterRecorded(
							execution,
							identity,
							parentCallId,
							'observed',
							liveArgs,
							omitValues === true || identity.captureClass !== 'full',
							callee,
						);
			if (config.profileCosts) addCost(costs, 'enterMs', enterStarted);
			return handle;
		}

		const resolveStarted = config.profileCosts ? nowMs() : 0;
		const { execution, parentCallId, provenance } = resolveExecution();
		if (config.profileCosts) addCost(costs, 'resolveMs', resolveStarted);
		if (!recordingOpen(execution)) return passthrough;
		const parentFn = current?.functionId;
		execution.enterCount += 1;
		updateProfile(execution);
		const seen = execution.successCounts.get(repeatKey(identity.functionId, parentFn)) ?? 0;
		const cap = maxRepeatsFor(
			identity.captureClass,
			execution.captureProfile,
			config.maxCapturedCallsPerFunction,
		);
		const handle =
			seen >= cap
				? enterSparse(execution, identity, parentCallId, parentFn, callee)
				: enterRecorded(
						execution,
						identity,
						parentCallId,
						provenance,
						liveArgs,
						omitValues === true || identity.captureClass !== 'full',
						callee,
					);
		if (config.profileCosts) addCost(costs, 'enterMs', enterStarted);
		return handle;
	};

	const enterInner = (
		moduleIndex: number,
		planIndex: number,
		args?: ArrayLike<unknown>,
		omitValues?: boolean,
		plan?: EncodedFunctionPlan,
		callee?: object,
	): CallHandle => {
		const captureClass: CaptureClass =
			omitValues === true || args === undefined ? 'structure' : 'full';
		return enterWithIdentity(
			identityFromIndex(moduleIndex, planIndex, captureClass, plan),
			args,
			omitValues,
			callee,
		);
	};

	const enter = (
		moduleIndex: number,
		planIndex: number,
		args?: ArrayLike<unknown>,
		omitValues?: boolean,
		plan?: EncodedFunctionPlan,
		callee?: object,
	): CallHandle => {
		try {
			return enterInner(moduleIndex, planIndex, args, omitValues, plan, callee);
		} catch {
			return passthrough;
		}
	};

	const observe = (siteId: string | number, value: unknown) => {
		try {
			const observeStarted = config.profileCosts ? nowMs() : 0;
			if (config.profileCosts) costs.observeCalls += 1;
			if (current?.counted) {
				if (config.profileCosts) addCost(costs, 'observeMs', observeStarted);
				return value;
			}
			const execution = activeCarrier()?.execution ?? activeExecution();
			if (
				!execution ||
				!recordingOpen(execution) ||
				!frontierAllowsValues(execution) ||
				!hasValueBudget(execution)
			) {
				if (config.profileCosts) addCost(costs, 'observeMs', observeStarted);
				return value;
			}
			const captureStarted = config.profileCosts ? nowMs() : 0;
			const captured = captureValue(value);
			if (config.profileCosts) addCost(costs, 'captureMs', captureStarted);
			consumeValue(execution);
			appendEvent(
				execution,
				{
					type: 'expression_observed',
					siteId,
					...(current ? { callId: current.callId } : {}),
					timestampMs: nowMs(),
					value: captured,
				},
				estimateCapturedBytes(captured),
			);
			stats.expressionObservations += 1;
			if (config.profileCosts) addCost(costs, 'observeMs', observeStarted);
			return value;
		} catch {
			return value;
		}
	};

	const enterReactiveIdentity = (identity: FunctionIdentity): CallHandle => {
		try {
			return enterWithIdentity(identity, emptyArgs, true);
		} catch {
			return passthrough;
		}
	};

	const rememberReactiveSite = (id: number, identity: FunctionIdentity) => {
		registeredReactiveSites.set(id, identity);
		identities.set(identity.functionId, identity);
		identitiesBySite.set(id, identity);
		if (id >= reactiveSampled.length) {
			reactiveSampled.length = id + 1;
			reactiveInvocations.length = id + 1;
			reactiveHandles.length = id + 1;
		}
	};

	const reactiveRegister = (entries: unknown) => {
		if (!Array.isArray(entries)) return;
		for (const entry of entries) {
			if (typeof entry === 'number') {
				const identity =
					identitiesBySite.get(entry) ??
					({
						functionId: `r${entry}`,
						name: `r${entry}`,
						packageName: null,
						packageRelativePath: null,
						line: null,
						column: null,
						captureClass: 'reactive-sparse',
					} satisfies FunctionIdentity);
				rememberReactiveSite(entry, identity);
				continue;
			}
			if (!Array.isArray(entry) || typeof entry[0] !== 'number') continue;
			const id = entry[0];
			const functionId = typeof entry[1] === 'string' ? entry[1] : `r${id}`;
			const name = typeof entry[2] === 'string' ? entry[2] : functionId;
			rememberReactiveSite(id, {
				functionId,
				name,
				packageName: null,
				packageRelativePath: null,
				line: typeof entry[3] === 'number' ? entry[3] : null,
				column: typeof entry[4] === 'number' ? entry[4] : null,
				captureClass: 'reactive-sparse',
			});
		}
	};

	const reactiveHit = (id: number): boolean => {
		try {
			const hitStarted = config.profileCosts ? nowMs() : 0;
			stats.reactiveCallbackInvocations += 1;
			if (id >= reactiveInvocations.length) {
				reactiveSampled.length = id + 1;
				reactiveInvocations.length = id + 1;
				reactiveHandles.length = id + 1;
			}
			reactiveInvocations[id] = (reactiveInvocations[id] ?? 0) + 1;
			const identity = registeredReactiveSites.get(id);
			if (reactiveSampled[id]) {
				let owned = false;
				try {
					if (identity) {
						const carrier = activeCarrier();
						const resolved = carrier
							? {
									execution: carrier.execution,
									parentCallId: carrier.callId,
								}
							: resolveExecution();
						if (recordingOpen(resolved.execution)) {
							pushFrame(resolved.execution, identity, resolved.parentCallId, true, false, true);
							owned = true;
						}
					}
				} finally {
					reactiveOwned.push(owned);
				}
				if (config.profileCosts) addCost(costs, 'reactiveHitMs', hitStarted);
				return true;
			}
			reactiveOwned.push(false);
			if (!identity) {
				reactiveSampled[id] = true;
				if (config.profileCosts) addCost(costs, 'reactiveHitMs', hitStarted);
				return true;
			}
			reactiveHandles[id] = enterReactiveIdentity(identity);
			stats.reactiveRecordedEntries += 1;
			if (config.profileCosts) addCost(costs, 'reactiveHitMs', hitStarted);
			return false;
		} catch {
			return true;
		}
	};

	const reactiveLeave = (id: number, value?: unknown) => {
		try {
			const handle = reactiveHandles[id];
			if (!handle) return value;
			reactiveHandles[id] = undefined;
			reactiveSampled[id] = true;
			const result = handle.leave(value);
			handle.end();
			return result;
		} catch {
			return value;
		}
	};

	const reactiveThrow = (id: number, error: unknown) => {
		try {
			stats.reactiveThrows += 1;
			const handle = reactiveHandles[id];
			if (handle) {
				reactiveHandles[id] = undefined;
				handle.fail(error);
				handle.end();
				return;
			}
			const identity = registeredReactiveSites.get(id);
			if (current?.counted && identity && current.functionId === identity.functionId) {
				if (!current.threw) {
					current.threw = true;
					materializeThrowChain(current);
					recordThrow(
						current.execution,
						identity,
						error,
						current.callId,
						Math.max(0, (reactiveInvocations[id] ?? 1) - 1),
					);
				}
				return;
			}
			if (!identity) return;
			const resolved = resolveExecution();
			if (!recordingOpen(resolved.execution)) return;
			let enteredCallId: number | undefined;
			for (let index = resolved.execution.events.length - 1; index >= 0; index -= 1) {
				const event = resolved.execution.events[index];
				if (event?.type === 'function_enter' && event.functionId === identity.functionId) {
					enteredCallId = event.callId;
					break;
				}
			}
			if (enteredCallId === undefined) return;
			recordThrow(
				resolved.execution,
				identity,
				error,
				enteredCallId,
				Math.max(0, (reactiveInvocations[id] ?? 1) - 1),
			);
			if (resolved.execution.inFlight === 0) scheduleClose(resolved.execution);
		} catch {
			// Recorder failures must not replace the application's error.
		}
	};

	const reactiveDone = () => {
		try {
			const owned = reactiveOwned.pop() === true;
			if (!owned || !current?.counted || current.ended) return;
			const thrown = current.threw;
			endFrame(current);
			if (thrown) return;
			stats.reactiveSparseCounted += 1;
			if (config.profileCosts) costs.reactiveRepeats += 1;
		} catch {
			// Recorder failures must not replace the application's result.
		}
	};

	return {
		enter,
		registerIdentities,
		observe,
		reactiveRegister,
		reactiveHit,
		reactiveLeave,
		reactiveThrow,
		reactiveDone,
		noteStateWrite,
		noteStateRead,
		getHistory: () => [...history],
		getErrorState(error: unknown): ExecutionSnapshot | undefined {
			if (typeof error !== 'object' || error === null) return undefined;
			const execution = errors.get(error);
			if (!execution) return undefined;
			const snapshot = snapshotOf(execution, config.captureMode);
			snapshot.historyLinks = linkHistory(execution);
			return snapshot;
		},
		getState(): BrowserRuntimeState {
			return {
				open: [...open].map(summarize),
				recent: [...recent],
				snapshots: [...snapshots],
				history: [...history],
				stats: { ...stats, ...(config.profileCosts ? { costs: { ...costs } } : {}) },
			};
		},
		reset() {
			for (const execution of [...open]) closeExecution(execution);
			open.clear();
			recent.length = 0;
			snapshots.length = 0;
			history.length = 0;
			current = null;
			nextCallId = 1;
			nextExecution = 1;
			identities.clear();
			identitiesBySite.clear();
			registeredReactiveSites.clear();
			internedIds.clear();
			nextIntern = 1;
			reactiveHandles.length = 0;
			reactiveSampled.length = 0;
			reactiveInvocations.length = 0;
			reactiveOwned.length = 0;
			Object.assign(stats, emptyStats());
			Object.assign(costs, emptyCosts());
			resetJsonProducerAdopt();
		},
	};
};

const isolateHandle = (handle: CallHandle): CallHandle => ({
	leave: (value) => {
		try {
			return handle.leave(value);
		} catch {
			return value;
		}
	},
	fail: (error, liveArgs) => {
		try {
			handle.fail(error, liveArgs);
		} catch {
			// Recorder failures must not replace the application's error.
		}
	},
	end: () => {
		try {
			handle.end();
		} catch {
			// Recorder failures must not replace the application's result.
		}
	},
	run: <T>(callback: () => T): T => {
		let outcome: { kind: 'value'; value: T } | { kind: 'throw'; error: unknown } | undefined;
		const wrapped = (): T => {
			try {
				const value = callback();
				outcome = { kind: 'value', value };
				return value;
			} catch (error) {
				outcome = { kind: 'throw', error };
				throw error;
			}
		};
		try {
			handle.run(wrapped);
		} catch {
			// Recorder failures must not replace the customer result.
		}
		if (outcome?.kind === 'throw') throw outcome.error;
		if (outcome?.kind === 'value') return outcome.value;
		return callback();
	},
	suspend: (value) => {
		try {
			return handle.suspend(value);
		} catch {
			return value;
		}
	},
	// Rest args, not `arguments`: isolateHandle is an arrow and ESM has no arguments object.
	resume: (...restored: unknown[]) => {
		try {
			return restored.length === 0 ? handle.resume() : handle.resume(restored[0]);
		} catch {
			return restored[0];
		}
	},
});
