import { cpSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join, resolve } from 'node:path';
import { $ } from 'bun';

export type IsolatedSourceMapFixture = {
	root: string;
	cleanup: () => void;
};

/** Build generated source-map files in a unique directory so parallel test files cannot race. */
export const createIsolatedSourceMapFixture = async (): Promise<IsolatedSourceMapFixture> => {
	const templateRoot = join(import.meta.dir, '../fixtures/sourcemap');
	const root = mkdtempSync(join(tmpdir(), 'rasputin-sourcemap-fixture-'));
	const typescriptCli = resolve(import.meta.dir, '../../../node_modules/typescript/bin/tsc');

	cpSync(join(templateRoot, 'src'), join(root, 'src'), { recursive: true });
	cpSync(join(templateRoot, 'tsconfig.json'), join(root, 'tsconfig.json'));

	await $`bun ${typescriptCli} -p ${join(root, 'tsconfig.json')}`.cwd(root);
	await $`bun build ${join(root, 'src/checkout.ts')} --outdir ${join(root, 'bun-out')} --sourcemap=linked --target=node`;

	const tscJavaScript = readFileSync(join(root, 'tsc-out/checkout.js'), 'utf8');
	const tscSourceMap = readFileSync(join(root, 'tsc-out/checkout.js.map'));
	const inline = tscJavaScript.replace(
		/\/\/[#@]\s*sourceMappingURL=\S+\s*$/m,
		`//# sourceMappingURL=data:application/json;base64,${tscSourceMap.toString('base64')}`,
	);
	writeFileSync(join(root, 'inline.js'), inline);

	return {
		root,
		cleanup: () => rmSync(root, { recursive: true, force: true }),
	};
};
