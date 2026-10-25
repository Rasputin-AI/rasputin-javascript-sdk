import { afterAll, describe, expect, test } from 'bun:test';
import { spawnSync } from 'node:child_process';
import { tmpdir } from 'node:os';
import { join, resolve } from 'node:path';
import { buildNodeProbe } from '../../../../scripts/build-node-probe';
import { createExecutionRecorder } from '../../src/execution-recorder/execution-recorder';
import type {
	SessionCaptureView,
	SessionRecordingPayload,
} from '../../src/execution-recorder/execution-recorder-hooks';
import { createSafeSerializer } from '../../src/execution-recorder/safe-serialize';
import { runScoped } from '../run-scoped';

const enterArgs = (
	state:
		| {
				events: Array<{ type: string; args?: unknown; argsOmitted?: boolean; functionId?: string }>;
				functions: Array<{ name: string; functionId: string }>;
		  }
		| undefined,
	name: string,
) => {
	const functionId = state?.functions.find((definition) => definition.name === name)?.functionId;
	return state?.events.find(
		(event) => event.type === 'function_enter' && event.functionId === functionId,
	);
};

const capture = (overrides?: Partial<SessionCaptureView>): SessionCaptureView => ({
	sessionId: 's1',
	expiresAtMs: 2_000,
	...overrides,
});

describe('manual session admission', () => {
	test('a successful named job is retained and uploaded when admitted at start', () => {
		const uploads: SessionRecordingPayload[] = [];
		const sessions = new Map<string, SessionCaptureView>([['job:sync', capture()]]);
		let remaining = 1;
		const execution = createExecutionRecorder(
			{ enabled: true, adaptive: { enabled: true } },
			{
				nowMs: () => 1_000,
				sessionCaptureSnapshot: () => sessions,
				consumeSession: (key) => {
					if (key !== 'job:sync' || remaining-- <= 0) return undefined;
					return sessions.get('job:sync');
				},
				onSessionRecording: (payload) => uploads.push(payload),
			},
		);
		const work = execution.trace('src/jobs.ts:work', (id: string) => id);
		const result = runScoped(execution, { kind: 'job', name: 'sync' }, () => work('ok'));
		expect(result).toBe('ok');
		expect(uploads).toHaveLength(1);
		expect(uploads[0]?.outcome).toBe('success');
		expect(uploads[0]?.sessionId).toBe('s1');
		expect(enterArgs(uploads[0]?.runtimeState, 'work')?.args).toEqual(['ok']);
		expect(execution.getStats().successfulExecutionsDiscarded).toBe(0);
	});

	test('a failed admitted execution still uploads a recording', () => {
		const uploads: SessionRecordingPayload[] = [];
		const sessions = new Map<string, SessionCaptureView>([['job:sync', capture()]]);
		let remaining = 1;
		const execution = createExecutionRecorder(
			{ enabled: true, adaptive: { enabled: true } },
			{
				nowMs: () => 1_000,
				sessionCaptureSnapshot: () => sessions,
				consumeSession: () => {
					if (remaining-- <= 0) return undefined;
					return sessions.get('job:sync');
				},
				onSessionRecording: (payload) => uploads.push(payload),
			},
		);
		const work = execution.trace('src/jobs.ts:work', () => {
			throw new Error('boom');
		});
		expect(() => runScoped(execution, { kind: 'job', name: 'sync' }, () => work())).toThrow('boom');
		expect(uploads).toHaveLength(1);
		expect(uploads[0]?.outcome).toBe('error');
		expect(uploads[0]?.sessionId).toBe('s1');
	});

	test('unnamed scopes never consume a session', () => {
		let consumed = 0;
		const sessions = new Map<string, SessionCaptureView>([['http:GET:/orders/:id', capture()]]);
		const execution = createExecutionRecorder(
			{ enabled: true, adaptive: { enabled: true } },
			{
				nowMs: () => 1_000,
				sessionCaptureSnapshot: () => sessions,
				consumeSession: () => {
					consumed++;
					return sessions.get('http:GET:/orders/:id');
				},
				onSessionRecording: () => {
					throw new Error('unnamed scopes must not upload');
				},
			},
		);
		runScoped(execution, { kind: 'http', request: { method: 'GET' } }, () => 'ok');
		expect(consumed).toBe(0);
	});

	test('late route admits only from the start-time session snapshot', () => {
		const uploads: SessionRecordingPayload[] = [];
		const live = new Map<string, SessionCaptureView>();
		let remaining = 1;
		const execution = createExecutionRecorder(
			{ enabled: true, adaptive: { enabled: true } },
			{
				nowMs: () => 1_000,
				sessionCaptureSnapshot: () => live,
				consumeSession: (key) => {
					if (key !== 'http:GET:/orders/:id' || remaining-- <= 0) return undefined;
					return live.get(key);
				},
				onSessionRecording: (payload) => uploads.push(payload),
			},
		);
		const scope = execution.createScope({ kind: 'http', request: { method: 'GET' } });
		live.set('http:GET:/orders/:id', capture());
		scope.mergeMetadata({ request: { route: '/orders/:id' } });
		scope.run(() => 'ok');
		scope.finish();
		expect(uploads).toHaveLength(0);

		const lateLive = new Map<string, SessionCaptureView>([['http:GET:/orders/:id', capture()]]);
		let lateRemaining = 1;
		const late = createExecutionRecorder(
			{ enabled: true, adaptive: { enabled: true } },
			{
				nowMs: () => 1_000,
				sessionCaptureSnapshot: () => lateLive,
				consumeSession: (key) => {
					if (lateRemaining-- <= 0) return undefined;
					return lateLive.get(key);
				},
				onSessionRecording: (payload) => uploads.push(payload),
			},
		);
		const admitted = late.createScope({ kind: 'http', request: { method: 'GET' } });
		admitted.mergeMetadata({ request: { route: '/orders/:id' } });
		admitted.run(() => 'ok');
		admitted.finish();
		expect(uploads).toHaveLength(1);
	});

	test('a session that arrives after createScope cannot flip that execution', () => {
		const uploads: SessionRecordingPayload[] = [];
		const live = new Map<string, SessionCaptureView>();
		const execution = createExecutionRecorder(
			{ enabled: true, adaptive: { enabled: true } },
			{
				nowMs: () => 1_000,
				sessionCaptureSnapshot: () => live,
				consumeSession: () => live.get('job:sync'),
				onSessionRecording: (payload) => uploads.push(payload),
			},
		);
		const scope = execution.createScope({ kind: 'job', name: 'sync' });
		live.set('job:sync', capture());
		scope.run(() => 'ok');
		scope.finish();
		expect(uploads).toHaveLength(0);
	});

	test('override serializer is frozen at admission', () => {
		const tight = createSafeSerializer({ maxStringLength: 32 });
		const uploads: SessionRecordingPayload[] = [];
		const sessions = new Map<string, SessionCaptureView>([
			['job:sync', capture({ serializer: tight })],
		]);
		let remaining = 1;
		const execution = createExecutionRecorder(
			{ enabled: true, adaptive: { enabled: true }, maxStringLength: 500 },
			{
				nowMs: () => 1_000,
				sessionCaptureSnapshot: () => sessions,
				consumeSession: () => {
					if (remaining-- <= 0) return undefined;
					return sessions.get('job:sync');
				},
				onSessionRecording: (payload) => uploads.push(payload),
			},
		);
		const work = execution.trace('src/jobs.ts:work', (value: string) => value);
		const scope = execution.createScope({ kind: 'job', name: 'sync' });
		sessions.set(
			'job:sync',
			capture({ serializer: createSafeSerializer({ maxStringLength: 4000 }) }),
		);
		scope.run(() => work('abcdefghijklmnopqrstuvwxyz0123456789'));
		scope.finish();
		const enter = enterArgs(uploads[0]?.runtimeState, 'work');
		const captured = Array.isArray(enter?.args) ? enter.args[0] : undefined;
		expect(captured).toMatchObject({
			__rasputin_truncated: true,
			__reason: 'max_string_length',
			__original_length: 36,
			value: 'abcdefghijklmnopqrstuvwxyz012345',
		});
	});

	test('session maxDepth can exceed the process recorder default', () => {
		const uploads: SessionRecordingPayload[] = [];
		const sessions = new Map<string, SessionCaptureView>([
			[
				'job:sync',
				capture({
					serializer: createSafeSerializer({ maxDepth: 6 }),
				}),
			],
		]);
		let remaining = 1;
		const execution = createExecutionRecorder(
			{ enabled: true, adaptive: { enabled: true }, maxDepth: 3 },
			{
				nowMs: () => 1_000,
				sessionCaptureSnapshot: () => sessions,
				consumeSession: () => {
					if (remaining-- <= 0) return undefined;
					return sessions.get('job:sync');
				},
				onSessionRecording: (payload) => uploads.push(payload),
			},
		);
		const work = execution.trace('src/jobs.ts:work', (value: unknown) => value);
		runScoped(execution, { kind: 'job', name: 'sync' }, () =>
			work({ a: { b: { c: { d: { e: { f: 1 } } } } } }),
		);
		const enter = enterArgs(uploads[0]?.runtimeState, 'work');
		expect(Array.isArray(enter?.args) ? enter.args[0] : undefined).toEqual({
			a: { b: { c: { d: { e: { f: 1 } } } } },
		});
	});

	test('session maxCapturedCallsPerFunction can exceed the process default', () => {
		const uploads: SessionRecordingPayload[] = [];
		const sessions = new Map<string, SessionCaptureView>([
			['job:sync', capture({ maxCapturedCallsPerFunction: 6 })],
		]);
		let remaining = 1;
		const execution = createExecutionRecorder(
			{ enabled: true, adaptive: { enabled: true }, maxCapturedCallsPerFunction: 3 },
			{
				nowMs: () => 1_000,
				sessionCaptureSnapshot: () => sessions,
				consumeSession: () => {
					if (remaining-- <= 0) return undefined;
					return sessions.get('job:sync');
				},
				onSessionRecording: (payload) => uploads.push(payload),
			},
		);
		const work = execution.trace('src/jobs.ts:work', (value: number) => value);
		runScoped(execution, { kind: 'job', name: 'sync' }, () => {
			for (let index = 0; index < 6; index += 1) work(index);
		});
		const enters = uploads[0]?.runtimeState.events.filter(
			(event) => event.type === 'function_enter',
		);
		expect(enters).toHaveLength(6);
		expect(
			uploads[0]?.runtimeState.events.some((event) => event.type === 'function_calls_suppressed'),
		).toBe(false);
	});

	test('session exclude sources skip extra functions and redact keys ride the upload', () => {
		const uploads: SessionRecordingPayload[] = [];
		const sessions = new Map<string, SessionCaptureView>([
			[
				'job:sync',
				capture({
					excludeSources: ['src/logger.ts'],
					redactKeys: ['email'],
					scrubPII: true,
				}),
			],
		]);
		let remaining = 1;
		const execution = createExecutionRecorder(
			{ enabled: true, adaptive: { enabled: true } },
			{
				nowMs: () => 1_000,
				sessionCaptureSnapshot: () => sessions,
				consumeSession: () => {
					if (remaining-- <= 0) return undefined;
					return sessions.get('job:sync');
				},
				onSessionRecording: (payload) => uploads.push(payload),
			},
		);
		const log = execution.trace('src/logger.ts:log', (message: string) => message);
		const work = execution.trace('src/jobs.ts:work', (id: string) => {
			log('secret');
			return id;
		});
		runScoped(execution, { kind: 'job', name: 'sync' }, () => work('ok'));
		expect(uploads).toHaveLength(1);
		expect(uploads[0]?.redactKeys).toEqual(['email']);
		expect(uploads[0]?.scrubPii).toBe(true);
		expect(enterArgs(uploads[0]?.runtimeState, 'work')?.args).toEqual(['ok']);
		expect(enterArgs(uploads[0]?.runtimeState, 'log')).toBeUndefined();
	});

	test('observes successful HTTP and jobs, not unnamed scopes', () => {
		const seen: string[] = [];
		const execution = createExecutionRecorder(
			{ enabled: true },
			{ observeExecutionType: (key) => seen.push(key) },
		);
		runScoped(execution, { kind: 'job', name: 'sync-invoices' }, () => 'ok');
		const http = execution.createScope({ kind: 'http', request: { method: 'GET' } });
		http.mergeMetadata({ request: { route: '/orders/:id' } });
		http.run(() => 'ok');
		http.finish();
		runScoped(execution, { kind: 'http', request: { method: 'GET' } }, () => 'ok');
		expect(seen).toEqual(['job:sync-invoices', 'http:GET:/orders/:id']);
	});
});

describe('session recording on Node and Bun', () => {
	const probe = resolve('packages/node/tests/execution-recorder/session-recording-probe.ts');
	let nodeProbe: string | undefined;

	afterAll(async () => {
		if (!nodeProbe) return;
		try {
			await Bun.file(nodeProbe).unlink();
		} catch {
			// Temp probe leftover is harmless.
		}
	});

	test('admitted successes capture args on both runtimes', () => {
		nodeProbe = buildNodeProbe(probe, join(tmpdir(), `rasputin-session-probe-${process.pid}.mjs`));
		const runtimes = [process.execPath, 'node'];
		const scripts = [probe, nodeProbe];
		for (let index = 0; index < runtimes.length; index++) {
			const runtime = runtimes[index] as string;
			const script = scripts[index] as string;
			const result = spawnSync(runtime, [script], { encoding: 'utf8' });
			if (result.status !== 0) {
				throw new Error(`${runtime} session probe failed: ${result.stderr || result.stdout}`);
			}
			const marker = result.stdout.indexOf('RASPUTIN_SESSION');
			if (marker < 0) {
				throw new Error(
					`${runtime} session probe produced no result: ${result.stderr || result.stdout}`,
				);
			}
			const parsed = JSON.parse(result.stdout.slice(marker + 'RASPUTIN_SESSION'.length)) as {
				uploaded: boolean;
				args: unknown;
				outcome?: string;
			};
			expect(parsed.uploaded, runtime).toBe(true);
			expect(parsed.outcome, runtime).toBe('success');
			expect(parsed.args, runtime).toEqual(['usr_1']);
		}
	});
});
