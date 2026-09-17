import { describe, expect, test } from 'bun:test';
import {
	collectPublishedPackageMetadataErrors,
	sanitizePublishedPackageJson,
} from '../sanitize-published-package-json';

const sveltekitSource = {
	name: '@rasputin-ai/sveltekit',
	dependencies: {
		'@rasputin-ai/browser': '0.6.1',
		'@rasputin-ai/core': '0.6.1',
		'@rasputin-ai/node': '0.6.1',
		typescript: '>=5',
	},
	peerDependencies: {
		'@sveltejs/kit': '>=2',
		svelte: '>=5',
		vite: '>=5',
	},
	devDependencies: {
		'@rasputin-ai/browser': 'workspace:*',
		'@rasputin-ai/core': 'workspace:*',
		'@rasputin-ai/instrumentation': 'workspace:*',
		'@rasputin-ai/node': 'workspace:*',
		'@rasputin-ai/recorder': 'workspace:*',
		'@sveltejs/kit': '2',
		typescript: '6.0.3',
	},
};

describe('sanitizePublishedPackageJson', () => {
	test('drops workspace ranges and private workspace packages', () => {
		const published = sanitizePublishedPackageJson(sveltekitSource);
		expect(published.dependencies).toEqual(sveltekitSource.dependencies);
		expect(published.peerDependencies).toEqual(sveltekitSource.peerDependencies);
		expect(published.devDependencies).toEqual({
			'@sveltejs/kit': '2',
			typescript: '6.0.3',
		});
		expect(JSON.stringify(published)).not.toContain('workspace:');
		expect(published.devDependencies).not.toHaveProperty('@rasputin-ai/instrumentation');
		expect(published.devDependencies).not.toHaveProperty('@rasputin-ai/recorder');
		expect(collectPublishedPackageMetadataErrors(published)).toEqual([]);
	});

	test('fails verification when workspace ranges remain', () => {
		expect(
			collectPublishedPackageMetadataErrors(sveltekitSource).some((error) =>
				error.includes('workspace:'),
			),
		).toBe(true);
	});
});
