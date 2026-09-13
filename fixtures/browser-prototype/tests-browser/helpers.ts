import { existsSync, readFileSync } from 'node:fs';
import { join } from 'node:path';
import { expect, type Page } from '@playwright/test';

const requiredPort = (name: string): number => {
	const port = Number(process.env[name]);
	if (!Number.isInteger(port) || port <= 0) {
		throw new Error(`${name} must be set to the isolated preview port`);
	}
	return port;
};

export const instrumentedOrigin = `http://127.0.0.1:${requiredPort('RASPUTIN_FIXTURE_PORT')}`;
export const plainOrigin = `http://127.0.0.1:${requiredPort('RASPUTIN_FIXTURE_PLAIN_PORT')}`;

const artifactsPath = join(import.meta.dirname, '..', '.rasputin', 'artifacts.json');

const identitiesFromArtifacts = (): unknown[] => {
	if (!existsSync(artifactsPath)) return [];
	const value: unknown = JSON.parse(readFileSync(artifactsPath, 'utf8'));
	if (!value || typeof value !== 'object') return [];
	if ('identities' in value && Array.isArray(value.identities) && value.identities.length > 0) {
		return value.identities;
	}
	if (!('functions' in value) || !Array.isArray(value.functions)) return [];
	return value.functions.flatMap((fn) => {
		if (!fn || typeof fn !== 'object') return [];
		if (!('name' in fn) || typeof fn.name !== 'string') return [];
		if (!('functionId' in fn) || typeof fn.functionId !== 'string') return [];
		if (!('moduleIndex' in fn) || typeof fn.moduleIndex !== 'number') return [];
		if (!('planIndex' in fn) || typeof fn.planIndex !== 'number') return [];
		const captureClass =
			'captureClass' in fn && typeof fn.captureClass === 'string' ? fn.captureClass : 'full';
		return [
			{
				compactId: `${fn.moduleIndex}.${fn.planIndex}`,
				functionId: fn.functionId,
				name: fn.name,
				captureClass,
				line: 'line' in fn && typeof fn.line === 'number' ? fn.line : null,
				column: 'column' in fn && typeof fn.column === 'number' ? fn.column : null,
				moduleIndex: fn.moduleIndex,
				planIndex: fn.planIndex,
				...('siteId' in fn && typeof fn.siteId === 'number' ? { siteId: fn.siteId } : {}),
			},
		];
	});
};

export const injectArtifactIdentities = async (page: Page) => {
	await page.addInitScript((items) => {
		Reflect.set(globalThis, '__RASPUTIN_BUILD_IDENTITIES__', items);
	}, identitiesFromArtifacts());
};

export const waitForRuntime = async (page: Page) => {
	await page.waitForFunction(
		() => !!Reflect.get(window, '__rasputinFixture') && !!Reflect.get(window, '__rasputinRuntime'),
	);
};

export const evaluateFixture = async <T>(
	page: Page,
	name: string,
	...args: unknown[]
): Promise<T> =>
	page.evaluate(
		([method, methodArgs]) => {
			const api = Reflect.get(window, '__rasputinFixture');
			if (!api || typeof api !== 'object') throw new Error('missing fixture API');
			const value = Reflect.get(api, method);
			if (typeof value !== 'function') throw new Error(`missing fixture method ${method}`);
			return value(...methodArgs);
		},
		[name, args] as const,
	);

export const lastState = <T = unknown>(page: Page) => evaluateFixture<T>(page, 'lastState');

export const lastSnapshot = <T = unknown>(page: Page) =>
	evaluateFixture<T>(page, 'lastErrorSnapshot');

export const lastHistory = <T = unknown>(page: Page) => evaluateFixture<T>(page, 'lastHistory');

export const schedulingProbes = <T = unknown>(page: Page) =>
	page.evaluate(() => {
		const api = Reflect.get(window, '__rasputinFixture');
		if (!api || typeof api !== 'object') throw new Error('missing fixture API');
		return Reflect.get(api, 'schedulingProbes');
	}) as Promise<T>;

export const errorStack = (page: Page) => evaluateFixture<string | undefined>(page, 'errorStack');

export const enterNames = (
	snapshot:
		| {
				functions?: Array<{ name: string; functionId: string }>;
				events?: Array<{ type: string; functionId?: string; provenance?: string }>;
		  }
		| undefined,
) => {
	if (!snapshot?.functions || !snapshot.events) return [];
	const names = new Map(
		snapshot.functions.map((definition) => [definition.functionId, definition.name]),
	);
	return snapshot.events
		.filter((event) => event.type === 'function_enter')
		.map((event) => ({
			name: names.get(event.functionId ?? '') ?? event.functionId ?? '',
			provenance: event.provenance,
		}));
};

export const expectAtLeastExecutions = (ids: string[], minimum: number) => {
	expect(new Set(ids).size).toBeGreaterThanOrEqual(minimum);
};
