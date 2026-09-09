import type { ExpectedCall } from './differential-oracle';
import type { DifferentialProgram } from './differential-programs';

const FORMS = [
	'function',
	'function-expression',
	'block-arrow',
	'concise-arrow',
	'method',
] as const;
const MODES = ['sync', 'async'] as const;
const RETURNS = ['value', 'throw'] as const;
const EXTRAS = ['plain', 'try-finally', 'nested'] as const;

type Form = (typeof FORMS)[number];
type Mode = (typeof MODES)[number];
type ReturnKind = (typeof RETURNS)[number];
type Extra = (typeof EXTRAS)[number];

const innerBody = (mode: Mode, ret: ReturnKind, extra: Extra): string => {
	const awaiter = mode === 'async' ? 'await Promise.resolve();' : '';
	const value =
		extra === 'try-finally' ? 'try { return x + 1 } finally { void 0 }' : 'return x + 1';
	const boom =
		extra === 'try-finally'
			? 'try { throw new Error("boom") } finally { void 0 }'
			: 'throw new Error("boom")';
	return ret === 'throw' ? `${awaiter}${boom}` : `${awaiter}${value}`;
};

const declareInner = (mode: Mode, form: Form, body: string): string => {
	const asyncKw = mode === 'async' ? 'async ' : '';
	if (form === 'function') return `${asyncKw}function inner(x){ ${body} }`;
	if (form === 'function-expression') return `const inner = ${asyncKw}function (x){ ${body} }`;
	if (form === 'block-arrow') return `const inner = ${asyncKw}(x) => { ${body} }`;
	if (form === 'concise-arrow') {
		if (body.includes('throw') || body.includes('try') || body.includes('await')) {
			return `const inner = ${asyncKw}(x) => { ${body} }`;
		}
		return `const inner = ${asyncKw}(x) => x + 1`;
	}
	return `const service = { ${asyncKw}inner(x){ ${body} } }`;
};

const innerCallee = (form: Form): string => (form === 'method' ? 'service.inner' : 'inner');

const declareMid = (mode: Mode, form: Form): string => {
	const call = mode === 'async' ? `await ${innerCallee(form)}(x)` : `${innerCallee(form)}(x)`;
	return mode === 'async'
		? `async function mid(x){ return ${call} }`
		: `function mid(x){ return ${call} }`;
};

const callInner = (mode: Mode, form: Form, extra: Extra): string => {
	const target = extra === 'nested' ? 'mid' : innerCallee(form);
	return mode === 'async' ? `await ${target}(2)` : `${target}(2)`;
};

export const generatedDifferentialPrograms = (): DifferentialProgram[] => {
	const programs: DifferentialProgram[] = [];
	for (const mode of MODES) {
		for (const form of FORMS) {
			for (const ret of RETURNS) {
				for (const extra of EXTRAS) {
					if (form === 'concise-arrow' && extra === 'try-finally') continue;
					const body = innerBody(mode, ret, extra);
					const inner = declareInner(mode, form, body);
					const mid = extra === 'nested' ? declareMid(mode, form) : '';
					const call = callInner(mode, form, extra);
					const runFn =
						ret === 'throw'
							? `${mode === 'async' ? 'async ' : ''}function run(){ try { return ${call} } catch (e) { return e.message } }`
							: `${mode === 'async' ? 'async ' : ''}function run(){ return ${call} }`;
					const expectTrace: ExpectedCall[] = [{ name: 'run', parent: null, args: [] }];
					if (ret === 'throw') expectTrace[0]!.returned = 'boom';
					else expectTrace[0]!.returned = 3;
					if (extra === 'nested') {
						expectTrace.push({
							name: 'mid',
							parent: 'run',
							args: [2],
							...(ret === 'throw' ? { threw: {} } : { returned: 3 }),
						});
						expectTrace.push({
							name: 'inner',
							parent: 'mid',
							args: [2],
							...(ret === 'throw' ? { threw: { message: 'boom' } } : { returned: 3 }),
						});
					} else {
						expectTrace.push({
							name: 'inner',
							parent: 'run',
							args: [2],
							...(ret === 'throw' ? { threw: { message: 'boom' } } : { returned: 3 }),
						});
					}
					programs.push({
						id: `gen-${mode}-${form}-${ret}-${extra}`,
						source: [inner, mid, runFn].filter(Boolean).join('\n'),
						fileName: `gen-${mode}-${form}-${ret}-${extra}.js`,
						run: 'run()',
						expectTrace,
					});
				}
			}
		}
	}
	return programs;
};

const AWAIT_BODIES = [
	['return', 'return await Promise.resolve(x)'],
	['arg', 'return Number(await Promise.resolve(x))'],
	['cond', 'return (await Promise.resolve(x)) > 0 ? x : 0'],
	['binary', 'return (await Promise.resolve(x)) + 1'],
	['nested', 'return await Promise.resolve(await Promise.resolve(x))'],
	['try', 'try { return await Promise.resolve(x) } catch { return 0 }'],
	['reject', 'try { return await Promise.reject(new Error("x")) } catch (e) { return e.message }'],
	['finally', 'try { return await Promise.resolve(x) } finally { void 0 }'],
] as const;

export const generatedAwaitPositionPrograms = (): DifferentialProgram[] => {
	const programs: DifferentialProgram[] = [];
	for (const form of FORMS) {
		for (const [position, body] of AWAIT_BODIES) {
			const inner = declareInner('async', form, body);
			const runFn = `async function run(){ return await ${innerCallee(form)}(2) }`;
			const returned = position === 'binary' ? 3 : position === 'reject' ? 'x' : 2;
			programs.push({
				id: `gen-await-${form}-${position}`,
				source: `${inner}\n${runFn}`,
				fileName: `gen-await-${form}-${position}.js`,
				run: 'run()',
				expectTrace: [
					{ name: 'run', parent: null, args: [], returned },
					{ name: 'inner', parent: 'run', args: [2], returned },
				],
			});
		}
	}
	return programs;
};

const CONCISE_AWAIT_BODIES = [
	['direct', 'await Promise.resolve(x)', 2],
	['paren', '(await Promise.resolve(x))', 2],
	['call', 'Number(await Promise.resolve(x))', 2],
	['binary', '(await Promise.resolve(x)) + 1', 3],
	['cond', '(await Promise.resolve(x)) > 0 ? x : 0', 2],
] as const;

export const generatedConciseAwaitPrograms = (): DifferentialProgram[] =>
	CONCISE_AWAIT_BODIES.map(([position, body, returned]) => ({
		id: `gen-concise-await-${position}`,
		source: `const inner = async (x) => ${body}\nasync function run(){ return await inner(2) }`,
		fileName: `gen-concise-await-${position}.js`,
		run: 'run()',
		expectTrace: [
			{ name: 'run', parent: null, args: [], returned },
			{ name: 'inner', parent: 'run', args: [2], returned },
		],
	}));
