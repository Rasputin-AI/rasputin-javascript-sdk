import { randomUUID } from 'node:crypto';
import {
	defaultIngestFetch,
	type ExecutionMetricsOptions,
	type RasputinEnvironment,
	resolveEndpointUrls,
	type TransportFetch,
} from '@rasputin-ai/core';
import { createExecutionMetricsCollector } from './execution-metrics-collector';
import {
	createExecutionMetricsExporter,
	type ExecutionMetricsExporter,
} from './execution-metrics-exporter';

const SLOT = Symbol.for('rasputin.executionMetrics.runtime.v1');

export type ExecutionMetricsBindings = {
	collector: ReturnType<typeof createExecutionMetricsCollector>;
	exporter: ExecutionMetricsExporter;
};

type ExecutionMetricsRuntime = ExecutionMetricsBindings & {
	refs: number;
	identity: string;
	warnedMismatch: boolean;
};

const releasedHandles = new WeakSet<ExecutionMetricsBindings>();

const isRuntime = (value: unknown): value is ExecutionMetricsRuntime => {
	if (typeof value !== 'object' || value === null) return false;
	return (
		'collector' in value &&
		'exporter' in value &&
		'refs' in value &&
		'identity' in value &&
		'warnedMismatch' in value
	);
};

const bindingIdentity = (input: {
	ingestToken: string;
	url: string;
	environment: RasputinEnvironment;
	release: string;
	sampledMeasurementFormat: boolean;
}): string =>
	`${input.ingestToken}\n${input.url}\n${input.environment}\n${input.release}\n${input.sampledMeasurementFormat ? '1' : '0'}`;

const warnIncompatible = (runtime: ExecutionMetricsRuntime) => {
	if (runtime.warnedMismatch) return;
	runtime.warnedMismatch = true;
	console.warn(
		'[rasputin] execution metrics already running with a different configuration; this client will not collect execution metrics',
	);
};

const createBindings = (input: {
	release: string;
	ingestToken: string;
	url: string;
	environment: RasputinEnvironment;
	fetch?: TransportFetch;
	sampledMeasurementFormat: boolean;
}): ExecutionMetricsBindings => {
	const collector = createExecutionMetricsCollector({
		environment: input.environment,
		producerId: randomUUID(),
		release: input.release,
		sampledMeasurementFormat: input.sampledMeasurementFormat,
	});
	return {
		collector,
		exporter: createExecutionMetricsExporter({
			collector,
			url: input.url,
			ingestToken: input.ingestToken,
			fetch: input.fetch ?? defaultIngestFetch(),
		}),
	};
};

export const bindExecutionMetrics = (input: {
	options: ExecutionMetricsOptions | undefined;
	clientEnabled: boolean;
	environment: RasputinEnvironment;
	release: string;
	ingestToken: string;
	apiUrl?: string;
	fetch?: TransportFetch;
	sampledMeasurementFormat?: boolean;
}): ExecutionMetricsBindings | undefined => {
	if (!input.clientEnabled) return undefined;
	if (input.options?.enabled === false) return undefined;
	const release = input.release.trim().toLowerCase();
	if (!/^[0-9a-f]{7,40}$/.test(release)) return undefined;

	const url = resolveEndpointUrls(input.apiUrl).executionMetricsUrl;
	const sampledMeasurementFormat = input.sampledMeasurementFormat === true;

	const key = bindingIdentity({
		ingestToken: input.ingestToken,
		url,
		environment: input.environment,
		release,
		sampledMeasurementFormat,
	});

	const existing = Reflect.get(globalThis, SLOT);
	if (isRuntime(existing)) {
		if (existing.identity !== key) {
			warnIncompatible(existing);
			return undefined;
		}
		existing.refs += 1;
		return { collector: existing.collector, exporter: existing.exporter };
	}

	const bindings = createBindings({
		release,
		ingestToken: input.ingestToken,
		url,
		environment: input.environment,
		fetch: input.fetch,
		sampledMeasurementFormat,
	});

	Reflect.set(globalThis, SLOT, {
		...bindings,
		refs: 1,
		identity: key,
		warnedMismatch: false,
	});

	return bindings;
};

export const releaseExecutionMetricsBindings = async (
	bindings: ExecutionMetricsBindings | undefined,
): Promise<void> => {
	if (!bindings || releasedHandles.has(bindings)) return;
	releasedHandles.add(bindings);

	const existing = Reflect.get(globalThis, SLOT);

	if (isRuntime(existing) && existing.exporter === bindings.exporter) {
		existing.refs -= 1;
		if (existing.refs > 0) return;
		Reflect.deleteProperty(globalThis, SLOT);
	}

	await bindings.exporter.close();
};

export const resetExecutionMetricsBindings = async (): Promise<void> => {
	const existing = Reflect.get(globalThis, SLOT);
	Reflect.deleteProperty(globalThis, SLOT);
	if (isRuntime(existing)) await existing.exporter.close();
};
