import { copyFileSync, existsSync } from 'node:fs';
import { join } from 'node:path';
import { $ } from 'bun';
import { collectLockstepErrors } from './check-lockstep-versions';
import {
	PUBLISHABLE_PACKAGES,
	packageDir,
	readPackageJson,
	SDK_ROOT,
	writeSdkManifestVersion,
} from './sdk-packages';

writeSdkManifestVersion(readPackageJson('core').version);

const generateMeta = join(SDK_ROOT, 'scripts/generate-sdk-meta.ts');
for (const name of PUBLISHABLE_PACKAGES) {
	await $`bun ${generateMeta} ${packageDir(name)}`;
}

const errors = collectLockstepErrors();
if (errors.length > 0) {
	for (const error of errors) console.error(error);
	process.exit(1);
}

const coreChangelog = join(packageDir('core'), 'CHANGELOG.md');
const sdkChangelog = join(SDK_ROOT, 'CHANGELOG.md');
if (existsSync(coreChangelog)) {
	copyFileSync(coreChangelog, sdkChangelog);
}

console.log(`SDK post-version sync OK (${readPackageJson('core').version})`);
