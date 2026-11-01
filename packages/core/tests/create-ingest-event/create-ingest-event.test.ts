import { describe, expect, test } from 'bun:test';
import { type Static, Type } from '@sinclair/typebox';
import { Value } from '@sinclair/typebox/value';
import { createIngestEvent } from '../../src/create-ingest-event/create-ingest-event';
import type { Frame } from '../../src/normalize-frames/normalize-frames';

/** Mirrors apps/api ingest IngestEvent — keeps the SDK free of an apps/* import. */
const IngestEventSchema = Type.Object({
	type: Type.String(),
	message: Type.String(),
	stack_frames: Type.Array(
		Type.Object({
			filename: Type.String({ minLength: 1 }),
			in_app: Type.Boolean(),
			function: Type.Optional(Type.String()),
			lineno: Type.Optional(Type.Number()),
			colno: Type.Optional(Type.Number()),
		}),
	),
	code: Type.Optional(Type.Union([Type.String(), Type.Null()])),
	occurred_at: Type.String(),
	environment: Type.Union([
		Type.Literal('local'),
		Type.Literal('staging'),
		Type.Literal('production'),
	]),
	origin: Type.Union([Type.Literal('server'), Type.Literal('client')]),
	resolution: Type.Union([Type.Literal('exact'), Type.Literal('partial'), Type.Literal('none')]),
	release: Type.String({ minLength: 1 }),
	request: Type.Optional(
		Type.Object({
			method: Type.Optional(Type.Union([Type.String(), Type.Null()])),
			route: Type.Optional(Type.Union([Type.String(), Type.Null()])),
			status: Type.Optional(Type.Union([Type.Number(), Type.Null()])),
		}),
	),
	runtime_state: Type.Optional(Type.Unknown()),
});

type WireIngestEvent = Static<typeof IngestEventSchema>;

const frame = (partial: Partial<Frame> & Pick<Frame, 'in_app'>): Frame => ({
	generated: { file: 'dist/index.js', line: 1, column: 1 },
	...partial,
});

describe('createIngestEvent', () => {
	test('builds a wire event the ingest schema accepts', () => {
		const error = new TypeError('User 123 not found');
		const event = createIngestEvent({
			error,
			resolution: 'exact',
			environment: 'production',
			release: 'abc123',
			frames: [
				frame({
					in_app: true,
					original: { file: 'src/users/get-user.ts', line: 42, column: 8, name: 'getUser' },
					function: 'getUser',
				}),
				frame({
					in_app: false,
					generated: {
						file: 'node_modules/elysia/index.js',
						line: 900,
						column: 1,
					},
					function: 'handle',
				}),
			],
			request: { method: 'GET', route: '/users/:id', status: 500 },
			occurredAt: '2026-07-29T12:00:00.000Z',
			origin: 'server',
		});

		expect(event).toEqual({
			type: 'TypeError',
			message: 'User 123 not found',
			stack_frames: [
				{
					filename: 'src/users/get-user.ts',
					function: 'getUser',
					lineno: 42,
					colno: 8,
					in_app: true,
				},
				{
					filename: 'node_modules/elysia/index.js',
					function: 'handle',
					lineno: 900,
					colno: 1,
					in_app: false,
				},
			],
			occurred_at: '2026-07-29T12:00:00.000Z',
			environment: 'production',
			origin: 'server',
			resolution: 'exact',
			release: 'abc123',
			request: { method: 'GET', route: '/users/:id', status: 500 },
		});

		expect(Value.Check(IngestEventSchema, event)).toBe(true);
		const parsed = JSON.parse(JSON.stringify(event)) as WireIngestEvent;
		expect(Value.Check(IngestEventSchema, parsed)).toBe(true);
	});

	test('prefers original path and truncates frames to 50', () => {
		const frames = Array.from({ length: 60 }, (_, i) =>
			frame({
				in_app: true,
				original: { file: `src/f${i}.ts`, line: i + 1, column: 0 },
			}),
		);
		const event = createIngestEvent({
			error: new Error('boom'),
			frames,
			resolution: 'none',
			environment: 'staging',
			release: 'abcdef0',
			origin: 'server',
		});

		expect(event.stack_frames).toHaveLength(50);
		expect(event.stack_frames[0]?.filename).toBe('src/f0.ts');
		expect(event.stack_frames[49]?.filename).toBe('src/f49.ts');
	});

	test('truncates oversized messages to ~8KB', () => {
		const message = 'x'.repeat(20_000);
		const event = createIngestEvent({
			error: new Error(message),
			frames: [],
			resolution: 'none',
			environment: 'production',
			release: 'abcdef0',
			origin: 'server',
		});

		expect(Buffer.byteLength(event.message, 'utf8')).toBeLessThanOrEqual(8 * 1024);
		expect(event.message.startsWith('xxx')).toBe(true);
	});

	test('truncates oversized JSON messages without breaking parse', () => {
		const message = JSON.stringify({ error: 'fail', body: 'x'.repeat(20_000) });
		const event = createIngestEvent({
			error: new Error(message),
			frames: [],
			resolution: 'none',
			environment: 'production',
			release: 'abcdef0',
			origin: 'server',
		});

		expect(Buffer.byteLength(event.message, 'utf8')).toBeLessThanOrEqual(8 * 1024);
		const parsed: unknown = JSON.parse(event.message);
		expect(parsed).toEqual({
			error: 'fail',
			body: expect.stringMatching(/^x+…$/),
		});
	});

	test('string throws use type "string"', () => {
		const event = createIngestEvent({
			error: 'bare string',
			frames: [],
			resolution: 'none',
			environment: 'production',
			release: 'abcdef0',
			origin: 'server',
		});
		expect(event.type).toBe('string');
		expect(event.message).toBe('bare string');
	});

	test('plain objects use .message instead of String(error)', () => {
		const event = createIngestEvent({
			error: { name: 'TypeError', message: 'Internal Error' },
			frames: [],
			resolution: 'none',
			environment: 'production',
			release: 'abcdef0',
			origin: 'client',
		});
		expect(event.type).toBe('TypeError');
		expect(event.message).toBe('Internal Error');
	});

	test('objects without .message still stringify', () => {
		const event = createIngestEvent({
			error: { type: 'error', status: 500 },
			frames: [],
			resolution: 'none',
			environment: 'production',
			release: 'abcdef0',
			origin: 'client',
		});
		expect(event.message).toBe('[object Object]');
	});

	test('nested Kit error nodes and HttpError bodies expose .message', () => {
		const node = createIngestEvent({
			error: { type: 'error', error: { message: 'Internal Error' }, status: 500 },
			frames: [],
			resolution: 'none',
			environment: 'production',
			release: 'abcdef0',
			origin: 'client',
		});
		expect(node.message).toBe('Internal Error');
		const httpBody = createIngestEvent({
			error: { status: 500, body: { message: 'Not Found' } },
			frames: [],
			resolution: 'none',
			environment: 'production',
			release: 'abcdef0',
			origin: 'client',
		});
		expect(httpBody.message).toBe('Not Found');
	});

	test('omits empty request and includes error.code when present', () => {
		const error = Object.assign(new Error('fail'), { code: 'ENOENT' });
		const event = createIngestEvent({
			error,
			frames: [],
			resolution: 'none',
			environment: 'production',
			release: 'abcdef0',
			request: {},
			origin: 'server',
		});

		expect(event.code).toBe('ENOENT');
		expect(event.request).toBeUndefined();
		expect(Value.Check(IngestEventSchema, event)).toBe(true);
	});

	test('request context keeps only method, route, and status', () => {
		const event = createIngestEvent({
			error: new Error('boom'),
			frames: [],
			resolution: 'none',
			environment: 'production',
			release: 'abcdef0',
			origin: 'server',
			request: {
				method: 'POST',
				route: '/checkout',
				status: 500,
				// @ts-expect-error intentional leak attempt
				headers: { authorization: 'secret' },
				body: '{"card":"4111"}',
				query: 'token=abc',
			},
		});

		expect(event.request).toEqual({ method: 'POST', route: '/checkout', status: 500 });
		expect(JSON.stringify(event)).not.toContain('secret');
		expect(JSON.stringify(event)).not.toContain('4111');
		expect(JSON.stringify(event)).not.toContain('token=abc');
	});

	test('includes bounded runtime state in the same wire event', () => {
		const runtimeState = {
			version: 4 as const,
			captureProfile: {
				source: 'scope-only' as const,
				functionBoundaries: 'none' as const,
				functionValues: 'none' as const,
				timings: 'none' as const,
			},
			executionId: 'exec-1',
			startedAt: '2026-08-25T10:00:00.000Z',
			durationMs: 4.2,
			recorder: { inlineWallTimeMs: 0.37 },
			execution: { kind: 'job' as const, name: 'sync-invoices' },
			functions: [],
			events: [],
		};
		const event = createIngestEvent({
			error: new Error('invoice failed'),
			frames: [],
			resolution: 'none',
			environment: 'production',
			release: 'abcdef0',
			origin: 'server',
			runtimeState,
		});

		expect(event.runtime_state).toEqual(runtimeState);
		expect(Value.Check(IngestEventSchema, event)).toBe(true);
	});
});
