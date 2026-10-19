import type {
	ExecutionRecorderOptions,
	ExecutionSourceExclusion,
} from './execution-recorder-types';
import { createSafeSerializer, type SafeSerializer } from './safe-serialize';
import { compileFreezeLimits, type FreezeLimits } from './value-freeze';

type SessionSettingsOverrides = {
	maxDepth?: number;
	maxObjectKeys?: number;
	maxArrayElements?: number;
	maxStringLength?: number;
	maxSerializedValueBytes?: number;
	maxCapturedCallsPerFunction?: number;
	maxExecutionHoldMs?: number;
	excludeSources?: string[];
	redactKeys?: string[];
	scrubPII?: boolean;
};

const BOUNDS = {
	maxDepth: { min: 1, max: 8 },
	maxObjectKeys: { min: 1, max: 100 },
	maxArrayElements: { min: 1, max: 100 },
	maxStringLength: { min: 32, max: 4000 },
	maxSerializedValueBytes: { min: 1024, max: 64 * 1024 },
	maxCapturedCallsPerFunction: { min: 1, max: 100 },
	maxExecutionHoldMs: { min: 1_000, max: 5 * 60_000 },
} as const;

const MAX_SERIALIZER_CACHE = 32;

const isRecord = (value: unknown): value is Record<string, unknown> =>
	typeof value === 'object' && value !== null && !Array.isArray(value);

const optionalFiniteNumber = (value: unknown): number | undefined =>
	typeof value === 'number' && Number.isFinite(value) ? value : undefined;

const optionalStringList = (value: unknown): string[] | undefined => {
	if (!Array.isArray(value)) return undefined;
	const out: string[] = [];
	for (const item of value) {
		if (typeof item !== 'string' || !item.trim()) continue;
		out.push(item.trim());
	}
	return out.length > 0 ? out : undefined;
};

const bounded = (value: number, min: number, max: number) =>
	Math.min(max, Math.max(min, Math.round(value)));

const clampToBounds = (
	requested: number | undefined,
	fallback: number,
	min: number,
	max: number,
) => {
	if (requested === undefined || !Number.isFinite(requested)) return fallback;
	return bounded(requested, min, max);
};

export const parseSessionSettings = (value: unknown): SessionSettingsOverrides | undefined => {
	if (!isRecord(value)) return undefined;
	const overrides: SessionSettingsOverrides = {};
	const maxDepth = optionalFiniteNumber(value.maxDepth);
	const maxObjectKeys = optionalFiniteNumber(value.maxObjectKeys);
	const maxArrayElements = optionalFiniteNumber(value.maxArrayElements);
	const maxStringLength = optionalFiniteNumber(value.maxStringLength);
	const maxSerializedValueBytes = optionalFiniteNumber(value.maxSerializedValueBytes);
	const maxCapturedCallsPerFunction = optionalFiniteNumber(value.maxCapturedCallsPerFunction);
	const maxExecutionHoldMs = optionalFiniteNumber(value.maxExecutionHoldMs);
	if (maxDepth !== undefined)
		overrides.maxDepth = bounded(maxDepth, BOUNDS.maxDepth.min, BOUNDS.maxDepth.max);
	if (maxObjectKeys !== undefined) {
		overrides.maxObjectKeys = bounded(
			maxObjectKeys,
			BOUNDS.maxObjectKeys.min,
			BOUNDS.maxObjectKeys.max,
		);
	}
	if (maxArrayElements !== undefined) {
		overrides.maxArrayElements = bounded(
			maxArrayElements,
			BOUNDS.maxArrayElements.min,
			BOUNDS.maxArrayElements.max,
		);
	}
	if (maxStringLength !== undefined) {
		overrides.maxStringLength = bounded(
			maxStringLength,
			BOUNDS.maxStringLength.min,
			BOUNDS.maxStringLength.max,
		);
	}
	if (maxSerializedValueBytes !== undefined) {
		overrides.maxSerializedValueBytes = bounded(
			maxSerializedValueBytes,
			BOUNDS.maxSerializedValueBytes.min,
			BOUNDS.maxSerializedValueBytes.max,
		);
	}
	if (maxCapturedCallsPerFunction !== undefined) {
		overrides.maxCapturedCallsPerFunction = bounded(
			maxCapturedCallsPerFunction,
			BOUNDS.maxCapturedCallsPerFunction.min,
			BOUNDS.maxCapturedCallsPerFunction.max,
		);
	}
	if (maxExecutionHoldMs !== undefined) {
		overrides.maxExecutionHoldMs = bounded(
			maxExecutionHoldMs,
			BOUNDS.maxExecutionHoldMs.min,
			BOUNDS.maxExecutionHoldMs.max,
		);
	}
	const excludeSources = optionalStringList(value.excludeSources);
	const redactKeys = optionalStringList(value.redactKeys);
	if (excludeSources) overrides.excludeSources = excludeSources;
	if (redactKeys) overrides.redactKeys = redactKeys;
	if (typeof value.scrubPII === 'boolean') overrides.scrubPII = value.scrubPII;
	return Object.keys(overrides).length > 0 ? overrides : undefined;
};

const clampSessionFreezeLimits = (
	overrides: SessionSettingsOverrides | undefined,
	processLimits: FreezeLimits,
): FreezeLimits => ({
	maxDepth: clampToBounds(
		overrides?.maxDepth,
		processLimits.maxDepth,
		BOUNDS.maxDepth.min,
		BOUNDS.maxDepth.max,
	),
	maxObjectKeys: clampToBounds(
		overrides?.maxObjectKeys,
		processLimits.maxObjectKeys,
		BOUNDS.maxObjectKeys.min,
		BOUNDS.maxObjectKeys.max,
	),
	maxArrayElements: clampToBounds(
		overrides?.maxArrayElements,
		processLimits.maxArrayElements,
		BOUNDS.maxArrayElements.min,
		BOUNDS.maxArrayElements.max,
	),
	maxStringLength: clampToBounds(
		overrides?.maxStringLength,
		processLimits.maxStringLength,
		BOUNDS.maxStringLength.min,
		BOUNDS.maxStringLength.max,
	),
	maxSerializedValueBytes: clampToBounds(
		overrides?.maxSerializedValueBytes,
		processLimits.maxSerializedValueBytes,
		BOUNDS.maxSerializedValueBytes.min,
		BOUNDS.maxSerializedValueBytes.max,
	),
});

const freezeLimitsFingerprint = (limits: FreezeLimits) =>
	`${limits.maxDepth}:${limits.maxObjectKeys}:${limits.maxArrayElements}:${limits.maxStringLength}:${limits.maxSerializedValueBytes}`;

const serializeSourceExclusions = (
	exclusions: readonly ExecutionSourceExclusion[] | undefined,
): string[] | undefined => {
	if (!exclusions?.length) return undefined;
	const out: string[] = [];
	for (const item of exclusions) {
		if (typeof item === 'string' && item.trim()) out.push(item.trim());
		else if (item instanceof RegExp) out.push(item.toString());
	}
	return out.length > 0 ? out : undefined;
};

export const reportedRecorderSettings = (
	options: ExecutionRecorderOptions | undefined,
	scrubPII?: boolean,
) => ({
	maxDepth: options?.maxDepth,
	maxObjectKeys: options?.maxObjectKeys,
	maxArrayElements: options?.maxArrayElements,
	maxStringLength: options?.maxStringLength,
	maxSerializedValueBytes: options?.maxSerializedValueBytes,
	maxEventsPerExecution: options?.maxEventsPerExecution,
	maxCapturedCallsPerFunction: options?.maxCapturedCallsPerFunction,
	maxActiveMemoryBytes: options?.maxActiveMemoryBytes,
	maxExecutionHoldMs: options?.maxExecutionHoldMs,
	maxRetainedErrorRecordings: options?.maxRetainedErrorRecordings,
	fullCaptureDurationMs: options?.adaptive?.fullCaptureDurationMs,
	recorder_enabled: options?.enabled !== false,
	excludeSources: serializeSourceExclusions(options?.excludeSources),
	redactKeys: options?.redactKeys,
	scrubPII: scrubPII === true,
});

export const createSerializerCache = (options: ExecutionRecorderOptions | undefined) => {
	const processLimits = compileFreezeLimits(options ?? {});
	const processFingerprint = freezeLimitsFingerprint(processLimits);
	const cache = new Map<string, SafeSerializer>();
	return {
		serializerFor: (
			overrides: SessionSettingsOverrides | undefined,
		): SafeSerializer | undefined => {
			const clamped = clampSessionFreezeLimits(overrides, processLimits);
			const fingerprint = freezeLimitsFingerprint(clamped);
			if (fingerprint === processFingerprint) return undefined;
			const existing = cache.get(fingerprint);
			if (existing) {
				cache.delete(fingerprint);
				cache.set(fingerprint, existing);
				return existing;
			}
			while (cache.size >= MAX_SERIALIZER_CACHE) {
				const oldest = cache.keys().next().value;
				if (oldest === undefined) break;
				cache.delete(oldest);
			}
			const created = createSafeSerializer(clamped);
			cache.set(fingerprint, created);
			return created;
		},
	};
};
