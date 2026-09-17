import { mkdirSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';
import type { TargetState } from './target-state';

const writeJson = (path: string, value: unknown) => {
	mkdirSync(join(path, '..'), { recursive: true });
	writeFileSync(path, `${JSON.stringify(value, null, '\t')}\n`);
};

export const persistClientArtifacts = (
	artifactsDir: string,
	state: TargetState,
	release: string,
	debugImages: Array<{ debugId: string; fileName: string; map: unknown }> = [],
) => {
	writeJson(join(artifactsDir, 'artifacts.json'), {
		schema_version: 1,
		kind: 'browser',
		buildId: state.buildId,
		release,
		functions: [...state.functions.values()],
		identities: state.identities,
		verificationFailed: [...state.verificationFailed],
		debugImages,
	});
};

export const persistServerManifest = (
	artifactsDir: string,
	state: TargetState,
	release: string,
) => {
	writeJson(join(artifactsDir, 'server', 'instrumentation-manifest.json'), {
		schema_version: 1,
		kind: 'server',
		buildId: state.buildId,
		release,
		functions: [...state.functions.values()],
		identities: state.identities,
		verificationFailed: [...state.verificationFailed],
	});
};
