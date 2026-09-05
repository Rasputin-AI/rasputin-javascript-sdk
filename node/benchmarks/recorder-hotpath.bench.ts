/**
 * Diagnostic microbenchmarks for the recorder hot path. These do not replace the bare-metal
 * paired end-to-end benchmark; they isolate helper, capture, suppression, serialization, and RSS.
 */
import { spawnSync } from 'node:child_process';
import { mkdir, writeFile } from 'node:fs/promises';
import { join } from 'node:path';
import { fileURLToPath } from 'node:url';
import {
	getAutomaticRuntimeRegistry,
	installAutomaticExecutionRuntime,
	resetAutomaticExecutionRuntime,
} from '../src/execution-recorder/automatic-runtime';
import { createExecutionRecorder } from '../src/execution-recorder/execution-recorder';
import { encodeFunctionPlan } from '../src/execution-recorder/function-plan';
import { createSafeSerializer } from '../src/execution-recorder/safe-serialize';

const iterations = Number(process.env.RASPUTIN_HOTPATH_ITERATIONS ?? 50_000);
const warmup = Math.min(2_000, Math.floor(iterations / 10));
const sdkRoot = fileURLToPath(new URL('../..', import.meta.url));

const now = () => process.hrtime.bigint();

const measure = (label: string, run: () => void) => {
	for (let index = 0; index < warmup; index++) run();
	const started = now();
	for (let index = 0; index < iterations; index++) run();
	return { label, nsPerOp: Number(now() - started) / iterations };
};

resetAutomaticExecutionRuntime();
const plans = [
	encodeFunctionPlan({
		filePath: join(import.meta.dir, 'hotpath.ts'),
		name: 'work',
		line: 1,
		column: 1,
	}),
] as const;
const nestedPlans = [
	encodeFunctionPlan({
		filePath: join(import.meta.dir, 'hotpath.ts'),
		name: 'outer',
		line: 2,
		column: 1,
	}),
	encodeFunctionPlan({
		filePath: join(import.meta.dir, 'hotpath.ts'),
		name: 'inner',
		line: 3,
		column: 1,
	}),
] as const;

const helperRecorder = createExecutionRecorder({ enabled: true });
const uninstallHelper = installAutomaticExecutionRuntime(helperRecorder);
const run = getAutomaticRuntimeRegistry().register(plans);

const serializer = createSafeSerializer();
const smallObject = { id: 12, name: 'wallet' };
const circular: { self?: unknown } = {};
circular.self = circular;
const large = {
	password: 'secret',
	items: Array.from({ length: 40 }, (_, index) => ({ index, nested: { a: 1, b: 2 } })),
	text: 'x'.repeat(2_000),
};

const rows = [
	measure('process.hrtime.bigint()', () => {
		now();
	}),
	measure('generated helper, no active execution', () => {
		run(0, [1], () => 1);
	}),
	measure('execution create/finish, no function calls', () => {
		helperRecorder.run({ kind: 'custom' }, () => 1);
	}),
];

helperRecorder.run({ kind: 'custom' }, () => {
	rows.push(
		measure('generated helper inside empty execution', () => {
			run(0, [1], () => 1);
		}),
	);
});
uninstallHelper();

const captured = createExecutionRecorder({
	enabled: true,
	maxCapturedCallsPerFunction: 1_000_000,
});
rows.push(
	measure('first captured sync primitive call', () => {
		captured.run({ kind: 'custom' }, () => captured.runFunctionPlans(plans, 0, [1, 2], () => 3));
	}),
);

const repeating = createExecutionRecorder({ enabled: true, maxCapturedCallsPerFunction: 3 });
repeating.run({ kind: 'custom' }, () => {
	for (let index = 0; index < 3; index++) {
		repeating.runFunctionPlans(plans, 0, [index], () => index);
	}
	rows.push(
		measure('successful suppressed sync call', () => {
			repeating.runFunctionPlans(plans, 0, [1], () => 1);
		}),
	);
	rows.push(
		measure('suppressed invocation that throws', () => {
			try {
				repeating.runFunctionPlans(plans, 0, [1], () => {
					throw new Error('x');
				});
			} catch {
				// Expected for this path.
			}
		}),
	);
});

const nested = createExecutionRecorder({
	enabled: true,
	maxCapturedCallsPerFunction: 1_000_000,
});
rows.push(
	measure('nested captured sync primitive calls', () => {
		nested.run({ kind: 'custom' }, () =>
			nested.runFunctionPlans(nestedPlans, 0, [1], () =>
				nested.runFunctionPlans(nestedPlans, 1, [2], () => 3),
			),
		);
	}),
);

const asyncCaptured = createExecutionRecorder({
	enabled: true,
	maxCapturedCallsPerFunction: 1_000_000,
});
const asyncCapturedStarted = now();
await asyncCaptured.run({ kind: 'custom' }, async () => {
	for (let index = 0; index < 1_000; index++) {
		await asyncCaptured.runFunctionPlans(plans, 0, [index], async () => index);
	}
});
rows.push({
	label: 'async captured primitive call',
	nsPerOp: Number(now() - asyncCapturedStarted) / 1_000,
});

const asyncSuppressed = createExecutionRecorder({ enabled: true, maxCapturedCallsPerFunction: 3 });
await asyncSuppressed.run({ kind: 'custom' }, async () => {
	for (let index = 0; index < 3; index++) {
		await asyncSuppressed.runFunctionPlans(plans, 0, [index], async () => index);
	}
	const asyncSuppressedStarted = now();
	for (let index = 0; index < 1_000; index++) {
		await asyncSuppressed.runFunctionPlans(plans, 0, [index], async () => index);
	}
	rows.push({
		label: 'async suppressed primitive call',
		nsPerOp: Number(now() - asyncSuppressedStarted) / 1_000,
	});
});

const asyncRecorder = createExecutionRecorder({ enabled: true });
const asyncStarted = now();
await asyncRecorder.run({ kind: 'custom' }, async () => {
	for (let index = 0; index < 1_000; index++) {
		await asyncRecorder.runFunctionPlans(plans, 0, [index], async () => index);
	}
});
try {
	await asyncRecorder.run({ kind: 'custom' }, async () => {
		await asyncRecorder.runFunctionPlans(plans, 0, [1], async () => {
			throw new Error('reject');
		});
	});
} catch {
	// Expected.
}
rows.push({
	label: 'async resolve and reject sample',
	nsPerOp: Number(now() - asyncStarted) / 1_001,
});

rows.push(
	measure('primitive number serialize', () => {
		serializer.serialize(12);
	}),
	measure('short string serialize', () => {
		serializer.serialize('wallet');
	}),
	measure('small primitive/object serialize', () => {
		serializer.serialize(smallObject);
	}),
	measure('large nested/cyclic/redacted serialize', () => {
		serializer.serialize(large);
		serializer.serialize(circular);
	}),
);

console.log('\nRecorder hot-path diagnostics');
console.log(`iterations=${iterations} warmup=${warmup}`);
for (const row of rows) {
	console.log(`${row.label.padEnd(48)} ${(row.nsPerOp / 1_000).toFixed(3)} µs/op`);
}

const rss = process.memoryUsage();
console.log(
	`\nbench process RSS=${(rss.rss / 1_048_576).toFixed(2)} MB heap=${(rss.heapUsed / 1_048_576).toFixed(2)} MB`,
);

const rssOf = (args: string[]) => {
	const result = spawnSync(process.execPath, args, {
		cwd: sdkRoot,
		encoding: 'utf8',
		env: process.env,
	});
	if (result.status !== 0) {
		return `failed: ${(result.stderr || result.stdout).trim()}`;
	}
	return result.stdout.trim();
};

const rssScript =
	"const m=process.memoryUsage();console.log('RSS='+(m.rss/1048576).toFixed(2)+'MB heap='+(m.heapUsed/1048576).toFixed(2)+'MB')";
console.log('\nstartup RSS');
console.log(
	`uninstrumented runtime  ${rssOf(['-e', `import ${JSON.stringify(join(sdkRoot, 'node/src/index.ts'))};${rssScript}`])}`,
);
console.log(
	`load-time transformer   ${rssOf(['--preload', join(sdkRoot, 'node/src/instrument/bun.ts'), '-e', rssScript])}`,
);

const collectGarbage = () => {
	const bunGc = (globalThis as { Bun?: { gc?: (force?: boolean) => void } }).Bun?.gc;
	if (typeof bunGc === 'function') bunGc(true);
};

collectGarbage();
const heapBeforeSuppressed = process.memoryUsage();
repeating.run({ kind: 'custom' }, () => {
	for (let index = 0; index < 20_000; index++) {
		repeating.runFunctionPlans(plans, 0, [index], () => index);
	}
});
collectGarbage();
const heapAfterSuppressed = process.memoryUsage();
console.log(
	`\n20k suppressed calls heap delta=${((heapAfterSuppressed.heapUsed - heapBeforeSuppressed.heapUsed) / 1_048_576).toFixed(2)} MB rss delta=${((heapAfterSuppressed.rss - heapBeforeSuppressed.rss) / 1_048_576).toFixed(2)} MB`,
);

const outDir = join(sdkRoot, 'artifacts');
await mkdir(outDir, { recursive: true });
const summaryLines = [
	'Recorder hot-path diagnostics',
	`iterations=${iterations} warmup=${warmup}`,
	...rows.map((row) => `${row.label.padEnd(48)} ${(row.nsPerOp / 1_000).toFixed(3)} µs/op`),
	`bench process RSS=${(rss.rss / 1_048_576).toFixed(2)} MB heap=${(rss.heapUsed / 1_048_576).toFixed(2)} MB`,
];
await writeFile(join(outDir, 'recorder-hotpath.txt'), `${summaryLines.join('\n')}\n`);
console.log(`wrote ${join(outDir, 'recorder-hotpath.txt')}`);

if (process.env.RASPUTIN_HOTPATH_PROFILE === '1') {
	try {
		const inspector = await import('node:inspector/promises');
		const session = new inspector.Session();
		session.connect();
		await session.post('Profiler.enable');
		await session.post('Profiler.start');
		repeating.run({ kind: 'custom' }, () => {
			for (let index = 0; index < 20_000; index++) {
				repeating.runFunctionPlans(plans, 0, [index], () => index);
			}
		});
		const { profile } = await session.post('Profiler.stop');
		const outPath = join(outDir, 'recorder-suppressed.cpuprofile');
		await writeFile(outPath, JSON.stringify(profile));
		console.log(`wrote ${outPath}`);
		session.disconnect();
	} catch (error) {
		console.warn('CPU profile unavailable:', error);
	}
}
