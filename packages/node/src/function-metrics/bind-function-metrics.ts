import { randomUUID } from 'node:crypto';
import {
	defaultIngestFetch,
	type FunctionMetricsOptions,
	type RasputinEnvironment,
	resolveEndpointUrls,
	type TransportFetch,
} from '@rasputin-ai/core';
import { createFunctionMetricsCollector } from './function-metrics-collector';
import {
	createFunctionMetricsExporter,
	type FunctionMetricsExporter,
} from './function-metrics-exporter';
import { installFunctionMetricDeclarationSink } from './install-function-metric-declaration-sink';

const SLOT = Symbol.for('rasputin.functionMetrics.runtime.v1');

export type FunctionMetricsBindings = {
	collector: ReturnType<typeof createFunctionMetricsCollector>;
	exporter: FunctionMetricsExporter;
};

type FunctionMetricsRuntime = FunctionMetricsBindings & {
	refs: number;
	identity: string;
	warnedMismatch: boolean;
};

const releasedHandles = new WeakSet<FunctionMetricsBindings>();

const isRuntime = (value: unknown): value is FunctionMetricsRuntime => {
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

const warnIncompatible = (runtime: FunctionMetricsRuntime) => {
	if (runtime.warnedMismatch) return;
	runtime.warnedMismatch = true;
	console.warn(
		'[rasputin] function metrics already running with a different configuration; this client will not collect function metrics',
	);
};

const createBindings = (input: {
	release: string;
	ingestToken: string;
	url: string;
	environment: RasputinEnvironment;
	fetch?: TransportFetch;
	sampledMeasurementFormat: boolean;
}): FunctionMetricsBindings => {
	installFunctionMetricDeclarationSink();

	const collector = createFunctionMetricsCollector({
		environment: input.environment,
		producerId: randomUUID(),
		release: input.release,
		sampledMeasurementFormat: input.sampledMeasurementFormat,
	});
	return {
		collector,
		exporter: createFunctionMetricsExporter({
			collector,
			url: input.url,
			ingestToken: input.ingestToken,
			fetch: input.fetch ?? defaultIngestFetch(),
		}),
	};
};

export const bindFunctionMetrics = (input: {
	options: FunctionMetricsOptions | undefined;
	clientEnabled: boolean;
	environment: RasputinEnvironment;
	release: string;
	ingestToken: string;
	apiUrl?: string;
	fetch?: TransportFetch;
	sampledMeasurementFormat?: boolean;
}): FunctionMetricsBindings | undefined => {
	if (!input.clientEnabled) return undefined;
	if (input.options?.enabled === false) return undefined;
	const release = input.release.trim().toLowerCase();
	if (!/^[0-9a-f]{7,40}$/.test(release)) return undefined;

	const url = resolveEndpointUrls(input.apiUrl).functionMetricsUrl;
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

export const releaseFunctionMetricsBindings = async (
	bindings: FunctionMetricsBindings | undefined,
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

export const resetFunctionMetricsBindings = async (): Promise<void> => {
	const existing = Reflect.get(globalThis, SLOT);
	Reflect.deleteProperty(globalThis, SLOT);
	if (isRuntime(existing)) await existing.exporter.close();
};
