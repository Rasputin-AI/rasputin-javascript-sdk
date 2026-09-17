import { afterEach, describe, expect, spyOn, test } from 'bun:test';
import { parseReleaseSha } from '../src/parse-release-sha';

const SHA = 'a1b2c3d4e5f6789012345678abcdef0123456789';
const SHORT = 'a1b2c3d';

describe('parseReleaseSha', () => {
	const warns: string[] = [];
	let warnSpy: ReturnType<typeof spyOn>;

	afterEach(() => {
		warns.length = 0;
		warnSpy?.mockRestore();
	});

	const captureWarn = () => {
		warnSpy = spyOn(console, 'warn').mockImplementation((message: string) => {
			warns.push(String(message));
		});
	};

	test('returns a trimmed git SHA', () => {
		captureWarn();
		expect(parseReleaseSha(SHA)).toBe(SHA);
		expect(parseReleaseSha(`  ${SHORT}  `)).toBe(SHORT);
		expect(warns).toEqual([]);
	});

	test('returns undefined for missing or blank values without warning', () => {
		captureWarn();
		expect(parseReleaseSha()).toBeUndefined();
		expect(parseReleaseSha('')).toBeUndefined();
		expect(parseReleaseSha('   ')).toBeUndefined();
		expect(warns).toEqual([]);
	});

	test('rejects non-SHA values and warns', () => {
		captureWarn();
		expect(parseReleaseSha('v1.2.3')).toBeUndefined();
		expect(parseReleaseSha('main')).toBeUndefined();
		expect(warns).toHaveLength(2);
		expect(warns[0]).toContain('v1.2.3');
		expect(warns[1]).toContain('main');
	});
});
