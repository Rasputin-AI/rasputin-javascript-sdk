import { resolve } from 'node:path';
import { transformSource } from '@rasputin-ai/instrumentation';

const cases: Array<{ name: string; source: string; run: string }> = [
	{
		name: 'paren',
		source: `let calls = 0
function notify(x) {
  if (!x) return
  (x.callbacks || []).forEach(cb => cb())
}
function run() {
  const out = {}
  try { notify(null); out.falsy = 'ok' } catch (e) { out.falsy = e.constructor.name }
  notify({ callbacks: [() => { calls++ }] })
  out.truthy = calls
  return out
}
`,
		run: 'run()',
	},
	{
		name: 'bracket',
		source: `let calls = 0
function pick(x) {
  if (!x) return
  [x.a, x.b].forEach(v => { calls += v })
}
function run() {
  const out = {}
  try { pick(0); out.falsy = 'ok' } catch (e) { out.falsy = e.constructor.name }
  pick({ a: 1, b: 2 })
  out.truthy = calls
  return out
}
`,
		run: 'run()',
	},
	{
		name: 'template',
		source: `function f() {
  if (true) return
  \`t\`
}
function run() {
  try { return { v: f() } } catch (e) { return { v: e.constructor.name } }
}
`,
		run: 'run()',
	},
	{
		name: 'plus',
		source: `function f(x) {
  if (true) return
  +x
}
function run() { return { v: f(3) } }
`,
		run: 'run()',
	},
	{
		name: 'minus',
		source: `function f(x) {
  if (true) return
  -x
}
function run() { return { v: f(3) } }
`,
		run: 'run()',
	},
	{
		name: 'slash',
		source: `function f(x) {
  if (true) return
  /x/.test(x)
}
function run() {
  try { return { v: f('x') } } catch (e) { return { v: e.constructor.name } }
}
`,
		run: 'run()',
	},
	{
		name: 'bang',
		source: `function f(x) {
  if (true) return
  !x
}
function run() { return { v: f(0) } }
`,
		run: 'run()',
	},
	{
		name: 'ident',
		source: `let side = 0
function f() {
  if (true) return
  side++
}
function run() { return { v: f(), side } }
`,
		run: 'run()',
	},
	{
		name: 'member',
		source: `const o = { n: 1 }
function f() {
  if (true) return
  o.n
}
function run() { return { v: f() } }
`,
		run: 'run()',
	},
	{
		name: 'unbraced-if',
		source: `function f(x) {
  if (!x) return
  else return 2
}
function run() { return { a: f(0), b: f(1) } }
`,
		run: 'run()',
	},
];

const invoke = (code: string, run: string) => {
	try {
		return { kind: 'value', value: new Function(`${code}; return ${run};`)() };
	} catch (error) {
		return {
			kind: 'throw',
			name: error instanceof Error ? error.constructor.name : 'unknown',
			message: error instanceof Error ? error.message : String(error),
		};
	}
};

const results: Record<string, { accepted: boolean; same: boolean; plain: unknown; inst: unknown }> =
	{};
for (const item of cases) {
	const transformed = transformSource(item.source, {
		filePath: resolve(`packages/node/tests/auto-instrumentation/fixtures/asi-${item.name}.js`),
	});
	const plain = invoke(item.source, item.run);
	const inst = transformed ? invoke(transformed.code, item.run) : { kind: 'refused' };
	results[item.name] = {
		accepted: Boolean(transformed),
		same: JSON.stringify(plain) === JSON.stringify(inst),
		plain,
		inst,
	};
}
process.stdout.write(JSON.stringify(results));
