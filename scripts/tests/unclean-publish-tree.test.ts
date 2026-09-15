import { describe, expect, test } from 'bun:test';
import { uncleanPublishTreeError } from '../unclean-publish-tree';

describe('uncleanPublishTreeError', () => {
	test('allows a clean working tree', () => {
		expect(uncleanPublishTreeError('')).toBeUndefined();
		expect(uncleanPublishTreeError('\n')).toBeUndefined();
	});

	test('rejects a dirty working tree so gitHead cannot drift from packed files', () => {
		const error = uncleanPublishTreeError(' M node/src/index.ts\n');
		expect(error).toContain('gitHead');
		expect(error).toContain(' M node/src/index.ts');
	});
});
