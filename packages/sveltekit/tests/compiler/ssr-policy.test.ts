import { describe, expect, test } from 'bun:test';
import { transformSource } from '@rasputin-ai/instrumentation';
import { decideSvelteSsrFunction, recognizeSvelteSsrModule } from '../../src/compiler/ssr-policy';
import { rasputin } from '../../src/vite/plugin';
import { callPluginHook } from '../vite/call-plugin-hook';
import { compile, compileModule } from './svelte-compiler';

const required = {
	release: 'a39498e31207580763ebac2c752a82fdb30b133b',
};

const svelteTransform = () => {
	const transform = rasputin(required)[1]?.transform;
	if (typeof transform === 'function') return transform;
	if (
		transform &&
		typeof transform === 'object' &&
		'handler' in transform &&
		typeof transform.handler === 'function'
	) {
		return transform.handler;
	}
	throw new Error('missing svelte transform');
};

const instrumentSsr = (source: string, filePath: string) => {
	if (!recognizeSvelteSsrModule(source, filePath)) {
		return { code: source, recognized: false, delta: undefined };
	}
	const transformed = transformSource(source, {
		filePath,
		decideFunction: decideSvelteSsrFunction,
	});
	return {
		code: transformed?.code ?? source,
		recognized: true,
		delta: transformed?.delta,
	};
};

const pageSource = `<script>
  export function formatName(name) { return name.toUpperCase(); }
  let count = $state(0);
  const doubled = $derived(count * 2);
  function boom() { throw new Error('ssr boom'); }
  function label() { return 'page'; }
</script>
<p>{formatName('x')} {doubled} {label()}</p>
`;

const layoutSource = `<script>
  let { children } = $props();
  function label() { return 'layout'; }
</script>
<div>{label()}{@render children()}</div>
`;

const eachSource = `<script>
  let items = $state(['a']);
  function title(item) { return item.toUpperCase(); }
</script>
{#each items as item}
  <p>{title(item)}</p>
{/each}
`;

const snippetSource = `<script>
  function caption() { return 'cap'; }
</script>
{#snippet item(name)}
  <span>{name} {caption()}</span>
{/snippet}
{@render item('x')}
`;

describe('svelte SSR compiler policy', () => {
	test('recognizes compiled Svelte 5 server components and rune modules', () => {
		const page = compile(pageSource, { filename: 'Page.svelte', generate: 'server' }).js.code;
		const module = compileModule(
			`
export function formatName(name) { return name.toUpperCase(); }
let count = $state(0);
const doubled = $derived(count * 2);
export function readDoubled() { return doubled; }
`,
			{ filename: 'helpers.svelte.ts', generate: 'server' },
		).js.code;
		expect(recognizeSvelteSsrModule(page, 'Page.svelte')).toBe(true);
		expect(recognizeSvelteSsrModule(module, 'helpers.svelte.ts')).toBe(true);
	});

	test('leaves unknown and unvalidated SSR shapes unchanged', () => {
		const svelte4 = `import { create_ssr_component } from 'svelte/internal';
export default create_ssr_component(function Page($$result, $$props, $$bindings) {
  function formatName(name) { return name.toUpperCase(); }
  return \`<p>\${formatName('x')}</p>\`;
});`;
		const clientShaped = compile(pageSource, {
			filename: 'Page.svelte',
			generate: 'client',
		}).js.code;
		const asyncDefault = `import * as $ from 'svelte/internal/server';
export default async function Page($$renderer, $$props) {
  function formatName(name) { return name.toUpperCase(); }
}`;
		const noRenderer = `import * as $ from 'svelte/internal/server';
export default function Page($$result, $$props) {
  function formatName(name) { return name.toUpperCase(); }
}`;
		expect(instrumentSsr(svelte4, 'Legacy.svelte').code).toBe(svelte4);
		expect(instrumentSsr(clientShaped, 'Page.svelte').code).toBe(clientShaped);
		expect(instrumentSsr(asyncDefault, 'Page.svelte').code).toBe(asyncDefault);
		expect(instrumentSsr(noRenderer, 'Page.svelte').code).toBe(noRenderer);
		expect(instrumentSsr('export function load() { return 1 }', 'Page.svelte').code).toBe(
			'export function load() { return 1 }',
		);
	});

	test('instruments user functions and skips renderer wrappers, snippets, and derived literals', () => {
		const page = compile(pageSource, { filename: 'Page.svelte', generate: 'server' }).js.code;
		const layout = compile(layoutSource, { filename: 'Layout.svelte', generate: 'server' }).js.code;
		const each = compile(eachSource, { filename: 'Each.svelte', generate: 'server' }).js.code;
		const snippet = compile(snippetSource, {
			filename: 'Snippet.svelte',
			generate: 'server',
		}).js.code;
		const pageResult = instrumentSsr(page, 'Page.svelte');
		const layoutResult = instrumentSsr(layout, 'Layout.svelte');
		const eachResult = instrumentSsr(each, 'Each.svelte');
		const snippetResult = instrumentSsr(snippet, 'Snippet.svelte');
		expect(pageResult.recognized).toBe(true);
		expect(pageResult.code).toContain('rasputin.instrumented.v3');
		expect(
			pageResult.delta?.functions.some((fn) => fn.name === 'formatName' && fn.instrumented),
		).toBe(true);
		expect(pageResult.delta?.functions.some((fn) => fn.name === 'boom' && fn.instrumented)).toBe(
			true,
		);
		expect(pageResult.delta?.functions.some((fn) => fn.name === 'label' && fn.instrumented)).toBe(
			true,
		);
		expect(pageResult.delta?.functions.some((fn) => fn.name === 'Page' && fn.instrumented)).toBe(
			false,
		);
		expect(pageResult.code).not.toMatch(/function Page\(\$\$renderer[\s\S]{0,80}__rasputin/);
		expect(layoutResult.delta?.functions.some((fn) => fn.name === 'label' && fn.instrumented)).toBe(
			true,
		);
		expect(eachResult.delta?.functions.some((fn) => fn.name === 'title' && fn.instrumented)).toBe(
			true,
		);
		expect(
			snippetResult.delta?.functions.some((fn) => fn.name === 'caption' && fn.instrumented),
		).toBe(true);
		expect(snippetResult.delta?.functions.some((fn) => fn.name === 'item' && fn.instrumented)).toBe(
			false,
		);
		expect(snippetResult.code).not.toMatch(/function item\(\$\$renderer[\s\S]{0,80}__rasputin/);
	});

	test('preserves user function return values and thrown identity', () => {
		const boom = new Error('ssr boom');
		const source = `import * as $ from 'svelte/internal/server';
export function formatName(name) { return name.toUpperCase(); }
export function explode() { throw boom; }
`;
		expect(recognizeSvelteSsrModule(source, 'helpers.svelte.ts')).toBe(true);
		const instrumented = instrumentSsr(source, 'helpers.svelte.ts').code;
		expect(instrumented).toContain('rasputin.instrumented.v3');
		const load = (code: string) => {
			const body = code
				.replace(/import \* as \$ from 'svelte\/internal\/server';/, '')
				.replace(/export /g, '');
			return new Function('$', 'boom', `${body}\nreturn { formatName, explode };`)({}, boom);
		};
		const plain = load(source);
		const recorded = load(instrumented);
		expect(recorded.formatName('ab')).toBe(plain.formatName('ab'));
		expect(recorded.formatName('ab')).toBe('AB');
		try {
			plain.explode();
			throw new Error('expected throw');
		} catch (error) {
			expect(error).toBe(boom);
		}
		try {
			recorded.explode();
			throw new Error('expected throw');
		} catch (error) {
			expect(error).toBe(boom);
		}
	});

	test('svelte post plugin instruments recognized SSR and skips style modules', () => {
		const compiled = compile(pageSource, { filename: 'Page.svelte', generate: 'server' }).js.code;
		const result = callPluginHook(
			svelteTransform(),
			compiled,
			'/apps/web/src/routes/+page.svelte',
			{ ssr: true },
		);
		if (!result || typeof result !== 'object' || !('code' in result)) {
			throw new Error('expected svelte ssr transform');
		}
		expect(result.code).toContain('rasputin.instrumented.v3');
		expect(result.code).toContain('formatName');
		expect(
			callPluginHook(svelteTransform(), compiled, '/apps/web/src/Page.svelte?svelte&type=style', {
				ssr: true,
			}),
		).toBeUndefined();
		const unknown = `export default function Page($$result) { return 'x' }`;
		expect(
			callPluginHook(svelteTransform(), unknown, '/apps/web/src/Legacy.svelte', { ssr: true }),
		).toBeUndefined();
	});
});
