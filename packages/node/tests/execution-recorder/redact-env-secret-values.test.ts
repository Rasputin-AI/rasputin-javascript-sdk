import { describe, expect, test } from 'bun:test';
import { RASPUTIN_REDACTED } from '@rasputin-ai/core';
import { createExecutionRecorder } from '../../src/execution-recorder/execution-recorder';
import { safeSerialize } from '../../src/execution-recorder/safe-serialize';
import { errorState } from '../error-state';
import { runScoped } from '../run-scoped';

const withEnv = (vars: Record<string, string>, run: () => void) => {
	const previous = new Map<string, string | undefined>();
	for (const key of Object.keys(vars)) {
		previous.set(key, process.env[key]);
		process.env[key] = vars[key];
	}
	try {
		run();
	} finally {
		for (const [key, value] of previous) {
			if (value === undefined) delete process.env[key];
			else process.env[key] = value;
		}
	}
};

describe('env secret value redaction', () => {
	test('safeSerialize without a matcher still does not scan ordinary strings', () => {
		const serialized = safeSerialize({
			note: 'postgres://user:hunter2@localhost/db password=hunter2',
		}) as { note: string };
		expect(serialized.note).toContain('hunter2');
	});

	test('injected matcher redacts secrets inside non-sensitive strings', () => {
		const serialized = safeSerialize(
			{
				note: 'see postgres://user:hunter2@localhost/db token=p%40ssw0rd-hunter2',
				ok: true,
			},
			{
				redactSecretValues: (text) =>
					text
						.replaceAll('p%40ssw0rd-hunter2', RASPUTIN_REDACTED)
						.replaceAll('hunter2', RASPUTIN_REDACTED),
			},
		) as { note: string; ok: boolean };
		expect(serialized.ok).toBe(true);
		expect(serialized.note).not.toContain('hunter2');
		expect(serialized.note).toContain(RASPUTIN_REDACTED);
	});

	test('recorder redacts env secrets in arguments, returns, and thrown messages', () => {
		const secret = 'rp_env_secret_value_a8f3c1e2';
		withEnv({ API_SECRET: secret }, () => {
			const execution = createExecutionRecorder({ enabled: true });
			const work = execution.trace('src/work.ts:work', (note: string) => {
				if (note.includes('fail')) throw new Error(`could not connect with ${secret}`);
				return `used ${secret}`;
			});

			let thrown: unknown;
			try {
				runScoped(execution, { kind: 'job', name: 'secrets' }, () => work(`fail ${secret}`));
			} catch (error) {
				thrown = error;
			}

			expect((thrown as Error).message).toContain(secret);
			const payload = JSON.stringify(errorState(execution, thrown));
			expect(payload).not.toContain(secret);
			expect(payload).toContain(RASPUTIN_REDACTED);
		});
	});

	test('recorder redacts a connection-URL password when only that component leaks', () => {
		withEnv(
			{
				DATABASE_URL: 'postgres://app:p%40ssw0rd-hunter2@db.internal:5432/app',
			},
			() => {
				const execution = createExecutionRecorder({ enabled: true });
				const work = execution.trace('src/db.ts:connect', (message: string) => {
					throw new Error(message);
				});

				let thrown: unknown;
				try {
					runScoped(execution, { kind: 'job', name: 'db' }, () =>
						work('password authentication failed for "p@ssw0rd-hunter2"'),
					);
				} catch (error) {
					thrown = error;
				}

				expect((thrown as Error).message).toContain('p@ssw0rd-hunter2');
				const payload = JSON.stringify(errorState(execution, thrown));
				expect(payload).not.toContain('p@ssw0rd-hunter2');
				expect(payload).not.toContain('p%40ssw0rd-hunter2');
				expect(payload).toContain(RASPUTIN_REDACTED);
			},
		);
	});
});
