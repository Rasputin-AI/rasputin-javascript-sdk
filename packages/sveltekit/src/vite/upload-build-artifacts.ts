import {
	INSTRUMENTATION_MANIFEST_SCHEMA_VERSION,
	type InstrumentationManifestContent,
	sourceLocatorKey,
} from '@rasputin-ai/core';
import type { TargetState } from './target-state';

const packageNameOf = (plan: readonly unknown[]): string | undefined => {
	const value = plan[2];
	return typeof value === 'string' && value ? value : undefined;
};

const packagePathOf = (plan: readonly unknown[]): string | undefined => {
	const value = plan[3];
	return typeof value === 'string' && value ? value : undefined;
};

export const snapshotServerInstrumentationManifest = (
	state: TargetState,
): InstrumentationManifestContent => {
	const sources = new Map<string, InstrumentationManifestContent['sources'][number]>();

	for (const delta of state.deltas.values()) {
		for (const fn of delta.functions) {
			const packageRelativePath = packagePathOf(fn.plan);
			if (!packageRelativePath) continue;
			const packageName = packageNameOf(fn.plan);
			const source = {
				packageRelativePath,
				...(packageName ? { packageName } : {}),
			};
			const key = sourceLocatorKey(source);
			if (sources.has(key)) continue;
			sources.set(key, source);
		}
	}

	return {
		schema_version: INSTRUMENTATION_MANIFEST_SCHEMA_VERSION,
		sources: [...sources.values()],
	};
};
