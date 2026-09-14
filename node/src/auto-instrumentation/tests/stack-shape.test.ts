import { describe, expect, test } from 'bun:test';
import { spawnSync } from 'node:child_process';
import { resolve } from 'node:path';
import { transformSource } from '@rasputin-ai/instrumentation';
import { foldSyntheticFrames } from '../../../../core/src/parse-stack/fold-synthetic-frames';
import { parseStack } from '../../../../core/src/parse-stack/parse-stack';

const fixture = (name: string) => resolve('node/src/auto-instrumentation/tests/fixtures', name);

const transform = (source: string, fileName: string) => {
	const transformed = transformSource(source, { filePath: fixture(fileName) });
	if (!transformed) throw new Error(`transform failed for ${fileName}`);
	return transformed.code;
};

const normalizeFn = (raw: string | undefined): string => {
	if (!raw) return '';
	return raw
		.trim()
		.replace(/^(async|new|get|set|bound)\s+/, '')
		.replace(/^Object\./, '')
		.replace(/\s+\[as .+\]$/, '');
};

const isEngineFrame = (file: string | undefined): boolean => {
	if (!file) return true;
	return (
		file.startsWith('node:') ||
		file.startsWith('bun:') ||
		file.includes('node_modules') ||
		file.includes('runScriptIn') ||
		file === 'native'
	);
};

const foldedCustomerNames = (stack: string): string[] =>
	foldSyntheticFrames(parseStack(stack))
		.map((frame) => normalizeFn(frame.function))
		.filter((name) => name.length > 0);

const rawCustomerNames = (stack: string): string[] =>
	parseStack(stack)
		.filter((frame) => !isEngineFrame(frame.file))
		.map((frame) => normalizeFn(frame.function))
		.filter((name) => name.length > 0);

const culprit = (stack: string): string => {
	const frame = foldSyntheticFrames(parseStack(stack)).find(
		(item) => item.function && !isEngineFrame(item.file),
	);
	return normalizeFn(frame?.function);
};

const assertCustomerFramesKept = (stack: string, required: string[]) => {
	const raw = rawCustomerNames(stack);
	const folded = foldedCustomerNames(stack);
	for (const name of required) {
		if (raw.includes(name)) expect(folded, `folded dropped ${name}`).toContain(name);
	}
	expect(folded).not.toContain('__rasputinShell__');
	expect(folded).not.toContain('__rasputinHandleRun__');
};

const nodeStack = (code: string, expr: string, extraArgs: string[] = []): string => {
	const result = spawnSync(
		'node',
		[...extraArgs, '-e', `${code};(${expr}).then(()=>{},e=>process.stdout.write(e.stack||''))`],
		{
			encoding: 'utf8',
			env: { ...process.env, RASPUTIN_SUPPRESS_ASYNC_CONTEXT_FRAME_WARNING: '1' },
		},
	);
	expect(result.status, result.stderr).toBe(0);
	return result.stdout;
};

const cases = {
	'run-before-await': {
		source: `async function run(){ throw new Error('sync-throw') }`,
		expr: 'run()',
		required: ['run'],
		culprit: 'run',
	},
	'inner-from-run': {
		source: `async function inner(){ await Promise.resolve(); throw new Error('from-inner') }
async function run(){ await Promise.resolve(); return await inner() }`,
		expr: 'run()',
		required: ['inner', 'run'],
		culprit: 'inner',
	},
	'run-after-await': {
		source: `async function run(){ await Promise.resolve(); throw new Error('after-await') }`,
		expr: 'run()',
		required: ['run'],
		culprit: 'run',
	},
	'object-run': {
		source: `const service = { async run(){ throw new Error('object-run') } }
function start(){ return service.run() }`,
		expr: 'start()',
		required: ['run'],
		culprit: 'run',
	},
	'nested-shells': {
		source: `async function inner(){ await Promise.resolve(); throw new Error('deep') }
async function middle(){ await Promise.resolve(); return await inner() }
async function outer(){ await Promise.resolve(); return await middle() }`,
		expr: 'outer()',
		required: ['inner'],
		culprit: 'inner',
	},
} as const;

describe('async shell stack shape', () => {
	for (const [id, spec] of Object.entries(cases)) {
		test(`Bun keeps customer frames for ${id}`, async () => {
			const code = transform(spec.source, `stack-${id}.js`);
			const api = new Function(`${code}; return { ${spec.expr.replace('()', '')} };`)() as Record<
				string,
				() => Promise<never>
			>;
			const fn = api[spec.expr.replace('()', '')];
			if (!fn) throw new Error(`missing ${spec.expr}`);
			const stack = await fn().then(
				() => '',
				(error: Error) => error.stack ?? '',
			);
			assertCustomerFramesKept(stack, [...spec.required]);
			if (rawCustomerNames(stack).includes(spec.culprit)) {
				expect(culprit(stack)).toBe(spec.culprit);
			}
		});

		test(`Node legacy ALS keeps customer frames for ${id}`, () => {
			const code = transform(spec.source, `stack-node-${id}.js`);
			const stack = nodeStack(code, spec.expr);
			assertCustomerFramesKept(stack, [...spec.required]);
			if (rawCustomerNames(stack).includes(spec.culprit)) {
				expect(culprit(stack)).toBe(spec.culprit);
			}
		});

		test(`Node AsyncContextFrame keeps customer frames for ${id}`, () => {
			const code = transform(spec.source, `stack-acf-${id}.js`);
			const stack = nodeStack(code, spec.expr, ['--experimental-async-context-frame']);
			assertCustomerFramesKept(stack, [...spec.required]);
			if (rawCustomerNames(stack).includes(spec.culprit)) {
				expect(culprit(stack)).toBe(spec.culprit);
			}
		});
	}
});
