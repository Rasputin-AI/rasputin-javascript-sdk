import { describe, expect, test } from 'bun:test';
import { encodeFrozen, jsonLiteralUtf8Bytes } from '../../src/execution-recorder/encode-frozen';
import { createSafeSerializer } from '../../src/execution-recorder/safe-serialize';

const utf8 = (value: unknown) => Buffer.byteLength(JSON.stringify(value), 'utf8');

describe('frozen JSON-equivalent bytes', () => {
	const serializer = createSafeSerializer();

	test('matches JSON.stringify of encodeFrozen for nested objects and reserved keys', () => {
		const protoFree = Object.create(null) as Record<string, unknown>;
		protoFree.visible = 1;
		Object.defineProperty(protoFree, '__proto__', {
			value: 'not-the-prototype',
			enumerable: true,
			writable: true,
			configurable: true,
		});
		const frozen = serializer.freeze({
			0: 'zero',
			nested: [1, { inner: true }, null],
			reserved: protoFree,
		}).value;
		expect(jsonLiteralUtf8Bytes(frozen)).toBe(utf8(encodeFrozen(frozen)));
	});

	test('matches JSON.stringify of encodeFrozen for unicode and lone surrogates', () => {
		const frozen = serializer.freeze({ cafe: 'café', emoji: '😀', lone: '\uD800' }).value;
		expect(jsonLiteralUtf8Bytes(frozen)).toBe(utf8(encodeFrozen(frozen)));
	});
});
