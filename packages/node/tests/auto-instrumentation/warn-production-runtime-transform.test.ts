import { afterEach, describe, expect, test } from 'bun:test';
import {
	RUNTIME_TRANSFORM_WARNING_SUPPRESS_ENV,
	warnIfProductionRuntimeTransform,
} from '../../src/auto-instrumentation/warn-production-runtime-transform';

const warnedSymbol = Symbol.for('rasputin.runtimeTransformWarning');

afterEach(() => {
	Reflect.deleteProperty(globalThis, warnedSymbol);
	delete process.env.NODE_ENV;
	delete process.env[RUNTIME_TRANSFORM_WARNING_SUPPRESS_ENV];
});

describe('production runtime-transform warning', () => {
	test('warns once in production and can be suppressed', () => {
		const warnings: string[] = [];
		const originalWarn = console.warn;
		console.warn = (message?: unknown) => {
			warnings.push(String(message));
		};

		try {
			process.env.NODE_ENV = 'production';
			warnIfProductionRuntimeTransform();
			warnIfProductionRuntimeTransform();
			expect(warnings).toHaveLength(1);
			expect(warnings[0]).toContain('rasputin-instrument');
			expect(warnings[0]).toContain(RUNTIME_TRANSFORM_WARNING_SUPPRESS_ENV);

			warnings.length = 0;
			Reflect.deleteProperty(globalThis, warnedSymbol);
			process.env[RUNTIME_TRANSFORM_WARNING_SUPPRESS_ENV] = '1';
			warnIfProductionRuntimeTransform();
			expect(warnings).toHaveLength(0);
		} finally {
			console.warn = originalWarn;
		}
	});

	test('does not warn outside production', () => {
		const warnings: string[] = [];
		const originalWarn = console.warn;
		console.warn = (message?: unknown) => {
			warnings.push(String(message));
		};
		try {
			process.env.NODE_ENV = 'development';
			warnIfProductionRuntimeTransform();
			expect(warnings).toHaveLength(0);
		} finally {
			console.warn = originalWarn;
		}
	});
});
