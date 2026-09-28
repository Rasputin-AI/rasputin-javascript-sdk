import { describe, expect, test } from 'bun:test';
import { createGroupingRefCache } from '../../src/suppression/grouping-ref-cache';

describe('createGroupingRefCache', () => {
	test('reuses one grouping_ref for a burst key until TTL expiry', () => {
		const cache = createGroupingRefCache();
		const first = cache.getOrCreate('key-a', 1_000);
		const second = cache.getOrCreate('key-a', 1_000);
		expect(second).toBe(first);
		expect(cache.getOrCreate('key-b', 1_000)).not.toBe(first);
	});
});
