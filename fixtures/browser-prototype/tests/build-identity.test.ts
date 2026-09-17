import { describe, expect, test } from 'bun:test';
import { existsSync, readdirSync, readFileSync } from 'node:fs';
import { join } from 'node:path';
import { resolveProductionStack } from '../../../packages/browser/src/vite/resolve-production-stack.ts';
import { readArtifacts } from './read-artifacts.ts';

const root = join(import.meta.dir, '..');
const distDir = join(root, 'dist');

const gzipSize = async (file: string) => {
	const raw = readFileSync(file);
	const compressed = Bun.gzipSync(raw);
	return { raw: raw.byteLength, gzip: compressed.byteLength };
};

describe('production source identity', () => {
	test('build artifacts map function ids without a manual source-map path', () => {
		const artifacts = readArtifacts(root);
		expect(artifacts.functions.length).toBeGreaterThan(0);
		const checkout = artifacts.functions.find((fn) => fn.name === 'checkout');
		const explode = artifacts.functions.find(
			(fn) => fn.name === 'explode' && fn.packageRelativePath === 'src/explode.ts',
		);
		expect(checkout?.functionId.startsWith('rf_')).toBe(true);
		expect(explode?.packageRelativePath).toBe('src/explode.ts');
		expect(artifacts.debugImages.length).toBeGreaterThan(0);
		expect(artifacts.debugImages.every((image) => image.debugId.includes('-'))).toBe(true);
	});

	test('minified chunks keep function ids and debug ids', () => {
		const assets = join(distDir, 'assets');
		if (!existsSync(assets)) throw new Error('missing dist/assets — run vite build first');
		const jsFiles = readdirSync(assets).filter((name) => name.endsWith('.js'));
		expect(jsFiles.length).toBeGreaterThan(0);
		const combined = jsFiles.map((name) => readFileSync(join(assets, name), 'utf8')).join('\n');
		expect(combined).not.toContain('rf_');
		expect(combined).toContain('//# debugId=');
		expect(combined).not.toContain('sourceMappingURL=');
		expect(readdirSync(assets).filter((name) => name.endsWith('.map'))).toEqual([]);
	});

	test('collected maps include original explode.ts positions', () => {
		const artifacts = readArtifacts(root);
		const mapped = artifacts.debugImages.some((image) => {
			if (!image.map || typeof image.map !== 'object') return false;
			return JSON.stringify(image.map).includes('explode');
		});
		expect(mapped).toBe(true);
		expect(artifacts.functions.some((fn) => fn.name === 'explode')).toBe(true);
		const image = artifacts.debugImages.find((entry) => entry.map);
		if (!image) throw new Error('missing debug image');
		const stack = `TypeError: cannot read code\n    at explode (http://localhost/assets/${image.fileName}:1:1)`;
		const resolved = resolveProductionStack(stack, artifacts);
		expect(resolved.length).toBeGreaterThan(0);
	});

	test('records bundle sizes for the architecture report', async () => {
		const assets = join(distDir, 'assets');
		let raw = 0;
		let gzip = 0;
		for (const name of readdirSync(assets)) {
			if (!name.endsWith('.js')) continue;
			const size = await gzipSize(join(assets, name));
			raw += size.raw;
			gzip += size.gzip;
		}
		console.log(`instrumented js raw=${raw} gzip=${gzip}`);
		expect(gzip).toBeGreaterThan(0);
		const plainDir = join(root, 'dist-plain', 'assets');
		if (existsSync(plainDir)) {
			let plainGzip = 0;
			for (const name of readdirSync(plainDir)) {
				if (!name.endsWith('.js')) continue;
				plainGzip += (await gzipSize(join(plainDir, name))).gzip;
			}
			console.log(`plain js gzip=${plainGzip} inflation=${gzip - plainGzip} bytes`);
		}
	});
});
