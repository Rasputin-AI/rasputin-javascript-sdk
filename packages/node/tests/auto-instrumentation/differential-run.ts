import { resolve } from 'node:path';
import { transformSource } from '@rasputin-ai/instrumentation';
import { foldSyntheticFrames } from '../../../core/src/parse-stack/fold-synthetic-frames';
import { parseStack } from '../../../core/src/parse-stack/parse-stack';
import {
	installAutomaticExecutionRuntime,
	resetAutomaticExecutionRuntime,
} from '../../src/execution-recorder/automatic-runtime';
import { createExecutionRecorder } from '../../src/execution-recorder/index';
import {
	generatedAwaitPositionPrograms,
	generatedConciseAwaitPrograms,
	generatedDifferentialPrograms,
} from './differential-generate';
import { recordedTrace, tracesMatch } from './differential-oracle';
import { DIFFERENTIAL_PROGRAMS, type DifferentialProgram } from './differential-programs';
import { HISTORICAL_TRACES } from './differential-traces';
import { settlementIndex, thenOrder } from './settlement-oracle';

export type Observed = {
	ok: boolean;
	value?: unknown;
	throwName?: string;
	throwMessage?: string;
};

const allDifferentialPrograms = (): DifferentialProgram[] => [
	...DIFFERENTIAL_PROGRAMS,
	...generatedDifferentialPrograms(),
	...generatedAwaitPositionPrograms(),
	...generatedConciseAwaitPrograms(),
];

const stable = (value: unknown): unknown => {
	if (value === undefined) return { u: true };
	if (typeof value === 'function') return { fn: value.name, length: value.length };
	if (typeof value === 'bigint') return { b: value.toString() };
	if (typeof value === 'number' && (Number.isNaN(value) || !Number.isFinite(value))) {
		return { n: String(value) };
	}
	try {
		return JSON.parse(JSON.stringify(value));
	} catch {
		return String(value);
	}
};

export const observe = async (code: string, run: string): Promise<Observed> => {
	const execute = new Function(
		`${code}; return Promise.resolve().then(() => (${run}));`,
	) as () => Promise<unknown>;
	try {
		return { ok: true, value: stable(await execute()) };
	} catch (error) {
		return {
			ok: false,
			throwName: error instanceof Error ? error.name : 'unknown',
			throwMessage: error instanceof Error ? error.message : String(error),
		};
	}
};

export const transformOrThrow = (source: string, fileName: string) => {
	const transformed = transformSource(source, {
		filePath: resolve('packages/node/tests/auto-instrumentation/fixtures', fileName),
	});
	if (!transformed) throw new Error(`instrumentation refused for ${fileName}`);
	return transformed;
};

const expectedTrace = (program: DifferentialProgram) =>
	program.expectTrace ?? HISTORICAL_TRACES[program.id];

const normalizeFn = (raw: string | undefined): string => {
	if (!raw) return '';
	return raw
		.trim()
		.replace(/^(async|new|get|set|bound)\s+/, '')
		.replace(/^Object\./, '')
		.replace(/\s+\[as .+\]$/, '');
};

const isEngineFile = (file: string | undefined): boolean => {
	if (!file) return true;
	return file.startsWith('node:') || file.startsWith('bun:') || file.includes('node_modules');
};

const checkStackOracle = async (
	program: DifferentialProgram,
	code: string,
): Promise<string | undefined> => {
	if (!program.expectCulprit && !program.expectFoldedIfPresent) return undefined;
	let stack = '';
	try {
		await new Function(`${code}; return Promise.resolve().then(() => (${program.run}));`)();
	} catch (error) {
		stack = error instanceof Error ? (error.stack ?? '') : '';
	}
	if (!stack) return `${program.id}: stack oracle missing error.stack`;
	const raw = parseStack(stack);
	const folded = foldSyntheticFrames(raw);
	const rawNames = new Set(raw.map((frame) => normalizeFn(frame.function)).filter(Boolean));
	const foldedNames = folded.map((frame) => normalizeFn(frame.function)).filter(Boolean);
	for (const name of program.expectFoldedIfPresent ?? []) {
		if (rawNames.has(name) && !foldedNames.includes(name)) {
			return `${program.id}: folded dropped ${name} from ${JSON.stringify(foldedNames)}`;
		}
	}
	if (foldedNames.includes('__rasputinShell__') || foldedNames.includes('__rasputinHandleRun__')) {
		return `${program.id}: synthetic frame leaked ${JSON.stringify(foldedNames)}`;
	}
	if (program.expectCulprit && rawNames.has(program.expectCulprit)) {
		const first = folded.find((frame) => frame.function && !isEngineFile(frame.file));
		if (normalizeFn(first?.function) !== program.expectCulprit) {
			return `${program.id}: culprit ${normalizeFn(first?.function)} !== ${program.expectCulprit}`;
		}
	}
	return undefined;
};

const reduceFailingSource = async (
	source: string,
	fileName: string,
	run: string,
	plain: Observed,
): Promise<string | undefined> => {
	const lines = source.split('\n');
	if (lines.length < 2) return undefined;
	let current = lines;
	let changed = false;
	for (let index = 0; index < current.length; ) {
		if (current.length < 2) break;
		const candidate = current.filter((_, line) => line !== index);
		const nextSource = candidate.join('\n');
		try {
			const transformed = transformSource(nextSource, {
				filePath: resolve(
					'packages/node/tests/auto-instrumentation/fixtures',
					`reduced-${fileName}`,
				),
			});
			if (!transformed) {
				index += 1;
				continue;
			}
			const nextPlain = await observe(nextSource, run);
			const nextInstrumented = await observe(transformed.code, run);
			const stillFails = JSON.stringify(nextInstrumented) !== JSON.stringify(nextPlain);
			if (stillFails && JSON.stringify(nextPlain) === JSON.stringify(plain)) {
				current = candidate;
				changed = true;
				continue;
			}
		} catch {
			// Keep the line — the reduced source no longer reproduces the failure.
		}
		index += 1;
	}
	return changed ? current.join('\n') : undefined;
};

export const runDifferentialProgram = async (
	program: DifferentialProgram,
): Promise<string | undefined> => {
	const transformed = transformOrThrow(program.source, program.fileName);
	if (program.execute === false) return undefined;

	const plain = await observe(program.source, program.run);
	const instrumented = await observe(transformed.code, program.run);
	if (JSON.stringify(instrumented) !== JSON.stringify(plain)) {
		const reduced = await reduceFailingSource(program.source, program.fileName, program.run, plain);
		const seed = reduced
			? ` seed=${program.id} reduced=${JSON.stringify(reduced)}`
			: ` seed=${program.id}`;
		return `${program.id}: instrumented ${JSON.stringify(instrumented)} !== plain ${JSON.stringify(plain)}${seed}`;
	}

	const invoke = (code: string) => () => new Function(`${code}; return (${program.run});`)();
	const plainTick = await settlementIndex(invoke(program.source));
	const instrumentedTick = await settlementIndex(invoke(transformed.code));
	if (plainTick !== instrumentedTick) {
		return `${program.id}: settlement ${JSON.stringify(instrumentedTick)} !== ${JSON.stringify(plainTick)}`;
	}
	const plainOrder = await thenOrder(invoke(program.source));
	const instrumentedOrder = await thenOrder(invoke(transformed.code));
	if (plainOrder !== instrumentedOrder) {
		return `${program.id}: microtask order ${instrumentedOrder} !== ${plainOrder}`;
	}

	resetAutomaticExecutionRuntime();
	const execution = createExecutionRecorder({
		enabled: true,
		alwaysCaptureValues: true,
		maxCapturedCallsPerFunction: 8,
	});
	const uninstall = installAutomaticExecutionRuntime(execution);
	try {
		const marker = new Error(`diff:${program.id}`);
		const scope = execution.createScope({ kind: 'custom' });
		let recorded: Observed;
		try {
			recorded = {
				ok: true,
				value: stable(
					await Promise.resolve(
						scope.run(() => new Function(`${transformed.code}; return (${program.run});`)()),
					),
				),
			};
		} catch (error) {
			recorded = {
				ok: false,
				throwName: error instanceof Error ? error.name : 'unknown',
				throwMessage: error instanceof Error ? error.message : String(error),
			};
		}
		if (JSON.stringify(recorded) !== JSON.stringify(plain)) {
			return `${program.id}: recording ${JSON.stringify(recorded)} !== plain ${JSON.stringify(plain)}`;
		}
		const observation = scope.observeError(marker);
		const expectTrace = expectedTrace(program);
		if (!expectTrace) return `${program.id}: missing expected trace`;
		const mismatch = tracesMatch(recordedTrace(scope.getErrorState(observation)), expectTrace);
		scope.finish();
		if (mismatch) return `${program.id}: ${mismatch}`;
		return checkStackOracle(program, transformed.code);
	} finally {
		uninstall();
		resetAutomaticExecutionRuntime();
	}
};

export const runDifferentialSuite = async (): Promise<string[]> => {
	const failures: string[] = [];
	for (const program of allDifferentialPrograms()) {
		try {
			const failure = await runDifferentialProgram(program);
			if (failure) failures.push(failure);
		} catch (error) {
			failures.push(`${program.id}: ${error instanceof Error ? error.message : String(error)}`);
		}
	}
	return failures;
};
