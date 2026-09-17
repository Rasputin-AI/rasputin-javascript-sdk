import { describe, expect, test } from 'bun:test';
import { createSourceMapLocationMapper } from '@rasputin-ai/instrumentation';
import { instrumentSvelteClient } from './instrument-svelte-client';
import {
	createRecipientForm,
	dynamicClassForm,
	formWithSpinner,
	loadingSpinnerSvg,
} from './svelte-call-site-sources';
import { compile } from './svelte-compiler';

const instrumentCompiled = (source: string, filename: string) => {
	const compiled = compile(source, { filename, css: 'injected', generate: 'client' });
	const mapLocation = createSourceMapLocationMapper(filename, compiled.js.map);
	return {
		compiled: compiled.js.code,
		instrumented: instrumentSvelteClient(compiled.js.code, filename, { mapLocation }),
	};
};

describe('svelte source-mapped call sites', () => {
	test('one source-level call becomes one call site at the original .svelte line', () => {
		const { instrumented } = instrumentCompiled(
			createRecipientForm,
			'create-recipient-form.svelte',
		);
		const sites = (instrumented.delta?.callSites ?? []).filter(
			(site) => site.calleeName === 'submitCreateRecipientForm',
		);
		expect(sites).toHaveLength(1);
		expect(sites[0]).toMatchObject({
			calleeName: 'submitCreateRecipientForm',
			line: 20,
			filePath: expect.stringMatching(/create-recipient-form\.svelte$/),
			resultBinding: 'result',
		});
		expect(sites[0]?.line).not.toBe(28);
		expect(
			(instrumented.delta?.callSites ?? []).some((site) =>
				['push', 'append_styles', 'get', 'set', 'bind_value', 'from_html', 'root'].includes(
					site.calleeName,
				),
			),
		).toBe(false);
	});

	test('does not instrument svelte class/style template thunks as application calls', () => {
		const { compiled, instrumented } = instrumentCompiled(
			dynamicClassForm,
			'dynamic-class-form.svelte',
		);
		expect(compiled).toContain('template_effect');
		expect(compiled).toContain('flex w-full min-w-0 items-center rounded-md');
		expect(
			instrumented.classifications.some(
				(item) =>
					item.name === 'anonymous' &&
					(item.captureClass === 'full' || item.captureClass === 'structure'),
			),
		).toBe(false);
		expect(
			instrumented.identities.some(
				(item) => item.name === 'anonymous' && item.captureClass === 'full',
			),
		).toBe(false);
		expect(instrumented.classifications.find((item) => item.name === '$derived')).toMatchObject({
			captureClass: 'reactive-sparse',
		});
		expect(instrumented.classifications.find((item) => item.name === 'handleSubmit')).toMatchObject(
			{
				captureClass: 'full',
			},
		);
		const submitSites = (instrumented.delta?.callSites ?? []).filter(
			(site) => site.calleeName === 'submitCreateRecipientForm',
		);
		expect(submitSites).toHaveLength(1);
		expect(submitSites[0]?.line).toBe(10);
	});

	test('does not record svelte $.prop getter calls or a presentational wrapper', () => {
		const { compiled, instrumented } = instrumentCompiled(
			loadingSpinnerSvg,
			'loading-spinner-svg.svelte',
		);
		expect(compiled).toContain('$.prop');
		expect(compiled).toMatch(/className\s*\(/);
		expect(compiled).toMatch(/spin\s*\(/);
		expect(instrumented.delta?.callSites ?? []).toEqual([]);
		expect(
			instrumented.classifications.find((item) => item.name === 'Loading_spinner_svg'),
		).toEqual(
			expect.objectContaining({
				captureClass: 'skip',
				captureReason: 'svelte presentational wrapper',
			}),
		);
		expect(instrumented.identities).toEqual([]);
	});

	test('records a child component call on the template tag, not <script> or $$render', () => {
		const { compiled, instrumented } = instrumentCompiled(
			formWithSpinner,
			'form-with-spinner.svelte',
		);
		expect(compiled).toContain('LoadingSpinnerSvg(');
		expect(compiled).toContain('$$render');
		expect(
			(instrumented.delta?.callSites ?? []).some((site) => site.calleeName.startsWith('$$')),
		).toBe(false);
		const sites = (instrumented.delta?.callSites ?? []).filter(
			(site) => site.calleeName === 'LoadingSpinnerSvg',
		);
		expect(sites).toHaveLength(1);
		expect(sites[0]?.line).toBe(13);
		expect(sites[0]?.line).not.toBe(1);
		expect(
			instrumented.classifications.find(
				(item) => item.captureReason === 'svelte component wrapper',
			),
		).toEqual(
			expect.objectContaining({
				captureClass: 'structure',
			}),
		);
	});

	test('keeps the Vite module path when the svelte map source is a Windows absolute path', () => {
		const compiled = compile(createRecipientForm, {
			filename: 'create-recipient-form.svelte',
			css: 'injected',
			generate: 'client',
		});
		const generatedPath = 'src/lib/pages/recipients/ui/create-recipient-form.svelte';
		const mapper = createSourceMapLocationMapper(generatedPath, {
			...(compiled.js.map as object),
			sources: [
				'C:/dev/repos/sc-payout-platform/apps/web/src/lib/pages/recipients/ui/create-recipient-form.svelte',
			],
		});
		const mapped = mapper?.({ filePath: generatedPath, line: 28, column: 25 });
		expect(mapped?.filePath).toBe(generatedPath);
		expect(mapped?.filePath).not.toMatch(/\/[A-Za-z]:\//);
		expect(mapped?.line).toBe(20);
	});
});
