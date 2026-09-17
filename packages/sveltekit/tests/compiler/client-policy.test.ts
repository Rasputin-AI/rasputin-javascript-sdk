import { describe, expect, test } from 'bun:test';
import { classifySvelteClient } from './instrument-svelte-client';
import { compile, compileModule } from './svelte-compiler';

describe('svelte client compiler policy', () => {
	test('classifies wrappers, user callbacks, and generated helpers', () => {
		const items = classifySvelteClient(
			`
import * as $ from 'svelte/internal/client';
export default function Probe($$anchor, $$props) {
  const total = $.derived(() => count * 2);
  $.user_effect(() => {
    const settings = project.settings;
    console.log(settings);
  });
  $.text(node, () => project.settings);
  function submit() {
    return project.settings;
  }
}
`,
			'Probe.svelte',
		);
		const byName = Object.fromEntries(
			items.map((item) => [
				item.name,
				{ captureClass: item.captureClass, captureReason: item.captureReason },
			]),
		);
		expect(byName.Probe).toEqual({
			captureClass: 'structure',
			captureReason: 'svelte component wrapper',
		});
		expect(byName.submit?.captureClass).toBe('full');
		expect(items.filter((item) => item.captureClass === 'reactive-sparse')).toHaveLength(2);
		expect(items.filter((item) => item.captureReason === 'svelte $derived callback')).toHaveLength(
			1,
		);
		expect(items.filter((item) => item.captureReason === 'svelte $effect callback')).toHaveLength(
			1,
		);
		expect(items.filter((item) => item.captureReason === 'svelte generated callback')).toHaveLength(
			1,
		);
		expect(items.filter((item) => item.captureReason === 'svelte generated block')).toHaveLength(0);
	});

	test('downgrades presentational wrappers and skips generated blocks', () => {
		const blocks = classifySvelteClient(
			`
export default function Page($$anchor, $$props) {
  var consequent = ($$anchor) => {
    $.append($$anchor, node);
  };
}
`,
			'Page.svelte',
		);
		expect(blocks.find((item) => item.name === 'Page')).toEqual(
			expect.objectContaining({
				captureClass: 'skip',
				captureReason: 'svelte presentational wrapper',
			}),
		);
		expect(blocks.find((item) => item.name === 'consequent')).toEqual(
			expect.objectContaining({
				captureClass: 'skip',
				captureReason: 'svelte generated block',
			}),
		);
	});

	test('skips generated accessors and keeps user event callbacks', () => {
		const props = classifySvelteClient(
			`
Child($$anchor, {
  get value() { return email; },
  get disabled() { return !canSubmit; },
  onclick: () => handleSubmit(),
});
`,
			'Form.svelte',
		);
		expect(props.find((item) => item.name === 'value')).toEqual(
			expect.objectContaining({
				captureClass: 'skip',
				captureReason: 'svelte generated accessor',
			}),
		);
		expect(props.find((item) => item.name === 'onclick')).toEqual(
			expect.objectContaining({
				captureClass: 'full',
				captureReason: 'svelte user callback',
			}),
		);
	});

	test('classifies compiled svelte.ts rune modules', () => {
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
		const module = classifySvelteClient(compiledModule, 'probe.svelte.ts');
		expect(module.filter((item) => item.captureClass === 'reactive-sparse')).toHaveLength(2);
		expect(module.find((item) => item.name === 'submit')?.captureClass).toBe('full');
	});

	test('does not treat class/style template thunks as application functions', () => {
		const classes = classifySvelteClient(
			`
import * as $ from 'svelte/internal/client';
export default function Form($$anchor, $$props) {
  $.template_effect(
    ($0) => { $.set_class(node, 1, $0); },
    [() => $.clsx(['flex w-full min-w-0 items-center rounded-md border', open && 'gap-2'].filter(Boolean).join(' '))],
  );
}
`,
			'Form.svelte',
		);
		expect(
			classes.filter((item) => item.captureReason === 'svelte generated callback'),
		).toHaveLength(2);
		expect(classes.some((item) => item.name === 'anonymous' && item.captureClass === 'full')).toBe(
			false,
		);
	});

	test('compiled component matches prior client classification', () => {
		const compiled = compile(
			`<script lang="ts">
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
`,
			{ filename: 'Probe.svelte', css: 'injected' },
		).js.code;
		const classified = Object.fromEntries(
			classifySvelteClient(compiled, 'Probe.svelte').map((item) => [
				item.name,
				{ captureClass: item.captureClass, captureReason: item.captureReason },
			]),
		);
		expect(classified.Probe).toEqual({
			captureClass: 'structure',
			captureReason: 'svelte component wrapper',
		});
		expect(classified.submit?.captureClass).toBe('full');
		const reactive = classifySvelteClient(compiled, 'Probe.svelte').filter(
			(item) => item.captureClass === 'reactive-sparse',
		);
		expect(reactive.length).toBeGreaterThanOrEqual(3);
		expect(reactive.some((item) => item.captureReason === 'svelte $derived callback')).toBe(true);
		expect(reactive.some((item) => item.captureReason === 'svelte $effect callback')).toBe(true);
		expect(classified.$derived?.captureClass).toBe('reactive-sparse');
	});
});
