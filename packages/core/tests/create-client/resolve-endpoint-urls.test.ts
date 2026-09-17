import { describe, expect, test } from 'bun:test';
import {
	DEFAULT_API_URL,
	resolveEndpointUrls,
} from '../../src/create-client/resolve-endpoint-urls';

describe('resolveEndpointUrls', () => {
	test('defaults to production ingest and deploy paths', () => {
		expect(resolveEndpointUrls()).toEqual({
			ingestUrl: `${DEFAULT_API_URL}/ingest`,
			deployUrl: `${DEFAULT_API_URL}/deploy`,
			instrumentationManifestUrl: `${DEFAULT_API_URL}/instrumentationManifest`,
		});
	});

	test('strips trailing slashes on overrides', () => {
		expect(resolveEndpointUrls('http://localhost:3000/')).toEqual({
			ingestUrl: 'http://localhost:3000/ingest',
			deployUrl: 'http://localhost:3000/deploy',
			instrumentationManifestUrl: 'http://localhost:3000/instrumentationManifest',
		});
	});
});
