import { mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { $ } from 'bun';
import {
	collectPublishedPackageMetadataErrors,
	readPackedPackageJson,
} from './sanitize-published-package-json';
import { SDK_ROOT } from './sdk-packages';

await $`bun ${join(SDK_ROOT, 'scripts/check-lockstep-versions.ts')}`;

for (const name of ['core', 'node', 'elysia', 'express', 'hono', 'sveltekit']) {
	const dir = join(SDK_ROOT, 'packages', name);
	console.log(`\n— @rasputin-ai/${name} —`);
	await $`npm run build`.cwd(dir);
	await $`npm pack --dry-run`.cwd(dir);
}

const sveltekitDir = join(SDK_ROOT, 'packages/sveltekit');
const packDir = mkdtempSync(join(tmpdir(), 'rasputin-sveltekit-pack-check-'));
try {
	const output = await $`npm pack --json --pack-destination ${packDir}`.cwd(sveltekitDir).text();
	const [result] = JSON.parse(output) as Array<{ filename?: string }>;
	if (!result?.filename?.endsWith('.tgz')) {
		throw new Error('npm pack produced no sveltekit tarball');
	}
	const packed = await readPackedPackageJson(join(packDir, result.filename));
	const metadataErrors = collectPublishedPackageMetadataErrors(packed);
	if (metadataErrors.length > 0) {
		for (const error of metadataErrors) console.error(error);
		process.exit(1);
	}
	console.log('Published @rasputin-ai/sveltekit package.json has no workspace: ranges');
} finally {
	rmSync(packDir, { recursive: true, force: true });
}

await $`bun ${join(SDK_ROOT, 'scripts/verify-pack-exports.ts')}`;
