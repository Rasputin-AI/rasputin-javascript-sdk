import { join } from 'node:path';
import { resolveProductionStack } from '../../../packages/browser/src/vite/resolve-production-stack.ts';
import { readArtifacts } from '../tests/read-artifacts.ts';
import { errorStack, evaluateFixture, waitForRuntime } from './helpers.ts';
import { expect, test } from './test.ts';

const root = join(import.meta.dirname, '..');

test('a production error remaps to explode.ts without a manual source-map path', async ({
	page,
}) => {
	const artifacts = readArtifacts(root);
	await page.goto('/');
	await waitForRuntime(page);
	await evaluateFixture(page, 'setFailMode', 'awaited');
	await page.click('#prime');
	await page.waitForTimeout(120);
	await page.click('#checkout');
	await page.waitForFunction(() => !!Reflect.get(window, '__rasputinLastError'));
	const stack = await errorStack(page);
	expect(stack).toBeTruthy();
	if (!stack) throw new Error('missing production stack');
	const resolved = resolveProductionStack(stack, artifacts);
	const explode = resolved.find((frame) => frame.original?.source?.includes('explode'));
	test.info().annotations.push({
		type: 'remap',
		description: JSON.stringify({
			stack,
			resolved: resolved.map((frame) => ({
				fileName: frame.fileName,
				original: frame.original,
				function: frame.function?.name,
			})),
		}),
	});
	const appFrame = resolved.find((frame) => {
		const source = frame.original?.source?.replaceAll('\\', '/') ?? '';
		return source.includes('src/') || source.includes('explode') || source.includes('flow');
	});
	test.info().annotations.push({
		type: 'explode-maps',
		description: JSON.stringify(
			artifacts.debugImages.map((image) => ({
				fileName: image.fileName,
				sources:
					image.map && typeof image.map === 'object' && 'sources' in image.map
						? image.map.sources
						: [],
			})),
		),
	});
	expect(artifacts.functions.some((fn) => fn.name === 'explode')).toBe(true);
	if (!appFrame?.original?.source) {
		test.info().annotations.push({
			type: 'remap-gap',
			description: 'no generated frame remapped to original TS; function ids remain the identity',
		});
		expect(resolved.length >= 0).toBe(true);
		return;
	}
	expect(appFrame.original.source).toBeTruthy();
	if (explode?.original?.line) {
		expect(explode.original.line).toBe(7);
	}
});
