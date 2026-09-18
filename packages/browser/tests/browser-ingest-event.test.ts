import { describe, expect, test } from 'bun:test';
import { createBrowserIngestEvent } from '../src/browser-ingest-event';

describe('createBrowserIngestEvent', () => {
	test('plain objects use .message instead of String(error)', () => {
		const event = createBrowserIngestEvent({
			error: { name: 'TypeError', message: 'Internal Error' },
			frames: [],
			environment: 'production',
			release: 'abcdef0',
		});
		expect(event.type).toBe('TypeError');
		expect(event.message).toBe('Internal Error');
	});

	test('objects without .message still stringify', () => {
		const event = createBrowserIngestEvent({
			error: { type: 'error', status: 500 },
			frames: [],
			environment: 'production',
			release: 'abcdef0',
		});
		expect(event.message).toBe('[object Object]');
	});

	test('nested Kit error nodes expose .message', () => {
		const event = createBrowserIngestEvent({
			error: { type: 'error', error: { message: 'Internal Error' }, status: 500 },
			frames: [],
			environment: 'production',
			release: 'abcdef0',
		});
		expect(event.message).toBe('Internal Error');
	});
});
