import type { InstrumentationManifestDelta } from '@rasputin-ai/instrumentation';
import { createServerCompileId } from './build-identity';

export type TargetState = {
	buildId: string;
	files: Set<string>;
	verificationFailed: Set<string>;
	deltas: Map<string, InstrumentationManifestDelta>;
};

export const createTargetState = (explicitBuildId?: string): TargetState => ({
	buildId: explicitBuildId || createServerCompileId(),
	files: new Set(),
	verificationFailed: new Set(),
	deltas: new Map(),
});

export const forgetModule = (state: TargetState, filePath: string) => {
	state.files.delete(filePath);
	state.deltas.delete(filePath);
	state.verificationFailed.delete(filePath);
};

export const recordModule = (
	state: TargetState,
	filePath: string,
	delta: InstrumentationManifestDelta,
) => {
	forgetModule(state, filePath);
	state.files.add(filePath);
	state.deltas.set(filePath, delta);
};
