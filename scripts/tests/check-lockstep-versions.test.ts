import { describe, expect, test } from 'bun:test';
import {
	collectLockstepErrors,
	collectLockstepErrorsFrom,
	type SdkLockstepManifests,
} from '../check-lockstep-versions';
import { readPackageJson, readSdkManifest } from '../sdk-packages';

const manifests = (): SdkLockstepManifests => ({
	sdk: readSdkManifest(),
	core: readPackageJson('core'),
	node: readPackageJson('node'),
	elysia: readPackageJson('elysia'),
	express: readPackageJson('express'),
	fastify: readPackageJson('fastify'),
	hono: readPackageJson('hono'),
	koa: readPackageJson('koa'),
	sveltekit: readPackageJson('sveltekit'),
});

describe('check-lockstep-versions', () => {
	test('passes when core, node, elysia, express, fastify, hono, koa, and sveltekit share one version', () => {
		expect(collectLockstepErrors()).toEqual([]);
	});

	test('fails when package versions diverge', () => {
		const snapshot = manifests();
		snapshot.core = { ...snapshot.core, version: '9.9.9' };

		const errors = collectLockstepErrorsFrom(snapshot);
		expect(errors.some((error) => error.includes('SDK versions must match'))).toBe(true);
	});

	test('fails when node pins a different core version', () => {
		const snapshot = manifests();
		snapshot.node = {
			...snapshot.node,
			dependencies: { ...snapshot.node.dependencies, '@rasputin-ai/core': '0.0.1' },
		};

		const errors = collectLockstepErrorsFrom(snapshot);
		expect(errors.some((error) => error.includes('@rasputin-ai/core@'))).toBe(true);
	});
});
