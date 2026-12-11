/**
 * Static function counting for tooling. It parses source text and never loads or runs it. This is a
 * separate entry point so that SDK startup does not load the TypeScript transformer.
 */
import { transformSource } from '@rasputin-ai/instrumentation';

export { SDK_VERSION } from './sdk-meta';

export type SourceFunctionCounts = {
	total: number;
	instrumentable: number;
	skippedByReason: Record<string, number>;
};

export const analyzeSource = (source: string, filePath: string): SourceFunctionCounts => {
	const functions = transformSource(source, { filePath })?.delta.functions ?? [];
	const skippedByReason: Record<string, number> = {};

    let instrumentable = 0;
	for (const fn of functions) {
		if (fn.instrumented === false) {
			const reason = fn.skipReason ?? 'unknown';
			skippedByReason[reason] = (skippedByReason[reason] ?? 0) + 1;
			continue;
		}
		instrumentable += 1;
	}

    return { total: functions.length, instrumentable, skippedByReason };
};
