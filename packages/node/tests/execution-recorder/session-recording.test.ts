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
				events: Array<{
					type: string;
					callId?: number;
					args?: unknown;
					argsOmitted?: boolean;
					functionId?: string;
				}>;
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

const namedEnters = (
	state:
		| {
				events: Array<{
					type: string;
					args?: unknown;
					argsOmitted?: boolean;
					functionId?: string;
				}>;
				functions: Array<{ name: string; functionId: string }>;
		  }
		| undefined,
	name: string,
) => {
	const functionId = state?.functions.find((definition) => definition.name === name)?.functionId;
	return (
		state?.events.filter(
			(event) => event.type === 'function_enter' && event.functionId === functionId,
		) ?? []
	);
};

const exitReturn = (
	state:
		| {
				events: Array<{ type: string; callId?: number; returnValue?: unknown }>;
		  }
		| undefined,
	enter: { callId?: number } | undefined,
) => {
	if (enter?.callId === undefined) return undefined;
	const exit = state?.events.find(
		(event) => event.type === 'function_exit' && event.callId === enter.callId,
	);
	return exit && 'returnValue' in exit ? exit.returnValue : undefined;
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
			{ enabled: true },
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
			{ enabled: true },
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
			{ enabled: true },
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

	test('a skipped route does not consume or attach a session to the final handler', () => {
		const uploads: SessionRecordingPayload[] = [];
		const consumed: string[] = [];
		const sessions = new Map<string, SessionCaptureView>([['http:GET:/skip/fixed', capture()]]);
		const execution = createExecutionRecorder(
			{ enabled: true },
			{
				nowMs: () => 1_000,
				sessionCaptureSnapshot: () => sessions,
				consumeSession: (key) => {
					consumed.push(key);
					return sessions.get(key);
				},
				onSessionRecording: (payload) => uploads.push(payload),
			},
		);
		const fail = execution.trace('src/http.ts:fail', (id: string) => {
			throw new Error(id);
		});
		const scope = execution.createScope({ kind: 'http', request: { method: 'GET' } });
		scope.mergeMetadata({ request: { route: '/skip/fixed' } });
		scope.mergeMetadata({ request: { route: '/skip/:id' } });
		let state: ReturnType<typeof execution.getErrorState>;
		try {
			scope.run(() => fail('fixed'));
		} catch (error) {
			state = execution.getErrorState(scope.observeError(error));
		}
		scope.finish();
		expect(consumed).toEqual([]);
		expect(uploads).toHaveLength(0);
		expect(enterArgs(state, 'fail')?.argsOmitted).toBe(true);
	});

	test('late route admits only from the start-time session snapshot', () => {
		const uploads: SessionRecordingPayload[] = [];
		const live = new Map<string, SessionCaptureView>();
		let remaining = 1;
		const execution = createExecutionRecorder(
			{ enabled: true },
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
			{ enabled: true },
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
			{ enabled: true },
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
			{ enabled: true, maxStringLength: 500 },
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
			{ enabled: true, maxDepth: 3 },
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
			{ enabled: true, maxCapturedCallsPerFunction: 3 },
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
				}),
			],
		]);
		let remaining = 1;
		const execution = createExecutionRecorder(
			{ enabled: true },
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
		expect(enterArgs(uploads[0]?.runtimeState, 'work')?.args).toEqual(['ok']);
		expect(enterArgs(uploads[0]?.runtimeState, 'log')).toBeUndefined();
	});

	test('session arguments captured before a handoff are absent from the ordinary error snapshot', () => {
		const uploads: SessionRecordingPayload[] = [];
		const sessions = new Map<string, SessionCaptureView>([['http:GET:/skip/fixed', capture()]]);
		const execution = createExecutionRecorder(
			{ enabled: true },
			{
				nowMs: () => 1_000,
				sessionCaptureSnapshot: () => sessions,
				consumeSession: (key) => sessions.get(key),
				onSessionRecording: (payload) => uploads.push(payload),
			},
		);
		const work = execution.trace('src/http.ts:work', (id: string) => id);
		const fail = execution.trace('src/http.ts:fail', (id: string) => {
			throw new Error(id);
		});
		const scope = execution.createScope({ kind: 'http', request: { method: 'GET' } });
		scope.mergeMetadata({ request: { route: '/skip/fixed' } });
		scope.run(() => work('secret'));
		scope.mergeMetadata({ request: { route: '/skip/:id' } });
		let observation: ReturnType<typeof scope.observeError> | undefined;
		try {
			scope.run(() => fail('final'));
		} catch (error) {
			observation = scope.observeError(error);
		}
		if (!observation) throw new Error('expected error observation');
		const beforeFinish = execution.getErrorState(observation);
		expect(enterArgs(beforeFinish, 'work')?.argsOmitted).toBe(true);
		expect(enterArgs(beforeFinish, 'work')?.args).toBeUndefined();
		scope.finish();
		expect(uploads).toHaveLength(0);
		const afterFinish = execution.getErrorState(observation);
		expect(enterArgs(afterFinish, 'work')?.argsOmitted).toBe(true);
		expect(enterArgs(afterFinish, 'work')?.args).toBeUndefined();
	});

	test('a session-only return is omitted from ordinary ingest after an in-flight handoff', () => {
		const uploads: SessionRecordingPayload[] = [];
		const sessions = new Map<string, SessionCaptureView>([['http:GET:/skip/fixed', capture()]]);
		const execution = createExecutionRecorder(
			{ enabled: true },
			{
				nowMs: () => 1_000,
				sessionCaptureSnapshot: () => sessions,
				consumeSession: (key) => sessions.get(key),
				onSessionRecording: (payload) => uploads.push(payload),
			},
		);
		let scope: ReturnType<typeof execution.createScope>;
		const work = execution.trace('src/http.ts:work', (id: string) => {
			scope.mergeMetadata({ request: { route: '/skip/:id' } });
			return id;
		});
		const fail = execution.trace('src/http.ts:fail', () => {
			throw new Error('boom');
		});
		scope = execution.createScope({ kind: 'http', request: { method: 'GET' } });
		scope.mergeMetadata({ request: { route: '/skip/fixed' } });
		let observation: ReturnType<typeof scope.observeError> | undefined;
		try {
			scope.run(() => {
				work('secret');
				fail();
			});
		} catch (error) {
			observation = scope.observeError(error);
		}
		if (!observation) throw new Error('expected error observation');
		const beforeFinish = execution.getErrorState(observation);
		const enter = enterArgs(beforeFinish, 'work');
		expect(enter?.argsOmitted).toBe(true);
		expect(enter?.args).toBeUndefined();
		expect(exitReturn(beforeFinish, enter)).toBeUndefined();
		scope.finish();
		expect(uploads).toHaveLength(0);
		const afterFinish = execution.getErrorState(observation);
		expect(enterArgs(afterFinish, 'work')?.argsOmitted).toBe(true);
		expect(exitReturn(afterFinish, enterArgs(afterFinish, 'work'))).toBeUndefined();
	});

	test('a later session does not receive values captured under an earlier session', () => {
		const uploads: SessionRecordingPayload[] = [];
		const sessions = new Map<string, SessionCaptureView>([
			['http:GET:/skip/fixed', capture({ sessionId: 's1' })],
			['http:GET:/skip/:id', capture({ sessionId: 's2' })],
		]);
		const execution = createExecutionRecorder(
			{ enabled: true },
			{
				nowMs: () => 1_000,
				sessionCaptureSnapshot: () => sessions,
				consumeSession: (key) => sessions.get(key),
				onSessionRecording: (payload) => uploads.push(payload),
			},
		);
		let scope: ReturnType<typeof execution.createScope>;
		const work = execution.trace('src/http.ts:work', (id: string) => {
			scope.mergeMetadata({ request: { route: '/skip/:id' } });
			return id;
		});
		const fail = execution.trace('src/http.ts:fail', () => {
			throw new Error('boom');
		});
		scope = execution.createScope({ kind: 'http', request: { method: 'GET' } });
		scope.mergeMetadata({ request: { route: '/skip/fixed' } });
		try {
			scope.run(() => {
				work('secret');
				fail();
			});
		} catch {
			// The failure retains the snapshot for the final session.
		}
		scope.finish();
		expect(uploads).toHaveLength(1);
		expect(uploads[0]?.sessionId).toBe('s2');
		expect(enterArgs(uploads[0]?.runtimeState, 'work')?.args).not.toEqual(['secret']);
		expect(
			exitReturn(uploads[0]?.runtimeState, enterArgs(uploads[0]?.runtimeState, 'work')),
		).not.toBe('secret');
	});

	test('a denied session source exclusion does not drop an ordinary adaptive trace', () => {
		const uploads: SessionRecordingPayload[] = [];
		const sessions = new Map<string, SessionCaptureView>([
			['http:GET:/orders/:id', capture({ excludeSources: ['src/logger.ts'] })],
		]);
		let remaining = 1;
		const execution = createExecutionRecorder(
			{ enabled: true },
			{
				nowMs: () => 1_000,
				policySnapshot: () => new Map([['http:GET:/orders/:id', 2_000]]),
				sessionCaptureSnapshot: () => sessions,
				consumeSession: (key) => {
					if (key !== 'http:GET:/orders/:id' || remaining-- <= 0) return undefined;
					return sessions.get(key);
				},
				onSessionRecording: (payload) => uploads.push(payload),
			},
		);
		const log = execution.trace('src/logger.ts:log', (message: string) => message);
		const fail = execution.trace('src/http.ts:fail', (id: string) => {
			throw new Error(id);
		});
		const run = (label: string) => {
			const scope = execution.createScope({ kind: 'http', request: { method: 'GET' } });
			scope.mergeMetadata({ request: { route: '/orders/:id' } });
			let observation: ReturnType<typeof scope.observeError> | undefined;
			try {
				scope.run(() => {
					log('visible');
					fail(label);
				});
			} catch (error) {
				observation = scope.observeError(error);
			}
			return { scope, observation };
		};
		const first = run('one');
		const second = run('two');
		first.scope.finish();
		second.scope.finish();
		if (!first.observation || !second.observation) {
			throw new Error('expected error observations');
		}
		expect(uploads).toHaveLength(1);
		expect(enterArgs(uploads[0]?.runtimeState, 'log')).toBeUndefined();
		expect(enterArgs(execution.getErrorState(first.observation), 'log')?.args).toEqual(['visible']);
		expect(enterArgs(execution.getErrorState(second.observation), 'log')?.args).toEqual([
			'visible',
		]);
	});

	test('a session call cap does not upload ordinary extra calls', () => {
		const uploads: SessionRecordingPayload[] = [];
		const sessions = new Map<string, SessionCaptureView>([
			['http:GET:/orders/:id', capture({ maxCapturedCallsPerFunction: 1 })],
		]);
		let remaining = 1;
		const execution = createExecutionRecorder(
			{ enabled: true, maxCapturedCallsPerFunction: 2 },
			{
				nowMs: () => 1_000,
				policySnapshot: () => new Map([['http:GET:/orders/:id', 2_000]]),
				sessionCaptureSnapshot: () => sessions,
				consumeSession: (key) => {
					if (key !== 'http:GET:/orders/:id' || remaining-- <= 0) return undefined;
					return sessions.get(key);
				},
				onSessionRecording: (payload) => uploads.push(payload),
			},
		);
		const seen = execution.trace('src/http.ts:seen', (id: string) => id);
		const fail = execution.trace('src/http.ts:fail', () => {
			throw new Error('boom');
		});
		const scope = execution.createScope({ kind: 'http', request: { method: 'GET' } });
		scope.mergeMetadata({ request: { route: '/orders/:id' } });
		let observation: ReturnType<typeof scope.observeError> | undefined;
		try {
			scope.run(() => {
				seen('a');
				seen('b');
				fail();
			});
		} catch (error) {
			observation = scope.observeError(error);
		}
		scope.finish();
		if (!observation) throw new Error('expected error observation');
		const ordinary = namedEnters(execution.getErrorState(observation), 'seen');
		expect(ordinary).toHaveLength(2);
		expect(ordinary[0]?.args).toEqual(['a']);
		expect(ordinary[1]?.args).toEqual(['b']);
		const recorded = namedEnters(uploads[0]?.runtimeState, 'seen');
		expect(recorded).toHaveLength(1);
		expect(recorded[0]?.args).toEqual(['a']);
	});

	test('a child of an over-limit session-excluded parent is absent from the session upload', () => {
		const uploads: SessionRecordingPayload[] = [];
		const sessions = new Map<string, SessionCaptureView>([
			['job:sync', capture({ excludeSources: ['src/logger.ts'] })],
		]);
		const execution = createExecutionRecorder(
			{ enabled: true, maxCapturedCallsPerFunction: 1 },
			{
				nowMs: () => 1_000,
				sessionCaptureSnapshot: () => sessions,
				consumeSession: () => sessions.get('job:sync'),
				onSessionRecording: (payload) => uploads.push(payload),
			},
		);
		const format = execution.trace('src/util.ts:format', (message: string) => message);
		const log = execution.trace('src/logger.ts:log', (message: string) => format(message));
		const work = execution.trace('src/jobs.ts:work', () => {
			log('one');
			log('two');
			return 'ok';
		});
		runScoped(execution, { kind: 'job', name: 'sync' }, () => work());
		expect(uploads).toHaveLength(1);
		expect(enterArgs(uploads[0]?.runtimeState, 'log')).toBeUndefined();
		expect(enterArgs(uploads[0]?.runtimeState, 'format')).toBeUndefined();
		expect(enterArgs(uploads[0]?.runtimeState, 'work')?.args).toEqual([]);
	});

	test('an over-limit throw after a handoff does not expose session-only arguments', () => {
		const uploads: SessionRecordingPayload[] = [];
		const sessions = new Map<string, SessionCaptureView>([['http:GET:/skip/fixed', capture()]]);
		const execution = createExecutionRecorder(
			{ enabled: true, maxCapturedCallsPerFunction: 1 },
			{
				nowMs: () => 1_000,
				policySnapshot: () => new Map([['http:GET:/skip/:id', 2_000]]),
				sessionCaptureSnapshot: () => sessions,
				consumeSession: (key) => sessions.get(key),
				onSessionRecording: (payload) => uploads.push(payload),
			},
		);
		let scope: ReturnType<typeof execution.createScope>;
		const work = execution.trace('src/http.ts:work', (id: string) => {
			if (id === 'secret') {
				scope.mergeMetadata({ request: { route: '/skip/:id' } });
				throw new Error(id);
			}
			return id;
		});
		scope = execution.createScope({ kind: 'http', request: { method: 'GET' } });
		scope.mergeMetadata({ request: { route: '/skip/fixed' } });
		let observation: ReturnType<typeof scope.observeError> | undefined;
		try {
			scope.run(() => {
				work('one');
				work('secret');
			});
		} catch (error) {
			observation = scope.observeError(error);
		}
		if (!observation) throw new Error('expected error observation');
		const beforeFinish = execution.getErrorState(observation);
		const leaked = (state: typeof beforeFinish) =>
			namedEnters(state, 'work').some(
				(event) => Array.isArray(event.args) && event.args[0] === 'secret',
			);
		expect(leaked(beforeFinish)).toBe(false);
		scope.finish();
		expect(uploads).toHaveLength(0);
		expect(leaked(execution.getErrorState(observation))).toBe(false);
	});

	test('a denied session keeps ordinary adaptive arguments and hides session-only values', () => {
		const uploads: SessionRecordingPayload[] = [];
		const sessions = new Map<string, SessionCaptureView>([
			['http:GET:/orders/:id', capture({ maxCapturedCallsPerFunction: 3 })],
		]);
		let remaining = 1;
		const execution = createExecutionRecorder(
			{ enabled: true, maxCapturedCallsPerFunction: 1 },
			{
				nowMs: () => 1_000,
				policySnapshot: () => new Map([['http:GET:/orders/:id', 2_000]]),
				sessionCaptureSnapshot: () => sessions,
				consumeSession: (key) => {
					if (key !== 'http:GET:/orders/:id' || remaining-- <= 0) return undefined;
					return sessions.get(key);
				},
				onSessionRecording: (payload) => uploads.push(payload),
			},
		);
		const seen = execution.trace('src/http.ts:seen', (id: string) => id);
		const fail = execution.trace('src/http.ts:fail', (id: string) => {
			throw new Error(id);
		});
		const run = (label: string) => {
			const scope = execution.createScope({ kind: 'http', request: { method: 'GET' } });
			scope.mergeMetadata({ request: { route: '/orders/:id' } });
			let observation: ReturnType<typeof scope.observeError> | undefined;
			try {
				scope.run(() => {
					seen('a');
					seen('b');
					fail(label);
				});
			} catch (error) {
				observation = scope.observeError(error);
			}
			return { scope, observation };
		};
		const first = run('one');
		const second = run('two');
		first.scope.finish();
		second.scope.finish();
		if (!first.observation || !second.observation) {
			throw new Error('expected error observations');
		}
		const enters = (
			state:
				| {
						events: Array<{
							type: string;
							args?: unknown;
							argsOmitted?: boolean;
							functionId?: string;
						}>;
						functions: Array<{ name: string; functionId: string }>;
				  }
				| undefined,
			name: string,
		) => {
			const functionId = state?.functions.find(
				(definition) => definition.name === name,
			)?.functionId;
			return (
				state?.events.filter(
					(event) => event.type === 'function_enter' && event.functionId === functionId,
				) ?? []
			);
		};
		expect(uploads).toHaveLength(1);
		const admitted = enters(execution.getErrorState(first.observation), 'seen');
		const denied = enters(execution.getErrorState(second.observation), 'seen');
		const recorded = enters(uploads[0]?.runtimeState, 'seen');
		expect(admitted[0]?.args).toEqual(['a']);
		expect(admitted[1]?.argsOmitted).toBe(true);
		expect(denied[0]?.args).toEqual(['a']);
		expect(denied[1]?.argsOmitted).toBe(true);
		expect(recorded[0]?.args).toEqual(['a']);
		expect(recorded[1]?.args).toEqual(['b']);
	});

	test('a denied capture-session slot does not keep session-only arguments', () => {
		const uploads: SessionRecordingPayload[] = [];
		const sessions = new Map<string, SessionCaptureView>([['http:GET:/orders/:id', capture()]]);
		let remaining = 1;
		const execution = createExecutionRecorder(
			{ enabled: true },
			{
				nowMs: () => 1_000,
				sessionCaptureSnapshot: () => sessions,
				consumeSession: (key) => {
					if (key !== 'http:GET:/orders/:id' || remaining-- <= 0) return undefined;
					return sessions.get(key);
				},
				onSessionRecording: (payload) => uploads.push(payload),
			},
		);
		const fail = execution.trace('src/http.ts:fail', (id: string) => {
			throw new Error(id);
		});
		const first = execution.createScope({ kind: 'http', request: { method: 'GET' } });
		const second = execution.createScope({ kind: 'http', request: { method: 'GET' } });
		first.mergeMetadata({ request: { route: '/orders/:id' } });
		second.mergeMetadata({ request: { route: '/orders/:id' } });
		let firstObservation: ReturnType<typeof first.observeError> | undefined;
		let secondObservation: ReturnType<typeof second.observeError> | undefined;
		try {
			first.run(() => fail('one'));
		} catch (error) {
			firstObservation = first.observeError(error);
		}
		try {
			second.run(() => fail('two'));
		} catch (error) {
			secondObservation = second.observeError(error);
		}
		first.finish();
		second.finish();
		if (!firstObservation || !secondObservation) {
			throw new Error('expected error observations');
		}
		expect(uploads).toHaveLength(1);
		expect(enterArgs(uploads[0]?.runtimeState, 'fail')?.args).toEqual(['one']);
		expect(enterArgs(execution.getErrorState(firstObservation), 'fail')?.argsOmitted).toBe(true);
		const denied = enterArgs(execution.getErrorState(secondObservation), 'fail');
		expect(denied?.argsOmitted).toBe(true);
		expect(denied?.args).toBeUndefined();
	});

	test('a request that started during a session still records after the window expires', () => {
		const uploads: SessionRecordingPayload[] = [];
		let now = 1_000;
		const sessions = new Map<string, SessionCaptureView>([
			['http:GET:/orders/:id', capture({ expiresAtMs: 1_500 })],
		]);
		const execution = createExecutionRecorder(
			{ enabled: true },
			{
				nowMs: () => now,
				sessionCaptureSnapshot: () => sessions,
				consumeSession: (key) => sessions.get(key),
				onSessionRecording: (payload) => uploads.push(payload),
			},
		);
		const scope = execution.createScope({ kind: 'http', request: { method: 'GET' } });
		now = 1_600;
		scope.mergeMetadata({ request: { route: '/orders/:id' } });
		scope.run(() => 'ok');
		scope.finish();
		expect(uploads).toHaveLength(1);
		expect(uploads[0]?.sessionId).toBe('s1');

		const late = execution.createScope({ kind: 'http', request: { method: 'GET' } });
		late.mergeMetadata({ request: { route: '/orders/:id' } });
		late.run(() => 'ok');
		late.finish();
		expect(uploads).toHaveLength(1);
	});

	test('a denied session slot keeps ordinary request input', () => {
		const uploads: SessionRecordingPayload[] = [];
		const sessions = new Map<string, SessionCaptureView>([['http:POST:/orders/:id', capture()]]);
		let remaining = 1;
		const execution = createExecutionRecorder(
			{ enabled: true },
			{
				nowMs: () => 1_000,
				sessionCaptureSnapshot: () => sessions,
				consumeSession: (key) => {
					if (key !== 'http:POST:/orders/:id' || remaining-- <= 0) return undefined;
					return sessions.get(key);
				},
				onSessionRecording: (payload) => uploads.push(payload),
			},
		);
		const fail = execution.trace('src/http.ts:fail', () => {
			throw new Error('boom');
		});
		const run = (sku: string) => {
			const scope = execution.createScope({ kind: 'http', request: { method: 'POST' } });
			scope.mergeMetadata({ request: { route: '/orders/:id' } });
			scope.captureInput({ sku });
			let observation: ReturnType<typeof scope.observeError> | undefined;
			try {
				scope.run(() => fail());
			} catch (error) {
				observation = scope.observeError(error);
			}
			return { scope, observation, sku };
		};
		const first = run('one');
		const second = run('two');
		first.scope.finish();
		second.scope.finish();
		if (!first.observation || !second.observation) {
			throw new Error('expected error observations');
		}
		expect(uploads).toHaveLength(1);
		expect(uploads[0]?.runtimeState.input).toEqual({ sku: 'one' });
		expect(execution.getErrorState(first.observation)?.input).toEqual({ sku: 'one' });
		expect(execution.getErrorState(second.observation)?.input).toEqual({ sku: 'two' });
	});

	test('session input uses the session string-length limit', () => {
		const tight = createSafeSerializer({ maxStringLength: 32 });
		const uploads: SessionRecordingPayload[] = [];
		const sessions = new Map<string, SessionCaptureView>([
			['job:sync', capture({ serializer: tight })],
		]);
		const execution = createExecutionRecorder(
			{ enabled: true, alwaysCaptureValues: true, maxStringLength: 500 },
			{
				nowMs: () => 1_000,
				sessionCaptureSnapshot: () => sessions,
				consumeSession: () => sessions.get('job:sync'),
				onSessionRecording: (payload) => uploads.push(payload),
			},
		);
		const note = 'abcdefghijklmnopqrstuvwxyz0123456789';
		const scope = execution.createScope({ kind: 'job', name: 'sync' });
		scope.captureInput({ note });
		scope.run(() => 'ok');
		scope.finish();
		expect(uploads[0]?.runtimeState.input).toEqual({
			note: {
				__rasputin_truncated: true,
				__reason: 'max_string_length',
				__original_length: 36,
				value: 'abcdefghijklmnopqrstuvwxyz012345',
			},
		});
	});

	test('a denied session hold does not expire ordinary traces before the process hold', async () => {
		const sessions = new Map<string, SessionCaptureView>([
			['http:GET:/orders/:id', capture({ maxExecutionHoldMs: 15 })],
		]);
		let remaining = 1;
		const execution = createExecutionRecorder(
			{ enabled: true, alwaysCaptureValues: true, maxExecutionHoldMs: 80 },
			{
				nowMs: () => 1_000,
				sessionCaptureSnapshot: () => sessions,
				consumeSession: (key) => {
					if (key !== 'http:GET:/orders/:id' || remaining-- <= 0) return undefined;
					return sessions.get(key);
				},
				onSessionRecording: () => {},
			},
		);
		const work = execution.trace('src/http.ts:work', (id: string) => id);
		const first = execution.createScope({ kind: 'http', request: { method: 'GET' } });
		first.mergeMetadata({ request: { route: '/orders/:id' } });
		first.run(() => work('one'));
		first.finish();
		const second = execution.createScope({ kind: 'http', request: { method: 'GET' } });
		second.mergeMetadata({ request: { route: '/orders/:id' } });
		second.run(() => work('kept'));
		await Bun.sleep(40);
		execution.createScope({ kind: 'job', name: 'sweeper' }).finish();
		let observation: ReturnType<typeof second.observeError> | undefined;
		try {
			second.run(() => {
				throw new Error('boom');
			});
		} catch (error) {
			observation = second.observeError(error);
		}
		if (!observation) throw new Error('expected error observation');
		expect(enterArgs(execution.getErrorState(observation), 'work')?.args).toEqual(['kept']);
		second.finish();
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
