/**
 * Capture real stack strings from Bun and Node, then rewrite absolute paths
 * to /APP_ROOT so fixtures stay portable.
 *
 *   bun core/fixtures/_gen/capture-stacks.ts
 *   node --experimental-strip-types core/fixtures/_gen/capture-stacks.ts
 */
import { writeFileSync } from 'node:fs';
import { dirname, join, resolve } from 'node:path';
import { fileURLToPath, pathToFileURL } from 'node:url';
import { anonThrow, asyncThrow, namedThrow, throwFromLib } from './sample.ts';

const here = dirname(fileURLToPath(import.meta.url));
const repoRoot = resolve(here, '../../..');
const outDir = join(here, '..', 'stacks');
const runtime = typeof Bun !== 'undefined' ? 'bun' : 'node';

const toPortable = (stack: string) => {
	const winRoot = repoRoot.replaceAll('\\', '\\\\');
	const posixRoot = repoRoot.replaceAll('\\', '/');
	const fileUrlRoot = pathToFileURL(repoRoot).href;

	return stack
		.replaceAll(fileUrlRoot, 'file:///APP_ROOT')
		.replaceAll(new RegExp(winRoot, 'g'), '/APP_ROOT')
		.replaceAll(posixRoot, '/APP_ROOT')
		.replaceAll('\\', '/');
};

const capture = async (name: string, fn: () => unknown) => {
	try {
		await fn();
	} catch (error) {
		const stack = error instanceof Error ? String(error.stack) : String(error);
		writeFileSync(join(outDir, `${runtime}-${name}.txt`), `${toPortable(stack)}\n`);
		console.log(`wrote ${runtime}-${name}.txt`);
	}
};

await capture('named', namedThrow);
await capture('anon', anonThrow);
await capture('async', asyncThrow);
await capture('node-modules', throwFromLib);
