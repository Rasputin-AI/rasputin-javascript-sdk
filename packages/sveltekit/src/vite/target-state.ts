import { createClientCompileId, createServerCompileId } from './build-identity';
import type { ViteBuildTarget } from './identify-environment';

export type TargetManifestFunction = {
	functionId: string;
	name: string;
	filePath: string;
	line: number | null;
	column: number | null;
	captureClass?: string;
	captureReason?: string;
};

export type TargetIdentity = {
	compactId: string;
	functionId: string;
	name: string;
	filePath: string;
	moduleIndex: number;
	planIndex: number;
};

export type TargetState = {
	target: ViteBuildTarget;
	buildId: string;
	functions: Map<string, TargetManifestFunction>;
	identities: TargetIdentity[];
	files: Map<string, { functionIds: string[] }>;
	verificationFailed: Set<string>;
	nextModuleIndex: number;
	emitIds: { value: number };
	reactiveIds: { value: number };
};

export const createTargetState = (
	target: ViteBuildTarget,
	explicitBuildId?: string,
): TargetState => ({
	target,
	buildId:
		explicitBuildId || (target === 'client' ? createClientCompileId() : createServerCompileId()),
	functions: new Map(),
	identities: [],
	files: new Map(),
	verificationFailed: new Set(),
	nextModuleIndex: 0,
	emitIds: { value: 1 },
	reactiveIds: { value: 1 },
});

export const forgetModule = (state: TargetState, filePath: string) => {
	const previous = state.files.get(filePath);
	if (!previous) return;
	for (const functionId of previous.functionIds) state.functions.delete(functionId);
	state.identities = state.identities.filter((item) => item.filePath !== filePath);
	state.files.delete(filePath);
	state.verificationFailed.delete(filePath);
};

export const recordModule = (
	state: TargetState,
	filePath: string,
	functions: TargetManifestFunction[],
	identities: TargetIdentity[],
) => {
	forgetModule(state, filePath);
	for (const fn of functions) state.functions.set(fn.functionId, fn);
	state.identities.push(...identities);
	state.files.set(filePath, { functionIds: functions.map((fn) => fn.functionId) });
};
