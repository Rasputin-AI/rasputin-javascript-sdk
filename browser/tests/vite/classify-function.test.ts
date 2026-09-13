import { describe, expect, test } from 'bun:test';
import { classifyFunctions } from '@rasputin-ai/instrumentation';

const names = (source: string, fileName: string) =>
	Object.fromEntries(
		classifyFunctions(source, fileName).map((item) => [
			item.name,
			{ captureClass: item.captureClass, captureReason: item.captureReason },
		]),
	);

describe('selective instrumentation classification', () => {
	test('keeps application functions full and downgrades only obvious helpers', () => {
		const classified = names(
			`
const isRecord = (value) => typeof value === 'object' && value !== null && !Array.isArray(value);
const isIncomplete = (value) => value.status === 'partial' || value.status === 'unavailable';
const typedObjectEntries = (value) =>
  Object.entries(value)
    .filter(([key]) => !markerKeys.has(key))
    .map(([key, nested]) => ({ key, value: presentReplayValue(nested) }));
const hold = (value) => value;
const always = () => true;
const empty = () => {};
export const presentReplayValue = (value) => {
  if (!isRecord(value)) return { status: 'known' };
  const entries = typedObjectEntries(value);
  return { status: 'known', type: 'object', entries };
};
`,
			'present-helpers.ts',
		);
		expect(classified.isRecord).toEqual({
			captureClass: 'structure',
			captureReason: 'tiny predicate',
		});
		expect(classified.isIncomplete).toEqual({
			captureClass: 'structure',
			captureReason: 'tiny predicate',
		});
		expect(classified.typedObjectEntries).toEqual({
			captureClass: 'structure',
			captureReason: 'object-entries wrapper',
		});
		expect(classified.hold).toEqual({
			captureClass: 'structure',
			captureReason: 'identity wrapper',
		});
		expect(classified.always).toEqual({
			captureClass: 'skip',
			captureReason: 'literal-only return',
		});
		expect(classified.empty).toEqual({
			captureClass: 'skip',
			captureReason: 'literal-only return',
		});
		expect(classified.presentReplayValue).toEqual({
			captureClass: 'full',
			captureReason: 'application function',
		});
		expect(classified.anonymous?.captureClass).toBe('structure');
	});

	test('does not classify by is/has/can/should name prefixes', () => {
		const source = `
export const hasCreateRecipientErrors = (errors) => {
  return Object.values(errors).some(Boolean);
};
function isReady(user) {
  const settings = user.profile.settings;
  return settings.enabled && settings.verified;
}
function checkReady(user) {
  const settings = user.profile.settings;
  return settings.enabled && settings.verified;
}
`;
		const classified = names(source, 'named-helpers.ts');
		expect(classified.hasCreateRecipientErrors).toEqual({
			captureClass: 'full',
			captureReason: 'application function',
		});
		expect(classified.isReady).toEqual(classified.checkReady);
		expect(classified.isReady?.captureClass).toBe('full');
	});

	test('does not skip functions that do real work', () => {
		const classified = names(
			`
export async function submitAccessRequest(input) {
  const { data, error } = await api.post({ email: input.email });
  if (error) return { success: false, errorMessage: error.value.message ?? 'Failed' };
  return { success: true, data: data.payload };
}
`,
			'submit.ts',
		);
		expect(classified.submitAccessRequest?.captureClass).toBe('full');
	});

	test('does not treat property-returning getters as predicates', () => {
		const classified = names(
			`
const obj = {
  read() { return this.n },
};
`,
			'getter.ts',
		);
		expect(classified.read?.captureClass).toBe('full');
	});

	test('classifies svelte wrappers, user callbacks, and generated helpers', () => {
		const items = classifyFunctions(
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
		const blocks = classifyFunctions(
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
		const props = classifyFunctions(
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
		const module = classifyFunctions(
			`
import * as $ from 'svelte/internal/client';
export function start() {
  const total = $.derived(() => cart.total + $.get(discount).amount);
  $.user_effect(() => {
    syncPreference(settings.theme);
  });
  function submit() {
    return $.get(total);
  }
}
`,
			'probe.svelte.ts',
		);
		expect(module.filter((item) => item.captureClass === 'reactive-sparse')).toHaveLength(2);
		expect(module.find((item) => item.name === 'submit')?.captureClass).toBe('full');
		const classes = classifyFunctions(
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
});
