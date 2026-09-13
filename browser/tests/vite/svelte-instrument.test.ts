import { describe, expect, test } from 'bun:test';
import { classifyFunctions, instrumentBrowserSource } from '@rasputin-ai/instrumentation';
import { rasputin } from '../../src/vite/plugin.ts';
import { callPluginHook } from './call-plugin-hook.ts';
import { compile, compileModule } from './svelte-compiler.ts';

const required = {
	release: 'a39498e31207580763ebac2c752a82fdb30b133b',
	environment: 'test',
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

const probe = `<script lang="ts">
  let project = $state({ settings: undefined as undefined | { channel: string } });
  let count = $state(0);
  const total = $derived(count * 2);
  const doubled = $derived.by(() => count * 2);
  $effect(() => {
    const settings = project.settings;
    console.log(settings, total);
  });
  $effect.pre(() => {
    count;
  });
  async function submit() {
    const channel = project.settings;
    return channel;
  }
</script>
{#if total > 0}
  <p>{project.settings?.channel ?? 'none'}</p>
{/if}
<button onclick={() => submit()}>Save</button>
`;

const compiled = () => compile(probe, { filename: 'Probe.svelte', css: 'injected' }).js.code;

describe('post-compile svelte user-code instrumentation', () => {
	test('classifies the component wrapper as structure and user callbacks as full', () => {
		const classified = Object.fromEntries(
			classifyFunctions(compiled(), 'Probe.svelte').map((item) => [
				item.name,
				{ captureClass: item.captureClass, captureReason: item.captureReason },
			]),
		);
		expect(classified.Probe).toEqual({
			captureClass: 'structure',
			captureReason: 'svelte component wrapper',
		});
		expect(classified.submit?.captureClass).toBe('full');
		const reactive = classifyFunctions(compiled(), 'Probe.svelte').filter(
			(item) => item.captureClass === 'reactive-sparse',
		);
		expect(reactive.length).toBeGreaterThanOrEqual(3);
		expect(reactive.some((item) => item.captureReason === 'svelte $derived callback')).toBe(true);
		expect(reactive.some((item) => item.captureReason === 'svelte $effect callback')).toBe(true);
		expect(classified.$derived?.captureClass).toBe('reactive-sparse');
		const handlers = classifyFunctions(compiled(), 'Probe.svelte').filter(
			(item) => item.captureReason === 'svelte user callback',
		);
		expect(handlers.length).toBeGreaterThanOrEqual(1);
		expect(handlers.every((item) => item.captureClass === 'full')).toBe(true);
	});

	test('wraps already-evaluated property reads once and does not re-read $.get', () => {
		const instrumented = instrumentBrowserSource(compiled(), 'Probe.svelte');
		expect(instrumented.code).toContain('__rasputinO');
		expect(instrumented.code).not.toMatch(
			/function Probe\([^)]*\)\s*\{\s*(?:let|const) \w+=\w+\.enter/,
		);
		expect(instrumented.code).toContain('$.user_effect');
		expect(instrumented.code).toContain('$.user_pre_effect');
		expect(instrumented.code).toContain('$.derived');
		expect(instrumented.code).toContain('$.delegated');
		const observedSettings = instrumented.code.match(/__rasputinO\(\d+,project\.settings\)/g) ?? [];
		expect(observedSettings.length).toBeGreaterThanOrEqual(2);
		expect((instrumented.code.match(/project\.settings/g) ?? []).length).toBeGreaterThanOrEqual(
			observedSettings.length,
		);
		expect(instrumented.code).toContain('$.get(total)');
		expect(instrumented.code).not.toMatch(/__rasputinO\(\d+,\$\.get\(total\)\)/);
		expect(instrumented.sites.some((site) => site.sourceText === 'project.settings')).toBe(true);
		expect(instrumented.code).toContain('__rasputinR(');
		expect(instrumented.code).toContain('__rasputinL(');
		expect(instrumented.code).toContain('__rasputinT(');
		expect(instrumented.code).toContain('__rasputinReg(');
		expect(instrumented.code).toMatch(/\.enter\(/);
		expect(instrumented.code).toContain('$.from_html');
		expect(instrumented.code).not.toMatch(/\$\.from_html\([^)]*__rasputinH__/);
		expect(
			instrumented.classifications.some(
				(item) =>
					item.captureReason === 'svelte generated callback' ||
					item.captureReason === 'svelte generated block',
			),
		).toBe(true);
	});

	test('svelte post plugin instruments compiled component output', () => {
		const transform = svelteTransform();
		const result = callPluginHook(transform, compiled(), '/apps/web/src/lib/Probe.svelte');
		if (!result || typeof result !== 'object' || !('code' in result)) {
			throw new Error('expected svelte transform');
		}
		expect(result.code).toContain('rasputin.instrumented.v3');
		expect(result.code).toContain('submit');
	});

	test('compiled svelte.ts rune modules classify derived and effect as reactive-sparse', () => {
		const compiledModule = compileModule(
			`
export function start() {
  const cart = $state({ total: 10 });
  let discount = $state({ amount: 2 });
  const total = $derived(cart.total + discount.amount);
  $effect(() => {
    console.log(total, discount.amount);
  });
  function submit() {
    return total;
  }
  return { total, submit };
}
`,
			{ filename: 'probe.svelte.ts', generate: 'client' },
		).js.code;
		expect(compiledModule).toContain('$.derived');
		expect(compiledModule).toContain('$.user_effect');
		const items = classifyFunctions(compiledModule, 'probe.svelte.ts');
		expect(
			items.some((item) => item.name === '$derived' && item.captureClass === 'reactive-sparse'),
		).toBe(true);
		expect(
			items.some((item) => item.name === '$effect' && item.captureClass === 'reactive-sparse'),
		).toBe(true);
		expect(items.find((item) => item.name === 'submit')?.captureClass).toBe('full');
		const instrumented = instrumentBrowserSource(compiledModule, 'probe.svelte.ts');
		expect(instrumented.code).toContain('__rasputinR(');
		expect(instrumented.code).toContain('__rasputinReg(');
		const hook = rasputin(required)[1]?.transform;
		expect(hook && typeof hook === 'object' && hook.order === 'post').toBe(true);
		const result = callPluginHook(
			svelteTransform(),
			compiledModule,
			'/apps/web/src/lib/probe.svelte.ts',
		);
		if (!result || typeof result !== 'object' || !('code' in result)) {
			throw new Error('expected svelte.ts transform');
		}
		expect(result.code).toContain('__rasputinR(');
		expect(result.code).toContain('$.derived');
	});
});
