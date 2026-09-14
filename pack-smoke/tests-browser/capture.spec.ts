import { existsSync, readFileSync } from 'node:fs';
import { expect, test } from '@playwright/test';

test('packed production page captures boom and artifacts resolve compact ids', async ({ page }) => {
	const artifactsPath = process.env.RASPUTIN_SMOKE_ARTIFACTS;
	if (!artifactsPath || !existsSync(artifactsPath)) {
		throw new Error('RASPUTIN_SMOKE_ARTIFACTS is missing');
	}
	const artifacts = JSON.parse(readFileSync(artifactsPath, 'utf8')) as {
		functions?: Array<{
			name?: string;
			functionId?: string;
			moduleIndex?: number;
			planIndex?: number;
		}>;
		identities?: unknown[];
	};
	const boomFn = artifacts.functions?.find((fn) => fn.name === 'boom');
	expect(typeof boomFn?.moduleIndex).toBe('number');
	if (artifacts.identities) {
		await page.addInitScript((items) => {
			Reflect.set(globalThis, '__RASPUTIN_BUILD_IDENTITIES__', items);
		}, artifacts.identities);
	}
	await page.goto('/');
	await page.waitForFunction(() => typeof Reflect.get(globalThis, 'boom') === 'function');
	const snapshot = await page.evaluate(() => {
		const boom = Reflect.get(globalThis, 'boom');
		if (typeof boom !== 'function') return null;
		try {
			boom();
		} catch (error) {
			const runtime = Reflect.get(globalThis, '__rasputinRuntime');
			if (!runtime || typeof runtime !== 'object') return null;
			const getErrorState = Reflect.get(runtime, 'getErrorState');
			return typeof getErrorState === 'function' ? getErrorState(error) : null;
		}
		return null;
	});
	expect(snapshot && typeof snapshot === 'object').toBe(true);
	const functions =
		snapshot &&
		typeof snapshot === 'object' &&
		'functions' in snapshot &&
		Array.isArray(snapshot.functions)
			? snapshot.functions
			: [];
	const compact = `${boomFn?.moduleIndex}.${boomFn?.planIndex}`;
	expect(
		functions.some((fn) => {
			if (!fn || typeof fn !== 'object' || !('functionId' in fn)) return false;
			return fn.functionId === compact || fn.functionId === boomFn?.functionId;
		}),
	).toBe(true);
});
