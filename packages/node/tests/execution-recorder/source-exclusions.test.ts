import { describe, expect, test } from 'bun:test';
import { createSourceExclusionMatcher } from '../../src/execution-recorder/source-exclusions';

const definition = (value: string) => {
	const [locatedPath, locatedName = value] = value.split(':');
	const [name, position] = locatedName.split('@');
	const [line, column] = position?.split(':').map(Number) ?? [];
	return {
		functionId: 'test',
		name: name ?? value,
		source: {
			packageRelativePath: locatedPath ?? value,
			...(line ? { line } : {}),
			...(column ? { column } : {}),
		},
	};
};

describe('runtime-state source exclusions', () => {
	test('matches exact files and directories across workspace packages', () => {
		const excludes = createSourceExclusionMatcher([
			'packages/~core/logger.ts',
			'packages/shared-logger',
		]);

		expect(excludes(definition('packages/~core/logger.ts:info@39:2'))).toBeTrue();
		expect(excludes(definition('packages/shared-logger/src/format.ts:format@4:1'))).toBeTrue();
		expect(excludes(definition('apps/api/src/logger.ts:info@1:1'))).toBeFalse();
	});

	test('supports source globs and zero-directory double-star matches', () => {
		const excludes = createSourceExclusionMatcher(['**/logger.ts', 'packages/logging/**']);

		expect(excludes(definition('logger.ts:info@1:1'))).toBeTrue();
		expect(excludes(definition('packages/~core/logger.ts:info@39:2'))).toBeTrue();
		expect(excludes(definition('packages/logging/src/json/format.ts:format@2:1'))).toBeTrue();
		expect(excludes(definition('packages/~core/logging.ts:info@39:2'))).toBeFalse();
	});

	test('regular expressions can target human-readable source identities without global-state leaks', () => {
		const excludes = createSourceExclusionMatcher([/logger\.ts:(debug|info)@/g]);

		expect(excludes(definition('packages/core/logger.ts:info@10:2'))).toBeTrue();
		expect(excludes(definition('packages/core/logger.ts:info@10:2'))).toBeTrue();
		expect(excludes(definition('packages/core/logger.ts:error@20:2'))).toBeFalse();
	});
});
