import { join } from 'node:path';
import {
	type AnyFunction,
	CaseUnavailable,
	exported,
	method,
	property,
	type SdkModules,
} from './sdk-modules.ts';

export type Injection = 'serialize-cost' | 'transform-superlinear' | 'error-linear' | 'call-cost';

type Mechanism = 'M1' | 'M2' | 'M3' | 'M4' | 'M5' | 'M6' | 'M7' | 'M8';

type PreparedCase = {
	op: () => unknown;
	/** Divide measured time by this to report the unit named in the definition. */
	perOpDivisor: number;
	metrics?: Record<string, number>;
	teardown?: () => void;
};

export type CaseDefinition = {
	id: string;
	mechanism: Mechanism;
	unit: string;
	sweep?: { group: string; n: number };
	minBatchMs: number;
	batches: number;
	prepare: (sdk: SdkModules, root: string, inject: Injection | null) => Promise<PreparedCase>;
};

export type TripwireDefinition = {
	id: string;
	run: (sdk: SdkModules, root: string) => Promise<{ ok: boolean; detail: Record<string, unknown> }>;
};

const spin = (nanoseconds: number) => {
	const end = performance.now() + nanoseconds / 1e6;
	while (performance.now() < end) {
		// Deliberate CPU cost used only by positive controls.
	}
};

// Positive controls add work proportional to the op's own cost times (n / smallest n)^power, which
// raises the sweep's scaling exponent by a known amount whatever the SDK's absolute speed is.
const raiseExponent = (op: () => unknown, n: number, smallestN: number, power: number) => {
	let baseNs = Infinity;
	for (let attempt = 0; attempt < 3; attempt++) {
		const started = performance.now();
		op();
		baseNs = Math.min(baseNs, (performance.now() - started) * 1e6);
	}
	const extraNs = baseNs * (n / smallestN) ** power;
	return () => {
		spin(extraNs);
		return op();
	};
};

const errorManifestSweep = [10, 100, 1000];
const transformSweep = [25, 100, 400];

const record = (index: number) => ({
	id: index,
	name: `user-${index}`,
	active: index % 2 === 0,
	score: index * 1.5,
	tags: ['reader', 'beta'],
});

class Account {
	id: string;
	plan: string;
	createdAt: Date;
	constructor(index: number) {
		this.id = `account-${index}`;
		this.plan = 'pro';
		this.createdAt = new Date(1_700_000_000_000 + index);
	}
	label() {
		return this.id;
	}
}

const circular = () => {
	const value: Record<string, unknown> = { id: 1, name: 'loop' };
	value.self = value;
	return value;
};

const getterHeavy = () => {
	const value = {};
	for (let index = 0; index < 10; index++) {
		Object.defineProperty(value, `field${index}`, { enumerable: true, get: () => index * 2 });
	}
	return value;
};

const redactedThirtyPercent = () =>
	Object.fromEntries(
		Array.from({ length: 10 }, (_, index) => [
			index % 3 === 0
				? ['password', 'token', 'secret', 'authorization'][index / 3]!
				: `field${index}`,
			`value-${index}`,
		]),
	);

const serializerShapes: Array<[string, () => unknown]> = [
	['number', () => 42],
	['string-short', () => 'benchmark-user'],
	['string-64k', () => 'x'.repeat(65_536)],
	['flat-4', () => ({ subject: 'benchmark-user', plan: 'pro', region: 'fra', discount: 0.1 })],
	['nested-depth-3', () => ({ a: { b: { c: { d: 1 } } }, list: [1, 2, 3], flag: true })],
	['array-50-records', () => Array.from({ length: 50 }, (_, index) => record(index))],
	[
		'map-20',
		() => new Map(Array.from({ length: 20 }, (_, index) => [`key${index}`, record(index)])),
	],
	['set-20', () => new Set(Array.from({ length: 20 }, (_, index) => `member-${index}`))],
	['date', () => new Date(1_700_000_000_000)],
	['uint8array-1k', () => new Uint8Array(1024).fill(7)],
	['class-instance', () => new Account(7)],
	['circular', circular],
	['getter-heavy', getterHeavy],
	['redacted-30pct', redactedThirtyPercent],
	['error-object', () => new Error('benchmark failure')],
	['promise', () => Promise.resolve(1)],
	['function', () => () => 1],
];

const treeOfNodes = (count: number) =>
	Array.from({ length: count }, (_, index) => ({ id: index, active: index % 2 === 0 }));

const relaxedLimits = {
	maxDepth: 12,
	maxArrayElements: 1_000_000,
	maxObjectKeys: 1_000_000,
	maxStringLength: 1_000_000,
	maxSerializedValueBytes: 256 * 1024 * 1024,
};

const serializerCase = (
	id: string,
	value: () => unknown,
	options: {
		sweep?: { group: string; n: number };
		serializerOptions?: Record<string, unknown>;
	} = {},
): CaseDefinition => ({
	id,
	mechanism: 'M1',
	unit: 'ns/value',
	sweep: options.sweep,
	minBatchMs: 15,
	batches: 10,
	prepare: async (sdk, _root, inject) => {
		const create = exported(sdk, 'safeSerialize', 'createSafeSerializer');
		const serializer = create(options.serializerOptions ?? {});
		const serialize = method(serializer, 'serializeWithBytes');
		const fixed = value();
		return {
			perOpDivisor: 1,
			op:
				inject === 'serialize-cost'
					? () => {
							serialize(fixed);
							return serialize(fixed);
						}
					: () => serialize(fixed),
		};
	},
});

const moduleSource = `
function addOne(x) { return x + 1; }
function shape(input) { return { id: input.id, total: input.count * 2 }; }
function f1(a) { return a + 1; }
function f2(a) { return a + 2; }
function f3(a) { return a + 3; }
function f4(a) { return a + 4; }
function f5(a) { return a + 5; }
function f6(a) { return a + 6; }
function f7(a) { return a + 7; }
function f8(a) { return a + 8; }
function f9(a) { return a + 9; }
function f10(a) { return a + 10; }
function deep(n) { if (n <= 0) throw new Error('deep failure'); return deep(n - 1); }
function throwNow(x) { const y = addOne(x); throw new Error('boom ' + y); }
async function later(v) { await 0; return v; }
function thenable(v) { return { then(resolve) { resolve(v); } }; }
function syncReturnsPromise(v) { return Promise.resolve(v); }
const failLater = () => Promise.reject(new Error('fire-and-forget failure'));
function fireAndForget() { void failLater(); return 'done'; }
`;

const moduleReturn =
	'\nreturn { addOne, shape, f1, f2, f3, f4, f5, f6, f7, f8, f9, f10, deep, throwNow, later, thenable, syncReturnsPromise, fireAndForget };';

type InstrumentedModule = Record<string, AnyFunction>;

const evaluateModule = (code: string): InstrumentedModule => {
	const factory = new Function(`${code}${moduleReturn}`);
	const result: unknown = factory();
	if (typeof result !== 'object' || result === null)
		throw new Error('module factory returned no functions');
	const functions: InstrumentedModule = {};
	for (const [name, value] of Object.entries(result)) {
		if (typeof value !== 'function') throw new Error(`module export ${name} is not a function`);
		functions[name] = value as AnyFunction;
	}
	return functions;
};

// The virtual path lives under the SDK root so the package locator resolves a real package.
const virtualModulePath = (root: string) =>
	join(root, 'benchmarks', 'tier0', 'virtual', 'workload.ts');

const transformModule = (sdk: SdkModules, root: string, source = moduleSource) => {
	const transform = exported(sdk, 'transformSource', 'transformSource');
	const result = transform(source, { filePath: virtualModulePath(root) });
	const code = property(result, 'code');
	if (typeof code !== 'string') throw new CaseUnavailable('transformSource returned no code');
	return { code, delta: property(result, 'delta') };
};

const plainModule = () => evaluateModule(moduleSource);

type Recorder = {
	execution: unknown;
	getErrorState: AnyFunction;
	uninstall: () => void;
};

const runScoped = (execution: unknown, metadata: unknown, callback: () => unknown) => {
	const scope = method(execution, 'createScope')(metadata);
	const run = method(scope, 'run');
	const observeError = method(scope, 'observeError');
	const finish = method(scope, 'finish');
	try {
		const result = run(callback);
		finish();
		return result;
	} catch (error) {
		observeError(error);
		finish();
		throw error;
	}
};

const createRecorder = (sdk: SdkModules, options: Record<string, unknown> = {}): Recorder => {
	const create = exported(sdk, 'executionRecorder', 'createExecutionRecorder');
	const install = exported(sdk, 'automaticRuntime', 'installAutomaticExecutionRuntime');
	const execution = create({ enabled: true, alwaysCaptureValues: true, ...options });
	const uninstall = install(execution);
	return {
		execution,
		getErrorState: method(execution, 'getErrorState'),
		uninstall: () => {
			if (typeof uninstall === 'function') uninstall();
		},
	};
};

const custom = { kind: 'custom' };
const http = { kind: 'http', request: { method: 'GET', route: '/api/items/:id' } };

const callCase = (
	id: string,
	unit: string,
	perOpDivisor: number,
	body: (module: InstrumentedModule) => () => unknown,
	options: { recorder?: Record<string, unknown> | 'disabled' | 'none' } = {},
): CaseDefinition => ({
	id,
	mechanism: 'M2',
	unit,
	minBatchMs: 15,
	batches: 10,
	prepare: async (sdk, root, inject) => {
		if (options.recorder === 'none') {
			exported(sdk, 'automaticRuntime', 'resetAutomaticExecutionRuntime')();
			const module = evaluateModule(transformModule(sdk, root).code);
			const inner = body(module);
			return { perOpDivisor, op: inner };
		}
		let recorder: Recorder;
		if (options.recorder === 'disabled') {
			const create = exported(sdk, 'executionRecorder', 'createExecutionRecorder');
			const install = exported(sdk, 'automaticRuntime', 'installAutomaticExecutionRuntime');
			const execution = create({ enabled: false });
			const uninstall = install(execution);
			recorder = {
				execution,
				getErrorState: method(execution, 'getErrorState'),
				uninstall: () => {
					if (typeof uninstall === 'function') uninstall();
				},
			};
		} else {
			recorder = createRecorder(sdk, options.recorder);
		}
		const module = evaluateModule(transformModule(sdk, root).code);
		const inner = body(module);
		const op = () => runScoped(recorder.execution, custom, inner);
		return {
			perOpDivisor,
			op:
				inject === 'call-cost'
					? () => {
							spin(300 * perOpDivisor);
							return op();
						}
					: op,
			teardown: recorder.uninstall,
		};
	},
});

const runCase = (id: string, metadata: unknown, callback: () => unknown): CaseDefinition => ({
	id,
	mechanism: 'M3',
	unit: 'ns/execution',
	minBatchMs: 15,
	batches: 10,
	prepare: async (sdk) => {
		const recorder = createRecorder(sdk);
		return {
			perOpDivisor: 1,
			op: () => runScoped(recorder.execution, metadata, callback),
			teardown: recorder.uninstall,
		};
	},
});

const syntheticFunction = (index: number) => ({
	functionId: `rf_${index.toString(36).padStart(24, 'x')}`,
	source: {
		packageName: '@acme/api',
		packageRelativePath: `src/modules/m${index % 400}/handler-${index % 37}.ts`,
		line: (index * 7) % 900,
		column: 4,
	},
	name: `handler${index}`,
	startLine: (index * 7) % 900,
	startColumn: 4,
	endLine: ((index * 7) % 900) + 12,
	endColumn: 1,
	params: [
		{ kind: 'identifier', name: 'input' },
		{ kind: 'identifier', name: 'ctx' },
	],
});

const syntheticCallSite = (index: number, functions: number) => ({
	id: `cs_${index.toString(36).padStart(24, 'y')}`,
	callerFunctionId: `rf_${(index % functions).toString(36).padStart(24, 'x')}`,
	calleeName: `helper${index % 50}`,
	calleeText: `helpers.helper${index % 50}`,
	source: {
		packageName: '@acme/api',
		packageRelativePath: `src/modules/m${index % 400}/handler-${index % 37}.ts`,
		line: index % 900,
		column: 8,
	},
	line: index % 900,
	column: 8,
	endLine: index % 900,
	endColumn: 40,
	resultBinding: index % 3 === 0 ? `value${index}` : null,
	argIdentifiers: [
		{ index: 0, kind: 'identifier', name: 'input' },
		{ index: 1, kind: 'identifier', name: 'ctx' },
	],
});

const syntheticManifest = (functions: number, extra: { functions?: unknown[] } = {}) => ({
	schema_version: 3,
	functions: [
		...Array.from({ length: functions }, (_, index) => syntheticFunction(index)),
		...(extra.functions ?? []),
	],
	callSites: Array.from({ length: functions * 5 }, (_, index) =>
		syntheticCallSite(index, functions),
	),
	destructures: [],
});

const arrayProperty = (value: unknown, name: string): unknown[] => {
	const candidate = property(value, name);
	return Array.isArray(candidate) ? candidate : [];
};

const errorSnapshotCase = (
	id: string,
	options: {
		manifestFunctions: number;
		mode: 'prebuilt' | 'delta';
		depth?: number;
		sweep?: { group: string; n: number };
	},
): CaseDefinition => ({
	id,
	mechanism: 'M4',
	unit: 'ns/error',
	sweep: options.sweep,
	minBatchMs: 20,
	batches: 8,
	prepare: async (sdk, root, inject) => {
		exported(sdk, 'manifestRegistry', 'resetInstrumentationManifestRegistry')();
		const recorder = createRecorder(sdk);
		const transformed = transformModule(sdk, root);
		const module = evaluateModule(transformed.code);
		const realFunctions = arrayProperty(transformed.delta, 'functions');
		if (options.mode === 'prebuilt') {
			const manifestFunctions = realFunctions.map((fn) => {
				const plan = property(fn, 'plan');
				if (!Array.isArray(plan)) throw new CaseUnavailable('delta function has no encoded plan');
				return {
					functionId: property(fn, 'functionId'),
					source: {
						packageName: plan[2],
						packageRelativePath: plan[3],
						line: plan[4],
						column: plan[5],
					},
					name: property(fn, 'name'),
					startLine: property(fn, 'startLine'),
					startColumn: property(fn, 'startColumn'),
					endLine: property(fn, 'endLine'),
					endColumn: property(fn, 'endColumn'),
					params: property(fn, 'params'),
				};
			});
			exported(
				sdk,
				'manifestRegistry',
				'recordPrebuiltInstrumentationManifest',
			)(
				syntheticManifest(options.manifestFunctions, {
					functions: manifestFunctions,
				}),
			);
		} else {
			const record = exported(sdk, 'manifestRegistry', 'recordInstrumentationManifestDelta');
			record(virtualModulePath(root), transformed.delta);
			const perFile = 25;
			for (let file = 0; file * perFile < options.manifestFunctions; file++) {
				const functions = Array.from({ length: perFile }, (_, offset) => {
					const index = file * perFile + offset;
					const synthetic = syntheticFunction(index);
					return {
						plan: [
							synthetic.functionId,
							synthetic.name,
							'@acme/api',
							synthetic.source.packageRelativePath,
							synthetic.startLine,
							synthetic.startColumn,
						],
						functionId: synthetic.functionId,
						filePath: `/srv/app/${synthetic.source.packageRelativePath}`,
						name: synthetic.name,
						startLine: synthetic.startLine,
						startColumn: synthetic.startColumn,
						endLine: synthetic.endLine,
						endColumn: synthetic.endColumn,
						params: synthetic.params,
						paramNames: new Set(['input', 'ctx']),
						instrumented: true,
					};
				});
				record(`/srv/app/src/modules/generated-${file}.ts`, {
					functions,
					callSites: [],
					destructures: [],
				});
			}
		}
		const depth = options.depth ?? 0;
		const throwing = depth > 0 ? () => module.deep!(depth) : () => module.throwNow!(1);
		const snapshot = () => {
			const scope = method(recorder.execution, 'createScope')(custom);
			try {
				method(scope, 'run')(throwing);
			} catch (error) {
				const observation = method(scope, 'observeError')(error);
				method(scope, 'finish')();
				return recorder.getErrorState(observation);
			}
			method(scope, 'finish')();
			throw new Error('error workload did not throw');
		};
		const probe = snapshot();
		if (!probe) {
			throw new CaseUnavailable('error snapshot was empty');
		}
		const stateBytes = new TextEncoder().encode(JSON.stringify(probe)).byteLength;
		return {
			perOpDivisor: 1,
			metrics: { snapshotBytes: stateBytes },
			// Half a power: the manifest sweep spans two decades, so a full power would cost 100x at the top.
			op:
				inject === 'error-linear'
					? raiseExponent(snapshot, options.manifestFunctions, errorManifestSweep[0]!, 0.5)
					: snapshot,
			teardown: () => {
				recorder.uninstall();
				exported(sdk, 'manifestRegistry', 'resetInstrumentationManifestRegistry')();
			},
		};
	},
});

const generatedModule = (functions: number) =>
	Array.from(
		{ length: functions },
		(_, index) =>
			`export function handler${index}(input, ctx) {\n  const value = input.items[${index % 7}];\n  if (!value) return null;\n  const total = value.count * ${index};\n  return { id: value.id, total, region: ctx.region };\n}\n`,
	).join('\n');

const transformCase = (functions: number): CaseDefinition => ({
	id: `transform.functions-${functions}`,
	mechanism: 'M5',
	unit: 'ns/file',
	sweep: { group: 'transform.functions', n: functions },
	minBatchMs: 40,
	batches: functions >= 400 ? 5 : 8,
	prepare: async (sdk, root, inject) => {
		const transform = exported(sdk, 'transformSource', 'transformSource');
		const source = generatedModule(functions);
		const filePath = join(root, 'benchmarks', 'tier0', 'virtual', `handlers-${functions}.ts`);
		const probe = transform(source, { filePath });
		const code = property(probe, 'code');
		if (typeof code !== 'string') throw new CaseUnavailable('transformSource returned no code');
		const mapIndex = code.indexOf('sourceMappingURL');
		const op = () => transform(source, { filePath });
		return {
			perOpDivisor: 1,
			metrics: {
				sourceBytes: source.length,
				outputBytes: code.length,
				outputRatio: code.length / source.length,
				inlineSourceMapBytes: mapIndex >= 0 ? code.length - mapIndex : 0,
			},
			op:
				inject === 'transform-superlinear'
					? raiseExponent(op, functions, transformSweep[0]!, 1)
					: op,
		};
	},
});

const manifestHashCase = (functions: number): CaseDefinition => ({
	id: `manifest.hash.functions-${functions}`,
	mechanism: 'M6',
	unit: 'ns/manifest',
	sweep: { group: 'manifest.hash.functions', n: functions },
	minBatchMs: 40,
	batches: 8,
	prepare: async (sdk) => {
		const hash = exported(sdk, 'hashManifest', 'hashInstrumentationManifest');
		const manifest = syntheticManifest(functions);
		return {
			perOpDivisor: 1,
			metrics: { manifestBytes: JSON.stringify(manifest).length },
			op: () => hash(manifest),
		};
	},
});

const ingestEvent = (index: number) => ({
	type: 'Error',
	message: `benchmark failure ${index}`,
	stack_frames: Array.from({ length: 12 }, (_, frame) => ({
		function: `handler${frame}`,
		file: `src/modules/m${frame}/handler.ts`,
		line: 10 + frame,
		column: 4,
	})),
	occurred_at: new Date(1_700_000_000_000 + index).toISOString(),
	environment: 'local',
	origin: { kind: 'sdk', name: '@rasputin-ai/node', version: '0.0.0' },
	release: 'abcdef0123456789',
	request: { method: 'GET', route: '/api/items/:id', status: 500 },
	runtime_state: {
		version: 1,
		events: Array.from({ length: 40 }, (_, event) => ({
			type: event % 2 === 0 ? 'function_enter' : 'function_exit',
			callId: event,
			parentCallId: event > 1 ? event - 2 : null,
			functionId: `rf_${event}`,
			args: [{ id: event, name: `user-${event}`, tags: ['reader', 'beta'] }],
		})),
	},
});

const transportCase = (events: number): CaseDefinition => ({
	id: `transport.flush.events-${events}`,
	mechanism: 'M7',
	unit: 'ns/event',
	sweep: { group: 'transport.flush.events', n: events },
	minBatchMs: 30,
	batches: 8,
	prepare: async (sdk) => {
		const create = exported(sdk, 'transport', 'createTransport');
		let bytesSent = 0;
		let requests = 0;
		const transport = create({
			ingestUrl: 'http://127.0.0.1:9/ingest',
			dsn: 'http://rdn_test@localhost/proj_test',
			installSignalHandlers: false,
			flushIntervalMs: 3_600_000,
			batchSize: 100,
			maxQueueSize: 10_000,
			maxQueueBytes: 256 * 1024 * 1024,
			fetch: async (_input: unknown, init: unknown) => {
				requests += 1;
				const body = property(init ?? {}, 'body');
				if (typeof body === 'string') bytesSent += body.length;
				else if (body instanceof Uint8Array) bytesSent += body.byteLength;
				return new Response('{"ok":true}', { status: 200 });
			},
		});
		const enqueue = method(transport, 'enqueue');
		const flush = method(transport, 'flush');
		const fixtures = Array.from({ length: events }, (_, index) => ingestEvent(index));
		return {
			perOpDivisor: events,
			op: async () => {
				for (const event of fixtures) enqueue(event, 'first', []);
				await flush(30_000);
				return { requests, bytesSent };
			},
			teardown: () => {
				void method(transport, 'close')();
			},
		};
	},
});

const promiseCase = (
	id: string,
	pick: (module: InstrumentedModule) => AnyFunction,
): CaseDefinition => ({
	id,
	mechanism: 'M8',
	unit: 'ns/call',
	minBatchMs: 15,
	batches: 10,
	prepare: async (sdk, root) => {
		const recorder = createRecorder(sdk);
		const module = evaluateModule(transformModule(sdk, root).code);
		const target = pick(module);
		return {
			perOpDivisor: 1,
			op: () => runScoped(recorder.execution, custom, () => target(1)),
			teardown: recorder.uninstall,
		};
	},
});

export const cases: CaseDefinition[] = [
	...serializerShapes.map(([shape, value]) => serializerCase(`serialize.${shape}`, value)),
	...[10, 100, 1000].map((n) =>
		serializerCase(`serialize.nodes-${n}`, () => treeOfNodes(n), {
			sweep: { group: 'serialize.nodes', n },
			serializerOptions: relaxedLimits,
		}),
	),
	...[100, 10_000].map((n) =>
		serializerCase(`serialize.truncated-array-${n}`, () => treeOfNodes(n), {
			sweep: { group: 'serialize.truncated-array', n },
		}),
	),
	callCase(
		'wrapper.no-runtime',
		'ns/call',
		1000,
		(module) => () => {
			let total = 0;
			for (let index = 0; index < 1000; index++) total += Number(module.f1!(index));
			return total;
		},
		{ recorder: 'none' },
	),
	callCase(
		'wrapper.recorder-disabled',
		'ns/call',
		1000,
		(module) => () => {
			let total = 0;
			for (let index = 0; index < 1000; index++) total += Number(module.f1!(index));
			return total;
		},
		{ recorder: 'disabled' },
	),
	callCase('call.captured-10', 'ns/execution', 1, (module) => () => {
		let total = 0;
		for (const name of ['f1', 'f2', 'f3', 'f4', 'f5', 'f6', 'f7', 'f8', 'f9', 'f10']) {
			total += Number(module[name]!(total));
		}
		return total;
	}),
	callCase('call.object-args-10', 'ns/execution', 1, (module) => () => {
		let total = 0;
		for (let index = 0; index < 10; index++) {
			total += Number(property(module.shape!({ id: index, count: total }), 'total'));
		}
		return total;
	}),
	callCase('call.suppressed-1000', 'ns/call', 1000, (module) => () => {
		let total = 0;
		for (let index = 0; index < 1000; index++) total += Number(module.f1!(index));
		return total;
	}),
	runCase('run.sync', custom, () => 1),
	runCase('run.sync-http-meta', http, () => 1),
	runCase('run.async', custom, async () => 1),
	runCase('run.async-3-awaits', custom, async () => {
		await 0;
		await 0;
		await 0;
		return 1;
	}),
	...errorManifestSweep.map((n) =>
		errorSnapshotCase(`error.snapshot.manifest-${n}`, {
			manifestFunctions: n,
			mode: 'prebuilt',
			sweep: { group: 'error.snapshot.manifest', n },
		}),
	),
	errorSnapshotCase('error.snapshot.delta-manifest-500', { manifestFunctions: 500, mode: 'delta' }),
	errorSnapshotCase('error.snapshot.depth-20', {
		manifestFunctions: 10,
		mode: 'prebuilt',
		depth: 20,
	}),
	...transformSweep.map(transformCase),
	...[250, 1000, 4000].map(manifestHashCase),
	...[10, 100, 1000].map(transportCase),
	promiseCase('promise.native-async', (module) => module.later!),
	promiseCase('promise.thenable', (module) => module.thenable!),
	promiseCase('promise.sync-returns-promise', (module) => module.syncReturnsPromise!),
];

// A filter entry is a mechanism (M4), a case id, or an id prefix such as a sweep group.
export const selectCases = (filter: string[]) =>
	cases.filter(
		(definition) =>
			filter.length === 0 ||
			filter.some(
				(prefix) =>
					definition.id === prefix ||
					definition.id.startsWith(`${prefix}.`) ||
					definition.id.startsWith(`${prefix}-`) ||
					definition.mechanism === prefix,
			),
	);

const countUnhandledRejections = async (trigger: () => unknown) => {
	let count = 0;
	const handler = () => {
		count += 1;
	};
	process.on('unhandledRejection', handler);
	try {
		trigger();
		await new Promise((resolve) => setTimeout(resolve, 30));
	} finally {
		process.off('unhandledRejection', handler);
	}
	return count;
};

export const tripwires: TripwireDefinition[] = [
	{
		// Only observable in a real process: the runtime decides what counts as unhandled.
		id: 'parity.unhandled-rejection',
		run: async (sdk, root) => {
			const plain = await countUnhandledRejections(() => plainModule().fireAndForget!());
			const recorder = createRecorder(sdk);
			const module = evaluateModule(transformModule(sdk, root).code);
			const instrumented = await countUnhandledRejections(() =>
				runScoped(recorder.execution, custom, () => module.fireAndForget!()),
			);
			recorder.uninstall();
			return { ok: plain === instrumented, detail: { plain, instrumented } };
		},
	},
];
