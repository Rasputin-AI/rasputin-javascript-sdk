import { rmSync } from 'node:fs';
import { join } from 'node:path';
import { fileURLToPath } from 'node:url';
import { $ } from 'bun';

const fixtureRoot = join(fileURLToPath(new URL('.', import.meta.url)), '..');
const sdkRoot = join(fixtureRoot, '..');

// Fixture builds replace these workspace links with typeless vendor copies.
// bun install --frozen-lockfile leaves those copies in place ("no changes").
rmSync(join(fixtureRoot, 'node_modules', '@rasputin-ai'), { recursive: true, force: true });
await $`bun install --frozen-lockfile`.cwd(sdkRoot);
