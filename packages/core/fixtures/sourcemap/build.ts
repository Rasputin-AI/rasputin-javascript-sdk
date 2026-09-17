import { mkdirSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { dirname, join, resolve } from 'node:path';
import { fileURLToPath } from 'node:url';
import { $ } from 'bun';

const root = dirname(fileURLToPath(import.meta.url));
const tscOut = join(root, 'tsc-out');
const bunOut = join(root, 'bun-out');
const typescriptCli = resolve(root, '../../../../node_modules/typescript/bin/tsc');

rmSync(tscOut, { recursive: true, force: true });
rmSync(bunOut, { recursive: true, force: true });
mkdirSync(bunOut, { recursive: true });

await $`bun ${typescriptCli} -p ${join(root, 'tsconfig.json')}`.cwd(root);
await $`bun build ${join(root, 'src/checkout.ts')} --outdir ${bunOut} --sourcemap=linked --target=node`;

const tscJs = readFileSync(join(tscOut, 'checkout.js'), 'utf8');
const tscMap = readFileSync(join(tscOut, 'checkout.js.map'));
const inline = tscJs.replace(
	/\/\/[#@]\s*sourceMappingURL=\S+\s*$/m,
	`//# sourceMappingURL=data:application/json;base64,${tscMap.toString('base64')}`,
);
writeFileSync(join(root, 'inline.js'), inline);

console.log('sourcemap fixtures built');
