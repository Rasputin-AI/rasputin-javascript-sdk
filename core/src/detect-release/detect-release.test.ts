import { afterEach, describe, expect, spyOn, test } from 'bun:test';
import { mkdir, mkdtemp, rm, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { detectRelease } from './detect-release';

const SHA = 'a1b2c3d4e5f6789012345678abcdef0123456789';
const SHORT = 'a1b2c3d';
const EMPTY_DIR = import.meta.dirname;

describe('detectRelease', () => {
	const warns: string[] = [];
	let warnSpy: ReturnType<typeof spyOn>;
	const tempDirs: string[] = [];

	afterEach(async () => {
		warns.length = 0;
		warnSpy?.mockRestore();
		while (tempDirs.length) {
			await rm(tempDirs.pop()!, { recursive: true, force: true });
		}
	});

	const captureWarn = () => {
		warnSpy = spyOn(console, 'warn').mockImplementation((message: string) => {
			warns.push(String(message));
		});
	};

	const tempGit = async () => {
		const dir = await mkdtemp(join(tmpdir(), 'rasputin-release-'));
		tempDirs.push(dir);
		await mkdir(join(dir, '.git'));
		return dir;
	};

	test('explicit release wins over env', () => {
		captureWarn();
		expect(
			detectRelease({
				release: SHA,
				env: { GIT_COMMIT: SHORT, VERCEL_GIT_COMMIT_SHA: 'bbbbbbb' },
				cwd: EMPTY_DIR,
			}),
		).toBe(SHA);
		expect(warns).toEqual([]);
	});

	test('trims explicit release and ignores empty/whitespace', () => {
		captureWarn();
		expect(detectRelease({ release: `  ${SHORT}  `, env: {}, cwd: EMPTY_DIR })).toBe(SHORT);
		expect(detectRelease({ release: '   ', env: { GIT_SHA: 'ccccccc' }, cwd: EMPTY_DIR })).toBe(
			'ccccccc',
		);
		expect(detectRelease({ release: '', env: { COMMIT_SHA: 'ddddddd' }, cwd: EMPTY_DIR })).toBe(
			'ddddddd',
		);
		expect(detectRelease({ release: '', env: { GIT_COMMIT: 'eeeeeee' }, cwd: EMPTY_DIR })).toBe(
			'eeeeeee',
		);
	});

	test('RASPUTIN_RELEASE beats platform env vars', () => {
		captureWarn();
		expect(
			detectRelease({
				env: {
					RASPUTIN_RELEASE: 'aaaaaaa',
					VERCEL_GIT_COMMIT_SHA: 'bbbbbbb',
				},
				cwd: EMPTY_DIR,
			}),
		).toBe('aaaaaaa');
	});

	test('platform env vars in priority order', () => {
		captureWarn();
		expect(detectRelease({ env: { VERCEL_GIT_COMMIT_SHA: '1111111' }, cwd: EMPTY_DIR })).toBe(
			'1111111',
		);
		expect(
			detectRelease({
				env: { RAILWAY_GIT_COMMIT_SHA: '2222222', VERCEL_GIT_COMMIT_SHA: '1111111' },
				cwd: EMPTY_DIR,
			}),
		).toBe('1111111');
		expect(detectRelease({ env: { RAILWAY_GIT_COMMIT_SHA: '2222222' }, cwd: EMPTY_DIR })).toBe(
			'2222222',
		);
		expect(detectRelease({ env: { RENDER_GIT_COMMIT: '3333333' }, cwd: EMPTY_DIR })).toBe(
			'3333333',
		);
		expect(detectRelease({ env: { COMMIT_REF: '4444444' }, cwd: EMPTY_DIR })).toBe('4444444');
		expect(detectRelease({ env: { CF_PAGES_COMMIT_SHA: '5555555' }, cwd: EMPTY_DIR })).toBe(
			'5555555',
		);
		expect(detectRelease({ env: { HEROKU_SLUG_COMMIT: '6666666' }, cwd: EMPTY_DIR })).toBe(
			'6666666',
		);
	});

	test('generic git env vars in priority order', () => {
		captureWarn();
		expect(detectRelease({ env: { GIT_COMMIT: '7777777' }, cwd: EMPTY_DIR })).toBe('7777777');
		expect(
			detectRelease({
				env: { COMMIT_SHA: '8888888', GIT_COMMIT: '7777777' },
				cwd: EMPTY_DIR,
			}),
		).toBe('7777777');
		expect(detectRelease({ env: { COMMIT_SHA: '8888888' }, cwd: EMPTY_DIR })).toBe('8888888');
		expect(detectRelease({ env: { GIT_SHA: '9999999' }, cwd: EMPTY_DIR })).toBe('9999999');
	});

	test('platform vars beat generic vars', () => {
		captureWarn();
		expect(
			detectRelease({
				env: {
					GIT_COMMIT: '7777777',
					RENDER_GIT_COMMIT: '3333333',
				},
				cwd: EMPTY_DIR,
			}),
		).toBe('3333333');
	});

	test('trims env values and skips blanks', () => {
		captureWarn();
		expect(
			detectRelease({
				env: {
					VERCEL_GIT_COMMIT_SHA: '  ',
					GIT_COMMIT: `  ${SHORT}  `,
				},
				cwd: EMPTY_DIR,
			}),
		).toBe(SHORT);
	});

	test('rejects non-SHA values and continues looking', () => {
		captureWarn();
		expect(
			detectRelease({
				release: 'v1.2.3',
				env: { RASPUTIN_RELEASE: 'main', VERCEL_GIT_COMMIT_SHA: SHORT },
				cwd: EMPTY_DIR,
			}),
		).toBe(SHORT);
		expect(warns).toHaveLength(2);
		expect(warns[0]).toContain('release option');
		expect(warns[0]).toContain('v1.2.3');
		expect(warns[1]).toContain('RASPUTIN_RELEASE');
		expect(warns[1]).toContain('main');
	});

	test('reads detached HEAD from .git', async () => {
		captureWarn();
		const dir = await tempGit();
		await writeFile(join(dir, '.git', 'HEAD'), `${SHA}\n`);
		expect(detectRelease({ env: {}, cwd: dir })).toBe(SHA);
		expect(warns).toEqual([]);
	});

	test('follows ref file and packed-refs', async () => {
		captureWarn();
		const withRef = await tempGit();
		await mkdir(join(withRef, '.git', 'refs', 'heads'), { recursive: true });
		await writeFile(join(withRef, '.git', 'HEAD'), 'ref: refs/heads/main\n');
		await writeFile(join(withRef, '.git', 'refs', 'heads', 'main'), `${SHORT}\n`);
		expect(detectRelease({ env: {}, cwd: withRef })).toBe(SHORT);

		const packedOnly = await tempGit();
		await writeFile(join(packedOnly, '.git', 'HEAD'), 'ref: refs/heads/main\n');
		await writeFile(
			join(packedOnly, '.git', 'packed-refs'),
			`# pack-refs with: peeled fully-peeled sorted\n${SHA} refs/heads/main\n`,
		);
		expect(detectRelease({ env: {}, cwd: packedOnly })).toBe(SHA);
		expect(warns).toEqual([]);
	});

	test('undefined fallback warns every time', () => {
		captureWarn();
		expect(detectRelease({ env: {}, cwd: EMPTY_DIR })).toBeUndefined();
		expect(detectRelease({ release: undefined, env: {}, cwd: EMPTY_DIR })).toBeUndefined();
		expect(warns).toHaveLength(2);
		expect(warns[0]).toContain('[rasputin] No release detected');
		expect(warns[0]).toContain('RASPUTIN_RELEASE');
		expect(warns[0]).toContain('Events are not sent without a release');
	});
});
