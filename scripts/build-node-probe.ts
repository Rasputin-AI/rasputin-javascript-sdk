import { spawnSync } from 'node:child_process';

// bun test --isolate caches FDs that in-process Bun.build then closes on Linux.
export const buildNodeProbe = (entrypoint: string, outfile: string): string => {
	const result = spawnSync(
		process.execPath,
		['build', entrypoint, '--target=node', '--format=esm', '--outfile', outfile],
		{ encoding: 'utf8' },
	);
	if (result.status !== 0) {
		throw new Error(result.stderr || result.stdout || `node probe build failed: ${entrypoint}`);
	}
	return outfile;
};
