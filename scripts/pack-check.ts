import { join } from 'node:path';
import { $ } from 'bun';
import { SDK_ROOT } from './sdk-packages';

await $`bun ${join(SDK_ROOT, 'scripts/check-lockstep-versions.ts')}`;

for (const name of ['core', 'node', 'elysia', 'browser', 'sveltekit']) {
	const dir = join(SDK_ROOT, 'packages', name);
	console.log(`\n— @rasputin-ai/${name} —`);
	await $`npm run build`.cwd(dir);
	await $`npm pack --dry-run`.cwd(dir);
}

await $`bun ${join(SDK_ROOT, 'scripts/verify-pack-exports.ts')}`;
